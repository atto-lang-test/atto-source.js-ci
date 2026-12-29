import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { compile, CompileError, compileUntrusted, compileToIR } from '../src/compiler.mjs';
import { signal, effect } from '../src/reactive-state-v1.mjs';

const source = await readFile(new URL('fixtures/reactive-main.atto', import.meta.url), 'utf8');
async function run(input) {
  const dir = await mkdtemp(fileURLToPath(new URL('./generated-', import.meta.url)));
  try {
    const path = join(dir, 'guest.mjs');
    await writeFile(path, compile(input));
    const guest = await import(pathToFileURL(path).href);
    return [guest.main(), guest.main()];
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
