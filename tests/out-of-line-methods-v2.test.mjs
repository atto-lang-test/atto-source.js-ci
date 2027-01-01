import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileProgramV2,compileToProgramIRV2,compileProgramIRV2
} from '../src/program-v2.mjs';

let serial=0;
const importEsm=esm=>import('data:text/javascript;charset=utf-8,'+
  encodeURIComponent(esm)+'#out-of-line-'+serial++);
const load=source=>importEsm(compileProgramV2(source));
const file=(...lines)=>lines.join('\n');
const X='pub define class X as end';

test('every receiver spelling attaches a method, in both parameter orders',async()=>{
  for(const receiver of ['X self','X','X _','self: X'])
    for(const params of ['int a, bool b','a: int, b: bool','int a, b: bool','a: int, bool b']){
      const source=file(X,`pub mtd (${receiver}) pick(${params}): int { return a; }`,
        'pub fnc main(): int { val x = new X(); return x.pick(42, true); }');
      const mod=await load(source);
      assert.equal(mod.main(),42n,source);
      assert.equal(new mod.X().pick(7n,false),7n,source);
    }
});

test('an out-of-line method lowers to the same IR as an inline one',()=>{
  const main='pub fnc main(): int { val x = new X(); return x.f(42); }';
  const inline=file('pub define class X as','  pub mtd f(int a): int { return a; }','end',main);
  const after=file(X,'pub mtd (X self) f(int a): int { return a; }',main);
  const before=file(main,'pub mtd (X self) f(int a): int { return a; }',X);
  assert.deepEqual(compileToProgramIRV2(after),compileToProgramIRV2(inline));
  assert.deepEqual(compileToProgramIRV2(before),compileToProgramIRV2(inline));
});

test('visibility is that of the out-of-line declaration',async()=>{
  for(const word of ['','private ']){
    const source=file(X,word+'mtd (X self) f(int a): int { return a; }');
    assert.equal(compileToProgramIRV2(source).classes[0].methods[0].pub,false);
    assert.throws(()=>compileProgramV2(source+
      '\npub fnc main(): int { val x = new X(); return x.f(1); }'),/public scalar method|private method/);
  }
});

test('a method slot is name plus arity across both declaration forms',async()=>{
  const mod=await load(file('pub define class X as','  pub mtd f(int a): int { return a; }','end',
    'pub mtd (X self) f(int a, int b): int { return a + b; }'));
  assert.equal(new mod.X().f(1n),1n);
  assert.equal(new mod.X().f(1n,2n),3n);
  assert.throws(()=>compileProgramV2(file('define class X as','  pub mtd f(int a): int { return a; }','end',
    'pub mtd (X self) f(b: bool): int { return 1; }')),/duplicate method name\/arity X\.f\/1/);
  assert.throws(()=>compileProgramV2(file(X,'pub mtd (X self) f(int a): int { return a; }',
    'pub mtd (X self) f(a: int): int { return a; }')),/duplicate method name\/arity X\.f\/1/);
});

test('an out-of-line method satisfies an interface',()=>{
  const contract=file('define interface HasF as','  f(int a): int;','end');
  const cls='define class X implements HasF as end';
  assert.throws(()=>compileProgramV2(file(contract,cls)));
  compileProgramV2(file(contract,cls,'pub mtd (X self) f(int a): int { return a; }'));
});

test('malformed receivers fail closed',()=>{
  const cases=[
    ['pub mtd (Y self) f(int a): int { return a; }',/unknown class Y/],
    ['pub mtd (mut X self) f(int a): int { return a; }',/mutable out-of-line receiver/],
    ['pub mtd (X self) f(self, int a): int { return a; }',/receiver is already declared/],
    ['pub mtd (X self) mtd f(int a): int { return a; }',/DUPLICATE_METHOD_INTRODUCER/],
    ['pub mtd (X other) f(int a): int { return a; }',/expected \)/],
    ['pub mtd () f(int a): int { return a; }',/./],
    ['pub mtd (X self',/expected \)/],
    ['pub mtd (X self) f',/expected \(/],
    ['pub mtd (',/./]
  ];
  for(const [line,pattern] of cases)
    assert.throws(()=>compileProgramV2(file(X,line)),error=>{
      assert(!(error instanceof TypeError),line+': '+error.stack);
      assert.match(error.message,pattern,line);return true;
    });
});

const V='pub mtd (X self) v(int a, bool b): void { return; }';
const main=body=>`pub fnc main(): int { ${body} }`;

test('a void method call is a statement and keeps its arguments evaluated in order',async()=>{
  const source=file(X,V,'pub mtd (X self) f(int a): int { return a; }',
    main('val x = new X(); x.v(1, true); const y = x.f(40); x.v(b = false, a = y); return y + 2;'));
  assert.equal((await load(source)).main(),42n);
  const ir=compileToProgramIRV2(source);
  assert.equal(ir.functions[0].body.kind,'seqVoidCall');
  assert.equal(ir.functions[0].body.call.kind,'methodCall');
  assert.equal((await importEsm(compileProgramIRV2(JSON.parse(JSON.stringify(ir))))).main(),42n);
  const trap=await load(file(X,V,'fnc bad(int a): int { return 1 / a; }',
    main('val x = new X(); x.v(bad(0), true); return 42;')));
  assert.throws(()=>trap.main(),/DIVISION_BY_ZERO/);
});

test('void method statements stay checked',()=>{
  const cases=[
    ['return x.v(1, true);',/./],
    ['const y = x.v(1, true); return 1;',/./],
    ['x.v(1); return 1;',/method arity mismatch/],
    ['x.v(true, 1); return 1;',/./],
    ['x.zz(1); return 1;',/unknown method X\.zz/],
    ['x.f(1); return 1;',/VOID_STATEMENT_REQUIRES_VOID_RETURN/],
    ['x.p(1); return 1;',/private method call/],
    ['z.v(1, true); return 1;',/VOID_STATEMENT_DIRECT_CALL_REQUIRED/]
  ];
  const head=file(X,V,'pub mtd (X self) f(int a): int { return a; }',
    'mtd (X self) p(int a): void { return; }');
  for(const [body,pattern] of cases)
    assert.throws(()=>compileProgramV2(file(head,main('val x = new X(); '+body))),pattern,body);
});

test('serialized IR cannot use a void method as a value',()=>{
  const ir=compileToProgramIRV2(file(X,V,main('val x = new X(); x.v(1, true); return 42;')));
  const asValue=structuredClone(ir);
  asValue.functions[0].body=asValue.functions[0].body.call;
  assert.throws(()=>compileProgramIRV2(asValue),/void method cannot be used as expression/);
  const intCall=structuredClone(ir);
  intCall.functions[0].body.call={kind:'int',value:'1'};
  assert.throws(()=>compileProgramIRV2(intCall),/void-call sequence requires a direct call/);
});
