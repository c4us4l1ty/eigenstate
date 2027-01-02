// Eigenstate checker tests (src/check.mjs): types, dimensions, names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'eigenstate.mjs');

const errorsOf = (src) => checkProgram(parse(src)).errors;
const ok = (src) => assert.deepEqual(errorsOf(src), [], `expected clean check for: ${src}`);
const bad = (src, pattern) => {
  const errs = errorsOf(src);
  assert.ok(errs.length > 0, `expected check errors for: ${src}`);
  if (pattern) assert.ok(errs.some((e) => pattern.test(e)), `expected ${pattern} in: ${errs.join(' | ')}`);
};

test('checker: dimensionally correct velocity is accepted', () => {
  ok(`
    fn speed(d: real<km>, t: real<s>) -> real<km/s> { return d / t }
    fn main { print speed(10.0, 2.0) }
  `);
});

test('checker: adding length and time is refused', () => {
  bad(`fn f(d: real<km>, t: real<s>) -> real { return d + t }`, /dimension mismatch/);
});

test('checker: return dimension must match declaration', () => {
  bad(`fn f(d: real<km>, t: real<s>) -> real<km/s> { return d * t }`, /dimension mismatch/);
});

test('checker: dimensioned argument to dimensionless parameter is refused', () => {
  bad(`
    fn f(x: real) -> real { return x }
    fn g(d: real<km>) -> real { return f(d) }
  `, /dimension mismatch/);
});

test('checker: bare literals adopt the expected dimension', () => {
  ok(`
    fn f() -> real<km> { return 9800.0 }
    fn g() -> int { return 0 }
    fn main { print f() }
  `);
});

test('checker: sqrt of an odd-exponent dimension is refused, even is accepted', () => {
  bad(`fn f(x: real<km>) -> real { return sqrt(x) }`, /odd exponent/);
  ok(`fn f(x: real<km^2>) -> real<km> { return sqrt(x) }`);
});

test('checker: unbound identifier and wrong arity are refused', () => {
  bad(`fn main { print zzz }`, /unbound identifier/);
  bad(`
    fn add(a: real, b: real) -> real { return a + b }
    fn main { print add(1.0) }
  `, /expected 2 argument/);
});

test('checker: int promotes to real, real does not demote to int', () => {
  ok(`fn f(x: real) -> real { return x } fn main { print f(2) }`);
  bad(`fn f(x: int) -> int { return x } fn main { print f(2.5) }`, /expected int/);
});

test('checker: reassignment must respect the declared variable type', () => {
  bad(`fn main { let n: int = 1 n = 2.5 }`, /expected int/);
});

test('checker: function that may fall off the end is refused', () => {
  bad(`
    fn f(n: int) -> int { if n > 0 { return 1 } }
    fn main { print f(1) }
  `, /without returning/);
});

test('checker: record literal must provide exactly the declared fields', () => {
  const prelude = `
    record Point { x: real<km>, y: real<km> }
    fn origin() -> Point { return Point { x: 0.0, y: 0.0 } }
  `;
  ok(prelude + `fn main { print origin().x }`);
  bad(prelude.replace('y: 0.0', 'z: 0.0'), /no field 'z'|missing field 'y'/);
  bad(`
    record Point { x: real<km>, y: real<km> }
    fn f(p: Point) -> real<km> { return p.z }
  `, /no field 'z'/);
});

test('checker: shipped wrong-units example is refused with a dimension error', () => {
  const src = readFileSync(new URL('../examples/orbital_wrong_units.es', import.meta.url), 'utf8');
  const errs = errorsOf(src);
  assert.ok(errs.length > 0);
  assert.ok(errs.some((e) => /dimension mismatch/.test(e)), errs.join(' | '));
});

test('checker: shipped orbital example passes with no errors', () => {
  const src = readFileSync(new URL('../examples/orbital_design.es', import.meta.url), 'utf8');
  assert.deepEqual(errorsOf(src), []);
});

test('checker: shipped design_space example passes with no errors', () => {
  const src = readFileSync(new URL('../examples/design_space.es', import.meta.url), 'utf8');
  assert.deepEqual(errorsOf(src), []);
});

// ---- Profiles ----

function profileDecls() {
  return parse(`
    space s { x: real in [0.0, 4.0] }
    profile phone { max_x: real = 2.0, energy_bound: real = 0.000000001 }
    profile desk { max_x: real = 4.0, energy_bound: real = 0.0000001 }
    constraint small { cfg.x <= profile.max_x }
    eigenstate { space s profile phone subject to [small] minimize cfg.x as distance mode one limit 4 evidence full }
    fn main { print "x" }
  `).decls;
}

