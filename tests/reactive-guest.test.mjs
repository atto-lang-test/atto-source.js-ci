import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { compile, CompileError, compileUntrusted, compileToIR } from '../src/compiler.mjs';
import { signal, effect, computed, batch, reactive_scope, create_reactive_runtime } from '../src/reactive-state-v1.mjs';

const source = await readFile(new URL('fixtures/reactive-main.atto', import.meta.url), 'utf8');
async function run(input, invoke = main => [main(), main()]) {
  const dir = await mkdtemp(fileURLToPath(new URL('./generated-', import.meta.url)));
  try {
    const path = join(dir, 'guest.mjs');
    await writeFile(path, compile(input));
    const guest = await import(pathToFileURL(path).href);
    return invoke(guest.main);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('compiled signal, views, computed and effect propagate on each invocation', async () => {
  assert.deepEqual(await run(source), [42n,42n]);
  assert.deepEqual(await run(source.replace('20','6').replace('n + 1','n * 3 - 1')), [34n,34n]);
  assert.deepEqual(await run(source.replace('count.update(|n| -> n + 1);','')), [40n,40n]);
});

test('signal code cannot enter the untrusted or scalar IR path', () => {
  for (const entry of [compileUntrusted, compileToIR]) assert.throws(() => entry(source));
  const plain = 'pub fnc main():int { return 4; }';
  assert.equal(compile('/* const x = Signal<int>(1); */' + plain), compile(plain));
});

test('reject authority escalation, impure expressions, invalid types and trailing tokens', () => {
  for (const [before,after] of [
    ['writer.set','reader.set'], ['reader.get','writer.get'], ['writer.set','doubled.set'],
    ['count.write_only','reader.write_only'], ['count.read_only','count.unknown'],
    ['count.update','writer.update'], ['n + 1','n + other'], ['reader.get()', 'count.set(3)'],
    ['Signal<int>', 'Signal<bool>'], ['10','9223372036854775808'], ['count =','return ='],
    ['doubled =','count ='], ['result.get()', 'sync.get()'], ['result.get()', 'result'],
    ['n + 1', '('.repeat(40)+'n'+')'.repeat(40)], ['return result.get();','return result.get(); writer.set(0);']
  ]) {
    const bad = source.replace(before,after);
    assert.notEqual(bad,source);
    assert.throws(() => compile(bad), CompileError, after);
  }
  assert.throws(() => compile(source + ' pub fnc extra():int { return 0; }'), CompileError);
});

test('checked overflow and feedback failure leave later programs usable', async () => {
  await assert.rejects(run(source.replace('20','9223372036854775807')), /E_REACTIVE_OVERFLOW/);
  await assert.rejects(run(source.replace('result.set(doubled.get())','count.set(count.get()+1)')), /E_REACTIVE_EFFECT_LOOP/);
  assert.deepEqual(await run(source), [42n,42n]);
});

test('failed initial effect still publishes independent completed writes', () => {
  const x = signal(0), seen = [];
  const stop = effect(() => { seen.push(x.get()); });
  try {
    assert.throws(() => effect(() => { x.set(1); throw Error('initial'); }), /initial/);
    assert.deepEqual(seen, [0,1]);
  } finally { stop(); }
});

test('wait predicate cannot mutate a dependency during registration', async () => {
  const x = signal(0);
  await assert.rejects(x.wait_until(() => { x.set(1); return true; }), /WRITE_IN_COMPUTED/);
  assert.equal(x.get(), 0);
});

test('compiled main owns its scheduler inside host batches and effects', async () => {
  await run(source, main => {
    const x = signal(0), seen = [];
    const stop = effect(() => { seen.push([x.get(), main()]); });
    try {
      batch(() => {
        x.set(1);
        assert.equal(main(), 42n);
        assert.deepEqual(seen, [[0,42n]]);
      });
      assert.deepEqual(seen, [[0,42n],[1,42n]]);
    } finally { stop(); }
  });
});

test('reject oversized and reserved reactive local names', () => {
  for (const key of ['class','throw','break','main','a'.repeat(129)]) {
    assert.throws(() => compile(source.replaceAll('count', key)), CompileError);
  }
});

test('invalid async predicate rejects once without leaving an unhandled rejection', async () => {
  const x = signal(0);
  await assert.rejects(x.wait_until(async () => { throw Error('predicate'); }), TypeError);
  await new Promise(resolve => setImmediate(resolve));
});

test('failed pure disposal leaves all registrations owned and active', () => {
  const x = signal(0), scope = reactive_scope(), seen = [];
  const off = scope.subscribe(x, v => seen.push(v));
  const raw = x.subscribe(v => seen.push(v));
  for (const dispose of [off, raw, scope.dispose]) {
    assert.throws(() => computed(() => dispose()).get(), { code: 'E_REACTIVE_DISPOSE_IN_COMPUTED' });
  }
  x.set(1);
  scope.dispose();
  raw();
  x.set(2);
  assert.deepEqual(seen, [0,0,1,1]);
});

test('scope reports both cleanup failure and failure flushing committed writes', () => {
  const x = signal(0), scope = reactive_scope();
  const stop = effect(() => { if (x.get()) throw Error('flush'); });
  scope.effect(() => () => { x.set(1); throw Error('cleanup'); });
  try {
    assert.throws(scope.dispose, error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors.map(e => e.message), ['cleanup','flush']);
      return true;
    });
  } finally { stop(); }
});

