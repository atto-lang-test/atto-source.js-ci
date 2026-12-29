import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {extract_rir1,transpile_to_worker} from '../src/transpile-worker.mjs';
import {lowerRir1} from '../src/rir1.mjs';

const source=readFileSync(new URL('rir1.atto',import.meta.url),'utf8');
test('typed local XOR region agrees with normal worker and restores all locals',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rir1-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {rir,initial,resultSlot}=extract_rir1(source);
  assert.equal(rir,'RIR1\nx01\nx20\nx32\n');
  assert.equal(resultSlot,3);
  const build=async (name,code)=>{
    const path=join(dir,name+'.mjs');
    writeFileSync(path,code);
    return import(pathToFileURL(path));
  };
  const worker=await build('worker',transpile_to_worker(source).module_source);
  const tenant=await worker.create_tenant({tenant:'rir',generation:1});
  const actual=await tenant.on_message();
  const {forward,inverse}=await build('step',lowerRir1(Buffer.from(rir)).module);
  const r=new BigUint64Array(initial);
  forward(r);
  assert.equal(actual.value,'-9223372036854775807');
  assert.equal(String(BigInt.asIntN(64,r[resultSlot])),actual.value);
  inverse(r);
  assert.deepEqual([...r],initial);
});
test('deny lossy updates, unchecked assumptions and nonlocal effects',()=>{
  for(const row of ['a ^^= a;', 'a = 0;', 'a = a + b;', 'a = c ^^ b;',
                    'a ^^= (b ^^ c);','a = a & b;','a ^^= 1;']) {
    const bad=source.replace('a ^^= b;',row);
    assert.doesNotThrow(()=>transpile_to_worker(bad));
    assert.throws(()=>extract_rir1(bad),{code:'E_RIR1_UNSUPPORTED'});
  }
  for(const bad of [source.replace('let int a','val int a'),
                    source.replace('return d','return a + d'),
                    source.replace('7;', 'sync task { return 7; };'),
                    source.replace('a ^^= b;', 'a ^^= b;'.repeat(255)),
                    source+' trailing'])
    assert.throws(()=>extract_rir1(bad));
});