test('profile: valid profile declaration and search passes', () => {
  const { errors } = checkProgram({kind:'Program',decls:profileDecls()});
  assert.deepEqual(errors, []);
});

test('profile: search reading profile field without declaring a profile is refused', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    profile phone { max_x: real = 2.0 }
    constraint small { cfg.x <= profile.max_x }
    eigenstate { space s subject to [small] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /profile\./);
});

test('profile: search reading a field its declared profile does not have is refused', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    profile phone { max_x: real = 2.0 }
    constraint small { cfg.x <= profile.energy_bound }
    eigenstate { space s profile phone subject to [small] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /energy_bound/);
});

test('profile: non-constant field value is refused (profiles hold declared constants)', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    fn some_value { return 2.0 }
    profile phone { max_x: real = some_value() }
    constraint small { cfg.x <= profile.max_x }
    eigenstate { space s profile phone subject to [small] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /finite compile-time constant/);
});

test('profile: duplicate field is refused', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    profile phone { max_x: real = 2.0, max_x: real = 3.0 }
    constraint small { cfg.x <= profile.max_x }
    eigenstate { space s profile phone subject to [small] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /duplicate field/);
});

// ---- Multi-objective (Pareto) ----

test('pareto: mode one with two objectives is refused (a scalarized winner would be a lie)', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    constraint any { cfg.x >= 0 }
    eigenstate { space s subject to [any] minimize cfg.x as a minimize cfg.x as b mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /mode 'one'/);
});

test('pareto: duplicate objective names are refused', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    constraint any { cfg.x >= 0 }
    eigenstate { space s subject to [any] minimize cfg.x as same minimize cfg.x as same mode pareto evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /duplicate objective name/);
});

test('pareto: maximized objectives are type-checked like minimized ones', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    constraint any { cfg.x >= 0 }
    eigenstate { space s subject to [any] minimize cfg.x as a maximize "text" as b mode pareto evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /must be numeric/);
});

// ---- @derive Memo purity ----

test('checker: @derive Memo on a pure function is accepted', () => {
  ok(`
    @derive Memo
    fn fib(n: int) -> int { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }
    fn main { print fib(10) }
  `);
});

test('checker: @derive Memo on a printing function is refused', () => {
  bad(`
    @derive Memo
    fn loud(x: real) -> real { print x return x }
    fn main { print loud(1.0) }
  `, /not pure/);
});

test('checker: @derive Memo impurity is transitive through helpers', () => {
  bad(`
    fn helper(x: real) -> real { print x return x }
    @derive Memo
    fn f(x: real) -> real { return helper(x) }
    fn main { print f(1.0) }
  `, /not pure/);
});

test('checker: @derive Memo on an admitting function is refused', () => {
  bad(`
    @derive Memo
    fn f(x: real) -> real { admit y = x return y }
    fn main { print f(1.0) }
  `, /not pure/);
});

test('profile: same field name with different types across profiles is refused (union typing would be order-dependent)', () => {
  const { errors } = checkProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    profile a { bound: real<km> = 2.0 }
    profile b { bound: real = 2.0 }
    constraint small { cfg.x <= profile.bound }
    eigenstate { space s profile a subject to [small] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /conflicting types across profiles/);
});

test('checker: same cfg field name with different types across spaces is refused', () => {
  const { errors } = checkProgram(parse(`
    space a { x: int in [0, 4] }
    space b { x: real in [0.0, 4.0] }
    constraint ok { cfg.x >= 0 }
    eigenstate { space a subject to [ok] minimize cfg.x mode one evidence full }
    fn main { print "x" }
  `));
  assert.match(errors.join('\n'), /conflicting types across spaces/);
});

// ---- H0: builtins fail closed ----
//
// Before H0 every builtin's non-numeric fallback returned `{base:'any'}`
// without a diagnostic, so these programs passed `eigenstate check` and only
// failed later inside rustc (or produced NaN in the interpreter). The checker
// is the gate, so a known wrong argument type must be an error here.

test('checker: abs of a string is refused', () => {
  bad(`fn main { print abs("hello") }`, /builtin 'abs': expected a numeric argument, got string/);
});

test('checker: sqrt of a bool is refused', () => {
  bad(`fn main { print sqrt(true) }`, /builtin 'sqrt': expected a numeric argument, got bool/);
});

