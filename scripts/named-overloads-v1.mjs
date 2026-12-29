// node scripts/named-overloads-v1.mjs <fixtures/virtual-construction-v1/named-overloads-v1.json>
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {compileAttachedStruct} from '../src/attached-struct-v1.mjs';

assert.equal(process.argv.length,3,'expected shared contract path');
const raw=readFileSync(process.argv[2]);
assert.equal(createHash('sha256').update(raw).digest('hex'),
  '6c4fb9f00e52b7322347efbadab8e489c51938b5957e0065bffa341a137def38','contract identity');
const {schema_version,profile,cases}=JSON.parse(raw);
assert.equal(schema_version,1);
assert.equal(profile,'struct-named-overloads-v1');
assert.equal(cases.length,46);
assert.equal(new Set(cases.map(c=>c.id)).size,cases.length);
let executed=0,rejected=0;
for(const {source,id,expect,result,reason} of cases){
  const compile=()=>compileAttachedStruct(source,{omissionDefaults:true});
  if(expect==='reject'){
    assert.ok(reason,id);
    assert.throws(compile,e=>e.message.startsWith('E_ATTACHED_STRUCT:')&&e.message.includes(reason),id);
    rejected++;
  }else{
    assert.equal(expect,'return');
    const code=compile();
    assert.equal(code,compile(),id);
    const guest=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64')+'#'+id);
    assert.equal(guest.main(),BigInt(result),id);
    executed++;
  }
}
assert.deepEqual([executed,rejected],[26,20]);
console.log(profile,{executed,rejected});
