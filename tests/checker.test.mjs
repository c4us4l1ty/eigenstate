// Eigenstate checker tests (src/check.mjs): types, dimensions, names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';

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