test('checker: floor/ceil/round of a string are refused', () => {
  for (const name of ['floor', 'ceil', 'round']) {
    bad(`fn main { print ${name}("x") }`, new RegExp(`builtin '${name}': expected a numeric argument`));
  }
});

test('checker: sin/cos/exp/log of a string are refused', () => {
  for (const name of ['sin', 'cos', 'exp', 'log']) {
    bad(`fn main { print ${name}("x") }`, new RegExp(`builtin '${name}': expected a numeric argument`));
  }
});

test('checker: pow with a non-numeric base is refused', () => {
  bad(`fn main { print pow("x", 2) }`, /builtin 'pow': expected a numeric argument, got string/);
});

test('checker: min/max of two strings are refused', () => {
  bad(`fn main { print min("a", "b") }`, /builtin 'min': expected a numeric argument, got string/);
  bad(`fn main { print max("a", "b") }`, /builtin 'max': expected a numeric argument, got string/);
});

test('checker: min and max are callable builtins (min used to be a reserved word)', () => {
  ok(`fn main { print min(1, 2) + max(1, 2) }`);
  ok(`
    fn f(a: real<km>, b: real<km>) -> real<km> { return min(a, b) }
    fn main { print f(1.0, 2.0) }
  `);
});

test('checker: min refuses mismatched dimensions', () => {
  bad(`
    fn f(a: real<km>, b: real<s>) -> real { return min(a, b) }
    fn main { print f(1.0, 2.0) }
  `, /builtin 'min': dimension mismatch/);
});

// Note: `numericArgOf` tolerates an argument typed `any` (constructs outside
// the typed core, SYNTAX-v0.2 §5) because the checker cannot decide it.
// Indexing is the only producer of `any`, and the v0.2 grammar has no array
// literal or array type, so no checked program can reach that branch today;
// the tolerance exists so adding arrays does not immediately reject them.

// ---- H0b: bug-hunt regressions ----

// `print` of a record was refused here while the engines disagreed about the text
// (the interpreter said `[object Object]`). The form is agreed now — docs/ESIR-v0.2.md
// §1.27 — and the agreement itself is measured in tests/aggregate_text.test.mjs, so
// this level only asserts that the checker stops refusing a value it has a form for.
test('checker: print of a record is accepted (the text form is agreed)', () => {
  ok(`record R { a: int } fn main { let r = R { a: 1 } print r }`);
  ok(`record R { a: int, b: [real; 2] } fn main { let rs: [R; 2] = [R { a: 1, b: [0.5, 1.5] }, R { b: [2.5, 3.5], a: 2 }] print rs }`);
});

test('checker: print of a void call is refused', () => {
  bad(`fn v { print "v" } fn main { print v() }`, /cannot print a value of type void/);
});

test('checker: binding a void expression is refused', () => {
  bad(`fn v { print "v" } fn main { let x = v() print x }`, /expression has no value/);
});

test('checker: a literal zero divisor is refused', () => {
  bad(`fn main { print 5 % 0 }`, /operator '%': divisor is zero/);
});

test('checker: an integer literal no engine can hold exactly is real, not int', () => {
  // It used to be typed int and printed different digits in each engine. The rule
  // was "fits in i64", which is not the range that matters: the interpreter's int
  // is an IEEE double, so the two engines disagree above 2^53 — found while
  // writing the array-print corpus (docs/ESIR-v0.2.md §1.26).
  ok(`fn main { print 1000000000000000000000 }`);
  bad(`fn f() -> int { return 1000000000000000000000 }`, /exact integer range/);
  ok(`fn main { print 9007199254740991 }`);
  bad(`fn main { let x: int = 9007199254740992 }`, /exact integer range/);
});

test('checker: real literals are real by spelling, not by value', () => {
  // `1.0` is real by spelling but still adopts an integer-valued literal
  // position (documented, SYNTAX §3); `1.5` cannot. Before the spelling fix
  // `1.0 * 1e21` was two ints and emitted `1i64 * 1e+21f64`.
  ok(`fn f(x: int) -> int { return x } fn main { print f(1.0) }`);
  bad(`fn f(x: int) -> int { return x } fn main { print f(1.5) }`, /cannot be an int/);
  ok(`fn main { print 1.0 * 2.0 }`);
});

test('checker: bool dimensions need no numeric bounds', () => {
  ok(`
    space s { b: bool }
    eigenstate { space s minimize 1.0 as o mode all }
    fn main { print "m" }
  `);
});