test('native profile parity for cutoff, integer spelling and source boundaries', async () => {
  const cutoff = source.replace('count.update(|n| -> n + 1);', 'result.set(7); writer.set(20);');
  assert.deepEqual(await run(cutoff), [7n,7n]);
  assert.deepEqual(await run(source.replace('* 2','* 0').replace('writer.set(20);','result.set(7); writer.set(20);')), [7n,7n]);
  for (const sep of ['\u0085','\u2028','\u2029']) {
    const guest = 'pub fnc main():int { const x = Signal<int>(1); // comment' + sep + 'x.set(7);\nreturn x.get(); }';
    assert.deepEqual(await run(guest), [7n,7n]);
  }
  for (const bad of ['1__0','10_', '0'.repeat(64)+'1']) {
    assert.throws(() => compile(source.replace('10',bad)), CompileError);
  }
  assert.throws(() => compile('// hidden\0\n'+source), CompileError);
  assert.throws(() => compile(source.replaceAll('count','suspends')), CompileError);
});

test('require pipe-delimited zero-argument computed and effect lambdas', () => {
  for (const head of ['Computed<int>(', 'Effect(']) {
    for (const invalid of ['()', '|x|', '|', '|||']) {
      const altered = source.replace(head + '||', head + invalid);
      assert.notEqual(altered, source);
      assert.throws(() => compile(altered), CompileError);
    }
  }
});

test('typed switch observes the active arm and preserves a manually written sink', async () => {
  const guest = await readFile(new URL('fixtures/reactive-switch.atto', import.meta.url), 'utf8');
  assert.deepEqual(await run(guest), [42n,42n]);
  const inactive = guest.replace('primary.set(80);','result.set(9); primary.set(80);').replace('fallback.update(|n| -> n + 7);','');
  assert.deepEqual(await run(inactive), [9n,9n]);
  assert.deepEqual(await run(guest.replace('writer.set(false);','')), [80n,80n]);
  for (const [a,b] of [['true','1'], ['false','0'], ['flag.get','primary.get'], ['primary.get','flag.get'], ['flag.get','writer.get'], ['writer.set','flag.set'], ['result.set','enabled.set'], ['result.get','flag.get']]) {
    assert.throws(() => compile(guest.replace(a,b)), CompileError);
  }
});

