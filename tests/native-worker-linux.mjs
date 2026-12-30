import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnNodeActor} from '../src/actor-host.node.mjs';
import {compileNativeNodeMain,openSupervisedNativeWorker,createNativeBudget} from '../src/native-host.node.mjs';

const [root,manager] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(),'atto-worker-'));
const workDir = join(dir,'data'), store = join(dir,'store');
const budget = createNativeBudget(1);
let supervisor;
try {
  mkdirSync(workDir,{mode:0o700});
  mkdirSync(store,{mode:0o700});
  const artifact = join(root,'build/archive_store.so');
  const digest = createHash('sha256').update(readFileSync(artifact)).digest('hex');
  const manifest = join(dir,'.atto.pkg.toml');
  const helper = join(root,'build/pinned');
  const base = 'schema_version="1"\n[project]\nroot="."\nname="test"\nversion="1"\n[entrypoints]\nmain="main.atto"\n';
  writeFileSync(join(dir,'main.atto'),'');
  writeFileSync(manifest,base+'[native]\narchive_store="'+digest+'"\n');
  execFileSync(manager,[manifest,'--profile','regular','--allow-native','archive_store',digest,
    '--host',helper,store,'install',artifact]);

  // Test-only wrapper records the PID before exec, then disappears.
  const spy = join(dir,'manager');
  writeFileSync(spy,'#!/bin/sh\necho "$$" >worker.pid\nexec '+ "'"+manager.replaceAll("'","'\\''")+"'"+' "$@"\n',{mode:0o700});
  const actor = join(dir,'supervisor.mjs');
  writeFileSync(actor,`
    let exits = 0;
    export function receive(m,self) {
      if (m === 'count') self.respond(exits);
      else {
        if (m.kind !== 'native_worker_exit' || !m.generation) throw Error('wrong notice');
        exits++;
        self.respond(m.signal === 'SIGKILL' ? 'replace' : 'stop');
      }
      self.done();
    }`);
  supervisor = spawnNodeActor({moduleUrl:pathToFileURL(actor)});
  await supervisor.ready;
  const cfg = {mode:'project',profile:'regular',signature:'bytes->i64',package:'archive_store',
    symbol:'session_blocking',digest,manifest,manager:spy,helper,store,workDir,budget};
  const open = () => openSupervisedNativeWorker(cfg,supervisor);
  const pid = () => Number(readFileSync(join(workDir,'worker.pid'),'utf8'));
  await assert.rejects(openSupervisedNativeWorker({...cfg,profile:'tenant'},supervisor),/DENIED/);
  assert(!existsSync(join(workDir,'worker.pid')));
  const first = await open();
  const op = (...data) => Uint8Array.of(...data);
  assert.equal(await first.worker.call(op(1)),1n);
  const original = pid();
  assert(Number.isSafeInteger(original) && original > 1);
  await assert.rejects(first.worker.call(op(1)),/E_NATIVE_CALL/);
  assert.equal(await first.worker.call(op(2,0,255,128)),1n);
  const verify = op(3,1,0,0,0,0,0,0,0,0,255,128);
  assert.equal(await first.worker.call(verify),3n);
  assert.equal(pid(),original);
  process.kill(original,'SIGKILL');
  assert.equal(await first.decision,'replace');
  const next = await open();
  assert.notEqual(first.generation,next.generation);
  await assert.rejects(first.worker.call(op(2)),/CLOSED/);
  await assert.rejects(next.worker.call(verify),/E_NATIVE_CALL/);
  assert.equal(await next.worker.call(op(1)),1n);
  assert.equal(await next.worker.call(verify),3n);
  assert.equal(await next.worker.call(op(2)),2n);
  assert.equal(await next.worker.call(op(4)),1n);
  await next.worker.close();
  assert.equal(await next.decision,'stop');
  assert.equal(await supervisor.request('count'),2);
  const source = `import store from "native:archive_store";
pub fnc main(Bytes payload): int {
  const NativeHandle<store.Archive> db = store.open_blocking();
  defer db.close();
  const int row = db.append_blocking(payload);
  return db.verify_blocking(row, payload);
}`;
  const policy = {...cfg,signature:'archive-session-v1',supervisor};
  const program = compileNativeNodeMain(source,policy);
  assert.throws(()=>compileNativeNodeMain(source,{...policy,budget:undefined}),/DENIED/);
  assert.throws(()=>compileNativeNodeMain(source,cfg),/DENIED/);
  policy.profile='tenant';
  await assert.rejects(program.main(op(1)),/DENIED/);
  policy.profile='regular';
  const old = pid();
  await assert.rejects(program.main(new Uint8Array(1048577)),/E_NATIVE_BYTES/);
  assert.equal(pid(),old);
  const input = op(0,255,128,0);
  const pending = program.main(input);
  input.fill(42);
  await assert.rejects(program.main(input),/E_NATIVE_BUSY/);
  assert.equal(await pending,4n);
  // Fresh worker verifies the original snapshot, after scoped cleanup.
  const reader = await open();
  await reader.worker.call(op(1));
  assert.equal(await reader.worker.call(op(3,3,0,0,0,0,0,0,0,0,255,128,0)),4n);
  await reader.worker.call(op(4));
  await reader.worker.close();
  await reader.decision;
  const declared = readFileSync(manifest);
  writeFileSync(manifest,base);
  await assert.rejects(program.main(input),/E_NATIVE_(EXIT|IO|CLOSED)/);
  writeFileSync(manifest,declared);
  assert.equal(await program.main(op()),0n);
  assert.equal(await program.main(new Uint8Array(1048576)),1048576n);
  const explicit = compileNativeNodeMain(source.replace('defer db.close();','')
    .replace('return db.verify_blocking(row, payload);','db.close(); return row;'),policy);
  assert.equal(await explicit.main(op(99)),6n);
  console.log('Scoped native source, snapshot, contention, grant failure and reacquisition passed');
  console.log('Worker crash, actor notification, replacement, stale handle and SQLite reopen passed');
} finally {
  await budget.close();
  await supervisor?.close();
  rmSync(dir,{recursive:true,force:true});
}