test('checker: main takes no parameters', () => {
  bad(`fn main(x: int) { print x }`, /'main' is the entry point and takes no parameters/);
});

test('checker: the eig_ prefix is reserved for the native backend', () => {
  bad(`fn eig_mod(a: int, b: int) -> int { return 1 } fn main { print eig_mod(1, 2) }`,
    /reserved for the native backend/);
  bad(`record eig_R { a: int } fn main { print 1 }`, /reserved for the native backend/);
  bad(`space s { eig_x: int in [1, 2] } eigenstate { space s minimize cfg.eig_x as o mode all } fn main { print "m" }`,
    /reserved 'eig_' prefix/);
});

// ---- services: sibling resolution and shadowing ----
test('services: a method named like a top-level function is refused', () => {
  const ast = parse(`
    fn get(k: int) -> int { return k }
    service db {
        get(k: int) -> int { return k * 2 }
    }
    fn main { print db.get(1) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /service 'db': method 'get' shadows a function/.test(e)),
    errors.join(' | '));
});

test('services: two services may reuse a method name', () => {
  const ast = parse(`
    service a { get(k: int) -> int { return k } }
    service b { get(k: int) -> int { return k + 1 } }
    fn main { print a.get(1) + b.get(1) }
  `);
  assert.deepEqual(checkProgram(ast).errors, []);
});

// ---- capabilities: gating is a static check, not a comment ----
test('capabilities: a gated service is callable where the capability is declared', () => {
  const ast = parse(`
    capability net { connect(url) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    fn main { print db.get(3) }
  `);
  assert.deepEqual(checkProgram(ast).errors, []);
});

test('capabilities: a service requiring an undeclared capability is refused', () => {
  const ast = parse(`
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    fn main { print db.get(3) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /service 'db' requires capability 'net', which no 'capability net' declaration provides/.test(e)),
    errors.join(' | '));
});

test('capabilities: a narrowed body cannot reach a capability it does not hold', () => {
  const ast = parse(`
    capability net { connect(url) }
    capability disk { read(path) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    fn narrowed(k: int) requires [disk] -> int { return db.get(k) }
    fn main { print narrowed(2) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /service 'db' method 'get' requires capability 'net', which function 'narrowed' does not hold/.test(e)),
    errors.join(' | '));
});

test('capabilities: authority cannot be handed up to a gated callee', () => {
  // The subtle case: `main requires []` holds nothing, and `gated` declares it
  // needs `net`. Without a precondition on the callee, entering `gated` would
  // *create* authority the caller never had.
  const ast = parse(`
    capability net { connect(url) }
    fn gated(k: int) requires [net] -> int { return k }
    fn main requires [] { print gated(1) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /function 'gated' requires capability 'net', which function 'main' does not hold/.test(e)),
    errors.join(' | '));
});

test('capabilities: a function cannot require what the program does not declare', () => {
  const ast = parse(`
    fn f(k: int) requires [net] -> int { return k }
    fn main { print f(1) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /function 'f' requires capability 'net'.*no 'capability net' declaration/.test(e)),
    errors.join(' | '));
});

test('capabilities: a repeated name in one requires list is refused', () => {
  const ast = parse(`
    capability net { connect(url) }
    service db requires [net, net] { get(k: int) -> int { return k } }
    fn main { print db.get(1) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /service 'db': capability 'net' is listed twice/.test(e)), errors.join(' | '));
});

test('scope: authority is narrowed, and a call beyond the grant is refused at check time', () => {
  const ast = parse(`
    capability net { io }
    capability io { emit(x) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    scope sandbox { capability io print "inside" }
    fn main { print "outside" }
  `);
  // A scope now *narrows* authority instead of being refused: this one grants
  // `io`, so it cannot reach a service that requires `net`.
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, [], errors.join(' | '));

  const refused = checkProgram(parse(`
    capability net { io }
    capability io { emit(x) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    scope sandbox { capability io print db.get(2) }
  `));
  assert.ok(refused.errors.some((e) => /requires capability 'net', which scope 'sandbox' does not hold/.test(e)),
    refused.errors.join(' | '));
});