test('chained computeds publish to both sinks and preserve equal-value overrides', async () => {
  const guest = await readFile(new URL('fixtures/reactive-multi.atto', import.meta.url), 'utf8');
  const first = guest.replace('return second.get();', 'return first.get();');
  assert.deepEqual(await run(guest), [42n,42n]);
  assert.deepEqual(await run(first), [14n,14n]);
  const override = 'count.set(7); first.set(9); second.set(11); count.set(7);';
  assert.deepEqual(await run(guest.replace('count.set(7);', override)), [11n,11n]);
  assert.deepEqual(await run(first.replace('count.set(7);', override)), [9n,9n]);
  // Only the second derived value stays equal on a distinct source write.
  const cutoff = guest.replace('* 3', '* 0').replace('count.set(7);', 'second.set(11); count.set(7);');
  assert.deepEqual(await run(cutoff), [11n,11n]);
  assert.deepEqual(await run(cutoff.replace('return second.get();', 'return first.get();')), [14n,14n]);
});

test('nested batches settle a diamond once and disposal removes pending work', async () => {
  const guest = await readFile(new URL('fixtures/reactive-diamond.atto', import.meta.url), 'utf8');
  for (const [from, to, expected] of [
    ['sync.dispose();', 'sync.dispose();', 42n],
    ['sync.dispose();', '', 56n],
    ['sync.dispose();', 'sync.dispose(); sync.dispose();', 42n],
    ['result.set(9);', 'result.set(9); sync.dispose();', 9n],
    ['count.update(|n| -> n + 3);', 'count.set(1);', 9n],
    ['count.set(3);', 'count.set(9223372036854775807); count.set(3);', 42n],
    ['count.set(8);', 'count.set(9223372036854775807);', 42n],
    ['return result.get();', 'return total.get();', 56n],
  ]) {
    assert.ok(guest.includes(from));
    assert.deepEqual(await run(guest.replace(from, to)), [expected, expected]);
  }
  for (const [from, to] of [
    ['sync.dispose();', 'count.dispose();'], ['batch(||', 'batch(()'],
    ['five.get()', 'sync.get()'], ['sync.dispose();', 'sync.dispose(1);'],
  ]) assert.throws(() => compile(guest.replace(from, to)), CompileError);
});

test('computed predicate switches arms without evaluating dormant overflow', async () => {
  const guest = await readFile(new URL('fixtures/reactive-branch.atto', import.meta.url), 'utf8');
  for (const [extra, expected] of [
    ['', 42n],
    ['result.set(9); primary.set(9223372036854775806);', 9n],
    ['fallback.set(15);', 45n],
    ['primary.set(11); mode.set(0);', 22n],
    ['result.set(9); primary.set(21); mode.set(0);', 9n],
    ['primary.set(21); mode.set(0); primary.set(22);', 44n],
    ['sync.dispose(); mode.set(0);', 42n],
  ]) {
    assert.deepEqual(await run(guest.replace('return result', extra + ' return result')), [expected, expected]);
  }
  await assert.rejects(run(guest.replace('return result', 'mode.set(0); return result')), /E_REACTIVE_OVERFLOW/);
  for (const [from,to] of [
    ['mode.set(1)', 'enabled.set(true)'], ['primary.get()', 'enabled.get()'],
    ['if enabled.get()', 'if left.get()'], ['mode.read_only()', 'mode.write_only()'],
    ['eq 0', 'eq true'],
  ]) assert.throws(() => compile(guest.replace(from, to)), CompileError);
});

test('scoped observers and waits require a readable source from their own scheduler', async () => {
  const a = create_reactive_runtime(), b = create_reactive_runtime();
  const scope = a.reactive_scope(), local = a.signal(1), foreign = b.signal(1);
  const log = [];
  const forged = new Proxy({}, { get() { throw Error('unexpected property access'); } });
  for (const source of [foreign, foreign.read_only(), local.write_only(), forged]) {
    assert.throws(() => scope.subscribe(source, () => log.push('wrong')), {code: 'E_REACTIVE_OWNER'});
    assert.throws(() => scope.wait_until(source, () => true), {code: 'E_REACTIVE_OWNER'});
  }
  scope.subscribe(local.read_only(), value => log.push(value));
  const pending = scope.wait_until(local.read_only(), x => x === 2);
  a.batch(() => { local.set(2); scope.dispose(); });
  await assert.rejects(pending, {name: 'AbortError'});
  foreign.set(2);
  assert.deepEqual(log, [1]);
});
