import test from 'node:test';
import assert from 'node:assert/strict';
import {lowerNativeMain,compileNativeMain,compileUntrusted,compile} from '../src/compiler.mjs';
import {compileNativeNodeMain} from '../src/native-host.node.mjs';

const source = 'import m from "native:math"; pub fnc main(): int { return m.maximum(-2, 42); }';
const grant = {profile:'regular',package:'math',symbol:'maximum',signature:'i64,i64->i64'};
test('typed lowering and runtime revocation',async () => {
  let calls = 0;
  const host = {...grant, invoke(...args) {
    calls++;
    assert.deepEqual(args,['math','maximum',-2n,42n]);
    return 42n;
  }};
  const program = compileNativeMain(source,host);
  assert.equal(calls,0);
  assert.equal(await program.main(),42n);
  host.profile = 'tenant';
  await assert.rejects(program.main(),/E_NATIVE_DENIED/);
  assert.equal(calls,1);
});
test('closed syntax and admission before host invocation', async () => {
  for (const delta of [{profile:'tenant'},{profile:null},{package:'other'},
                       {symbol:'other'},{signature:'i32'}])
    assert.throws(()=>compileNativeMain(source,{...grant,...delta}),/E_NATIVE_DENIED/);
  for (const bad of [source+' extra',source.replace('m.', 'z.'),source.replace('42','9223372036854775808'),
                     source.replace('-2','true'),source.replace('math','../math'),source.replace('42','42,1')])
    assert.throws(()=>compileNativeMain(bad,grant),/E_NATIVE_SOURCE/);
  for (const fn of [compile,compileUntrusted]) assert.throws(()=>fn(source));
  assert.throws(()=>compileNativeNodeMain(source,{profile:'tenant'}),/E_NATIVE_DENIED/);
  for (const value of [42,2n**63n])
    await assert.rejects(compileNativeMain(source,{...grant,invoke:()=>value}).main(),/E_NATIVE_RESULT/);
});

import {mkdtempSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

test('bounded helper output, cancellation, timeout and admission', {skip:process.platform!=='linux'}, async t => {
  const store = mkdtempSync(join(tmpdir(),'native-limit-'));
  t.after(()=>rmSync(store,{recursive:true,force:true}));
  const helper = join(store,'helper');
  const pid = join(store,'pid');
  const script = text => writeFileSync(helper,'#!/bin/sh\n'+text+'\n',{mode:0o700});
  const compile = extra => compileNativeNodeMain(source,{...grant,mode:'standalone',
    helper,store,digest:'a'.repeat(64),...extra});
  for (const options of [{maxInFlight:0},{timeoutMs:Infinity},{signal:{}}])
    assert.throws(()=>compile(options),/E_NATIVE_LIMIT/);
  script('trap "" TERM; echo $$ > "$5/pid"; exec /bin/sleep 10');
  const controller = new AbortController();
  const program = compile({signal:controller.signal});
  const pending = program.main();
  for (let i=0;i<200 && !existsSync(pid);i++) await delay(5);
  assert.ok(existsSync(pid));
  await assert.rejects(program.main(),/E_NATIVE_BUSY/);
  controller.abort();
  await assert.rejects(pending,/E_NATIVE_CANCELLED/);
  assert.throws(()=>process.kill(Number(readFileSync(pid,'utf8')),0),{code:'ESRCH'});
  await assert.rejects(program.main(),/E_NATIVE_CANCELLED/);
  const limited = compile({timeoutMs:100});
  await assert.rejects(limited.main(),/E_NATIVE_TIMEOUT/);
  script('echo 42');
  assert.equal(await limited.main(),42n);
  script('echo 42; echo 7');
  await assert.rejects(compile().main(),/E_NATIVE_RESULT/);
  script('head -c 5000 /dev/zero >&2; echo 42');
  await assert.rejects(compile().main(),/E_NATIVE_OUTPUT_LIMIT/);
  script('echo private-detail >&2; exit 6');
  await assert.rejects(compile().main(),{message:'E_NATIVE_EXIT 6'});
});

test('AOT lowering needs a grant, preserves i64 and never invokes the host', () => {
  const plan = lowerNativeMain(source,{...grant,invoke(){assert.fail('host invoked');}});
  assert.ok(Object.isFrozen(plan));
  assert.deepEqual(plan,{package:'math',symbol:'maximum',signature:'i64,i64->i64',a:-2n,b:42n});
  assert.throws(()=>lowerNativeMain(source,{...grant,profile:'tenant'}), /E_NATIVE_DENIED/);
  assert.throws(()=>lowerNativeMain(source,{...grant,symbol:'other'}), /E_NATIVE_DENIED/);
});