test('scope: the interpreter runs the body with narrowed authority', async () => {
  const { evaluateProgram } = await import('../src/program.mjs');
  const src = `
    capability net { connect(url) }
    capability disk { read(path) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    scope narrow {
      capability net
      print db.get(2)
    }
    fn main { print db.get(3) }`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.deepEqual(report.errors, [], report.errors.join(' | '));

  // The same program with the grant removed is refused by the checker, and an
  // unchecked AST gets the runtime refusal instead of silently holding more
  // authority than the source says: the scope's registry does not contain the
  // service at all.
  const narrower = parse(`
    capability net { connect(url) }
    capability disk { read(path) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    scope narrow {
      capability disk
      print db.get(2)
    }`);
  assert.ok(checkProgram(narrower).errors.some((e) => /which scope 'narrow' does not hold/.test(e)));
  const unchecked = await evaluateProgram(narrower, { resolution: 8 });
  assert.ok(unchecked.errors.some((e) => /Unbound identifier 'db'/.test(e)), unchecked.errors.join(' | '));

  // Narrowing is by capability, not by deleting every service: an ungated
  // service stays callable inside a scope that grants nothing, and a service
  // needing two capabilities is out of reach when the grant covers one of them.
  const partial = parse(`
    capability net { connect(url) }
    capability disk { read(path) }
    service util { double(k: int) -> int { return k * 2 } }
    service vault requires [net, disk] { open(k: int) -> int { return k + 1 } }
    scope narrow {
      capability net
      print util.double(5)
      print vault.open(1)
    }`);
  const partialCheck = checkProgram(partial);
  assert.ok(partialCheck.errors.some((e) => /service 'vault' method 'open' requires \[net, disk\]/.test(e)
    || /requires capability 'disk'/.test(e)), partialCheck.errors.join(' | '));
  const partialRun = await evaluateProgram(partial, { resolution: 8 });
  assert.ok(partialRun.errors.some((e) => /Unbound identifier 'vault'/.test(e)), partialRun.errors.join(' | '));
  assert.ok(!partialRun.errors.some((e) => /Unbound identifier 'util'/.test(e)), partialRun.errors.join(' | '));
});

test('§1.77 a program too deep for the checker is a diagnostic, not a traceback', () => {
  // A flat sum of 20 000 terms recursed one `checkExpr` per operator and the
  // engine's stack ran out inside the checker: the process died with
  // `RangeError: Maximum call stack size exceeded` and a Node traceback, exit 1,
  // no diagnostic. `check`/`run`/`esir`/`compile` now answer with ES0110, which
  // says what happened (a limit of the engine) and what to do about it.
  const dir = mkdtempSync(join(tmpdir(), 'es-depth-'));
  const write = (name, terms) => {
    const sum = `cfg.x${' + cfg.x'.repeat(terms - 1)}`;
    const file = join(dir, name);
    writeFileSync(file, `space s { x: real in [0.0, 1.0] }\n`
      + `eigenstate { space s minimize ${sum} as e strategy grid mode one }\n`);
    return file;
  };
  try {
    // The measured boundary on this engine: 975 terms check, 1000 do not.
    const shallow = write('shallow.es', 975);
    const shallowRun = spawnSync(process.execPath, [CLI, 'check', shallow], { encoding: 'utf8' });
    assert.equal(shallowRun.status, 0, shallowRun.stderr);

    const deep = write('deep.es', 2000);
    for (const cmd of ['check', 'esir', 'run', 'compile']) {
      const args = [CLI, cmd, deep, ...(cmd === 'compile' ? ['--support'] : []), '--json'];
      const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
      assert.equal(r.status, 1, `${cmd}: expected a refusal`);
      assert.doesNotMatch(r.stderr, /RangeError|at .*\.mjs:\d+/, `${cmd}: leaked a JS traceback`);
      const doc = JSON.parse(r.stdout.trim());
      assert.equal(doc.ok, false, cmd);
      assert.equal(doc.exit, 1, cmd);
      assert.equal(doc.diagnostics[0].code, 'ES0110', cmd);
      assert.equal(doc.diagnostics[0].category, 'resource', cmd);
      assert.match(doc.diagnostics[0].fix, /split the expression/);
    }

    // The parser's own limit still reports where it always did: ES0100, because
    // that limit is reached while parsing and the source really is beyond the
    // grammar reader's depth.
    const parens = join(dir, 'parens.es');
    writeFileSync(parens, `space s { x: real in [0.0, 1.0] }\n`
      + `eigenstate { space s minimize ${'('.repeat(5000)}cfg.x${')'.repeat(5000)} as e strategy grid mode one }\n`);
    const parsed = spawnSync(process.execPath, [CLI, 'check', parens], { encoding: 'utf8' });
    assert.equal(parsed.status, 1);
    assert.match(parsed.stderr, /ES0100/);
    assert.match(parsed.stderr, /Maximum call stack size exceeded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
