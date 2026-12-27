// Run explicitly with node tests/native-linux.mjs /absolute/path/to/atto-native-deps-abi.c /absolute/path/to/python3
import {compileNativeNodeMain} from '../src/native-host.node.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir,arch} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const [root,python] = process.argv.slice(2);
const driver = join(root,'tools/native.py');
const store = mkdtempSync(join(tmpdir(),'atto-js-'));
try {
  for (const [pkg,symbol,a,b,answer] of [
    ['math','maximum','-9223372036854775808','9223372036854775807',9223372036854775807n],
    ['checked','divide','84','2',42n], ['bits','xor_pair','44','6',42n]
  ]) {
    const artifact = join(root,'build',pkg+'.so');
    const lock = join(store,pkg+'.lock');
    const digest = createHash('sha256').update(readFileSync(artifact)).digest('hex');
    const target = {x64:'x86_64',arm64:'aarch64'}[arch()];
    writeFileSync(lock, 'package = "'+pkg+'"\nabi = "1.0"\ntarget = "linux-'+target+'"\nsha256 = "'+digest+'"\n');
    execFileSync(python,['-I',driver,'--profile','regular','--allow-native',pkg,'--lock',lock,
      '--store',store,pkg,'install',artifact]);
    const config = {python,driver,store,lock,profile:'regular',package:pkg,symbol,signature:'i64,i64->i64'};
    const source = 'import m from "native:'+pkg+'"; pub fnc main(): int { return m.'+symbol+'('+a+', '+b+'); }';
    const module = compileNativeNodeMain(source,config);
    assert.equal(await module.main(),answer);
    config.profile = 'tenant';
    await assert.rejects(module.main(),/E_NATIVE_DENIED/);
    config.profile = 'regular';
    writeFileSync(join(store,digest),'invalid');
    await assert.rejects(module.main(),/digest mismatch/);
    console.log(pkg,symbol,answer);
  }
} finally { rmSync(store,{recursive:true,force:true}); }
