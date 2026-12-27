import {execFile} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {promisify} from 'node:util';
import {compileNativeMain} from './compiler.mjs';

const run = promisify(execFile);

// All configuration is supplied by the trusted embedding host, never by source.
// Use a pinned Python executable and an operator-owned lock and store.
export function compileNativeNodeMain(source, config) {
  if (config?.profile !== 'regular') throw new Error('E_NATIVE_DENIED');
  const {python, driver, lock, store, package: pkg, symbol, signature} = config;
  if (![python, driver, lock, store].every(p => typeof p === 'string' && isAbsolute(p)))
    throw new Error('E_NATIVE_PATH');
  return compileNativeMain(source, {
    get profile() { return config.profile; },
    package: pkg, symbol, signature,
    async invoke(name, fn, a, b) {
      if (config.package !== name || config.symbol !== fn || config.signature !== signature)
        throw new Error('E_NATIVE_DENIED');
      const {stdout} = await run(python, ['-I', driver, '--profile', 'regular',
        '--allow-native', name, '--lock', lock, '--store', store, name,
        'call', fn, String(a), String(b)], {env:{}, timeout:15000, maxBuffer:4096});
      if (!/^-?(0|[1-9][0-9]{0,18})\n$/.test(stdout)) throw new Error('E_NATIVE_RESULT');
      return BigInt(stdout);
    }
  });
}
