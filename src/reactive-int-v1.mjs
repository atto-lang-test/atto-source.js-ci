// Trusted direct ESM profile only. Source names are map keys, never emitted.
// Bounded straight-line main, earlier declarations only, no escaping handles.
export function emitReactiveInt(tokens, CompileError) {
  let i = 0;
  const bindings = new Map();
  const code = [
    "import { create_reactive_runtime } from '@atto-lang/source-js/reactive-state-v1';",
    'function checked(x) {',
    '  if (BigInt.asIntN(64,x) !== x) throw new RangeError("E_REACTIVE_OVERFLOW");',
    '  return x;',
    '}',
    'export function main() {',
    '  const { signal, computed, reactive_scope, batch } = create_reactive_runtime();',
    '  const scope = reactive_scope();',
    '  try {',
  ];
  const fail = message => { throw new CompileError('E_REACTIVE_INT: ' + message, tokens[i]); };
  const at = value => tokens[i]?.value === value;
  function take(...values) {
    for (const value of values) {
      if (!at(value)) fail('expected ' + value);
      i++;
    }
  }
  function name() {
    const t = tokens[i];
    if (t?.kind !== 'id' || !/^[a-z][a-z0-9_]{0,127}$/.test(t.value) ||
        /^(const|let|val|return|pub|fnc|int|if|else|then|end|for|while|true|false|await|self|define|actor|task|match|switch|select|void|bool|main|mut|class|struct|import|from|as|module|namespace|static|try|catch|finally|throw|raise|panic|trap|defer|recover|break|continue|null|new|fi|do|done|loop|unsafe|spawn|rt|susp|suspends)$/.test(t.value))
      fail('expected local identifier');
    i++;
    return t.value;
  }
  function lookup(key, access) {
    const b = bindings.get(key);
    if (!b || !b[access]) fail('missing ' + access + ' capability for ' + key);
    return b;
  }
  function booleanValue() {
    if (at('true') || at('false')) return tokens[i++].value;
    const b = lookup(name(), 'read');
    if (!b.boolean) fail('expected bool');
    take('.', 'get', '(', ')');
    return b.id + '.get()';
  }
  function conditional() {
    take('{', 'if');
    const condition = booleanValue();
    take('then', 'return');
    const yes = expression();
    take(';', 'fi', 'return');
    const no = expression();
    take(';', '}');
    return '(' + condition + ' ? ' + yes + ' : ' + no + ')';
  }
  function expression(parameter = null, min = 0, depth = 0) {
    if (depth > 32) fail('expression depth limit');
    let value;
    if (at('(')) {
      i++;
      value = expression(parameter, 0, depth + 1);
      take(')');
    } else if (tokens[i]?.kind === 'int') {
      const n = BigInt(tokens[i].value.replaceAll('_',''));
      if (n > 9223372036854775807n) fail('integer out of range');
      value = n + 'n';
      i++;
    } else {
      const key = name();
      if (key === parameter) value = 'v';
      else {
        const b = lookup(key, 'read');
        if (b.boolean) fail('expected int');
        take('.');
        const method = name();
        if (method !== 'get' && !(method === 'peek' && b.cell)) fail('invalid read');
        take('(', ')');
        value = b.id + '.' + method + '()';
      }
    }
    while (at('+') || at('-') || at('*')) {
      const precedence = at('*') ? 2 : 1;
      if (precedence < min) break;
      const op = tokens[i++].value;
      const rhs = expression(parameter, precedence + 1, depth + 1);
      value = 'checked(' + value + op + rhs + ')';
    }
    return value;
  }
  function mutation(allowUpdate) {
    const b = lookup(name(), 'write');
    take('.');
    if (at('set')) {
      take('set','(');
      const arg = b.boolean ? booleanValue() : expression();
      take(')', ';');
      return b.id + '.set(' + arg + ');';
    }
    if (!allowUpdate || !b.read || b.boolean) fail('expected set');
    take('update','(','|');
    const param = name();
    take('|','->');
    const arg = expression(param);
    take(')', ';');
    return b.id + '.update(v => ' + arg + ');';
  }
  function statement(depth = 0) {
    if (at('batch') && tokens[i + 1]?.value === '(') {
      if (depth >= 32) fail('batch nesting limit');
      take('batch','(','|','|','->','{');
      code.push('    batch(() => {');
      while (!at('}')) statement(depth + 1);
      take('}',')',';');
      code.push('    });');
      return;
    }
    if (tokens[i + 2]?.value === 'dispose') {
      const handle = lookup(name(), 'effect');
      take('.', 'dispose', '(', ')', ';');
      code.push('    ' + handle.id + '();');
      return;
    }
    code.push('    ' + mutation(true));
  }
  if (tokens.length > 2048) fail('token limit');
  take('pub','fnc','main','(',')',':','int','{');
  while (!at('return')) {
    if (!at('const')) {
      statement();
      continue;
    }
    take('const');
    const key = name();
    if (bindings.has(key)) fail('duplicate binding');
    if (bindings.size >= 64) fail('binding limit');
    take('=');
    const id = 'b' + bindings.size;
    const effect = at('Effect');
    let init, boolean = false, read = false, write = false, cell = false;
    if (at('Signal') || at('Computed')) {
      cell = at('Signal');
      i++;
      take('<');
      boolean = at('bool');
      take(boolean ? 'bool' : 'int','>','(');
      if (!cell) take('|','|','->');
      let value;
      if (boolean && !cell) {
        const left = expression();
        take('eq');
        value = '(' + left + ' === ' + expression() + ')';
      } else {
        value = boolean ? booleanValue() : (!cell && at('{') ? conditional() : expression());
      }
      init = (cell ? 'signal(' : 'computed(() => ') + value + ')';
      read = true;
      write = cell;
    } else if (at('Effect')) {
      take('Effect','(','|','|','->','{');
      init = 'scope.effect(() => { ' + mutation(false) + ' })';
      take('}');
    } else {
      const source = name();
      take('.');
      read = at('read_only');
      write = at('write_only');
      if (!read && !write) fail('expected capability view');
      const b = lookup(source, 'cell');
      if (!b.read || !b.write) fail('cannot upgrade a view');
      boolean = b.boolean;
      cell = true;
      init = b.id + '.' + tokens[i++].value + '()';
      take('(');
    }
    take(')', ';');
    bindings.set(key, {id, read, write, cell, boolean, effect});
    code.push('    const ' + id + ' = ' + init + ';');
  }
  take('return');
  code.push('    return ' + expression() + ';');
  take(';','}','<eof>');
  return code.concat('  } finally { scope.dispose(); }','}', '').join('\n');
}
