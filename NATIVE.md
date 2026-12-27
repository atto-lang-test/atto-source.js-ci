# Native main preview

The opt-in Node host compiles one import followed by a scalar main returning a
binary i64 call. It uses the compiler lexer and sends signed integers as decimal
strings to the Linux helper in atto-native-deps-abi.c. No generated source is
evaluated. Normal compile and compileUntrusted have no native capability.

```atto
import m from "native:math";
pub fnc main(): int { return m.maximum(-2, 42); }
```

Call compileNativeNodeMain(source, config) from the native-host.node subpath
and await the returned object's main(). Supply trusted absolute python, driver
(tools/native.py), store and lock paths, profile regular, package math,
symbol maximum and signature i64,i64->i64. Treat the lock, driver, interpreter,
helper, environment and its libraries as host-owned immutable inputs.
Do not expose this API or configuration to tenants. One child per call.
No actor cancellation, general FFI, generated bindings or cached native IR yet.

Run node --test tests/native-import.test.mjs. After make in the ABI checkout,
run node tests/native-linux.mjs /absolute/abi/root /absolute/python3 on Linux.
