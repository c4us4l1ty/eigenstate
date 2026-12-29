// Unit conversion tests (`src/units.mjs` scale table, `Convert` insertion in
// `src/check.mjs`, and the two engines that execute it).
//
// The feature is deliberately narrow, so the tests are about the three claims
// that make it worth having:
//
//   1. the factor is right (and a unit with no known factor is refused, never
//      guessed);
//   2. the conversion is *in the tree* — one multiplication by a compile-time
//      constant, inserted by the checker — so the engines cannot disagree;
//   3. adding two values in different units is refused rather than silently
//      reinterpreting one of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import {
  unitScale, parseUnit, sameUnit, powUnitStr, mulUnitStr, divUnitStr,
  mulScale, divScale, powScale, sqrtScale,
} from '../src/units.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-units-test-'));
const toolchain = detectRustc();

const checked = (src) => {
  const ast = parse(src);
  const { errors } = checkProgram(ast);
  return { ast, errors };
};

const ok = (src) => {
  const { ast, errors } = checked(src);
  assert.deepEqual(errors, [], `expected a clean check: ${errors.join(' | ')}`);
  return ast;
};

/** Every `Convert` node in an AST, in source order. */
function converts(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => converts(n, out)); return out; }
  if (node.kind === 'Convert') out.push(node);
  for (const [k, v] of Object.entries(node)) {
    if (k === '_type' || k === '_sig') continue;
    converts(v, out);
  }
  return out;
}

/** Run a program and return exactly what it printed. */
const printed = async (src, opts = {}) => {
  const ast = ok(src);
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const report = await evaluateProgram(ast, { resolution: 8, ...opts });
    assert.deepEqual(report.errors, [], `expected a clean run: ${report.errors.join(' | ')}`);
  } finally { console.log = orig; }
  return lines;
};

const run = async (src, opts = {}) => {
  const ast = ok(src);
  const report = await evaluateProgram(ast, { resolution: 8, ...opts });
  assert.deepEqual(report.errors, [], `expected a clean run: ${report.errors.join(' | ')}`);
  return report;
};

// ---------------------------------------------------------------------------
// 1. The factor is right
// ---------------------------------------------------------------------------

test('units: the SI factor of a unit expression', () => {
  const cases = {
    m: 1, km: 1e3, s: 1, min: 60, g: 1e-3, kg: 1,
    'km/s': 1e3, 'km^3/s^2': 1e9, 'kg*m/s^2': 1, N: 1, J: 1,
    'm^2': 1, 'km^2': 1e6,
  };
  for (const [unit, scale] of Object.entries(cases)) {
    assert.equal(unitScale(unit), scale, `unitScale('${unit}')`);
  }
  // No known factor is *null*, not 1: a unit nobody defined must not silently
  // behave like a base unit.
  assert.equal(unitScale('Q'), null);
  assert.equal(unitScale('furlong'), null);
  assert.equal(unitScale('km/furlong'), null);
});

test('units: composing units composes dimensions and scales together', () => {
  // `*`, `/` and `^` are left-associative in the unit grammar, so a composed
  // string is rebuilt from factor/exponent pairs rather than concatenated.
  // `km/s` divided by `km` is `1/s` — the first version of this emitted
  // `km/s*km`, which reads as 1e6.
  assert.equal(divUnitStr('km/s', 'km'), '1/s');
  assert.equal(unitScale(divUnitStr('km/s', 'km')), 1);
  assert.equal(mulUnitStr('m', 'km/s'), 'm*km/s');
  assert.equal(powUnitStr('km/s^2', 3), 'km^3/s^6');
  assert.equal(powUnitStr('km/s', 0), null);

  const units = ['m', 'km', 's', 'min', 'km/s', 'kg*m/s^2'];
  const dimsOf = (...parts) => {
    const out = new Map();
    for (const [u, sign] of parts) {
      for (const [k, v] of parseUnit(u)) {
        const nv = (out.get(k) || 0) + v * sign;
        if (nv === 0) out.delete(k);
        else out.set(k, nv);
      }
    }
    return out;
  };
  for (const a of units) {
    for (const b of units) {
      const m = mulUnitStr(a, b);
      const d = divUnitStr(a, b);
      // The spelling, where one exists, must agree with the arithmetic.
      if (m) assert.ok(sameUnit(parseUnit(m), dimsOf([a, 1], [b, 1])), `mul ${a} * ${b} = ${m}`);
      if (d) assert.ok(sameUnit(parseUnit(d), dimsOf([a, 1], [b, -1])), `div ${a} / ${b} = ${d}`);
      // A null spelling loses only the spelling: the scale is composed
      // numerically, which is what conversions actually use.
      if (m) assert.equal(unitScale(m), mulScale(unitScale(a), unitScale(b)), `scale of ${a} * ${b}`);
      if (d) assert.equal(unitScale(d), divScale(unitScale(a), unitScale(b)), `scale of ${a} / ${b}`);
    }
    for (const n of [0, 1, 2, 3]) {
      const p = powUnitStr(a, n);
      const dims = new Map();
      for (const [k, v] of parseUnit(a)) if (v * n !== 0) dims.set(k, v * n);
      if (p) assert.ok(sameUnit(parseUnit(p), dims), `pow ${a}^${n} = ${p}`);
      if (p) assert.equal(unitScale(p), powScale(unitScale(a), n), `scale of ${a}^${n}`);
    }
    // Parenthesized, so the exponent applies to the whole unit: `km/s^2` is
    // `km/(s^2)`, and sqrt of *that* is not `km/s`.
    assert.equal(sqrtScale(unitScale(`(${a})^2`)), unitScale(a));
  }
});

test('units: the group branch of the unit grammar keeps its exponent sign', () => {
  // Pre-existing bug this test pins down: `(km/s)^2` used to parse as
  // `L*T*^*2` (a dimension named `^`), and `m*(km/s)` flipped the time sign.
  assert.deepEqual([...parseUnit('(km/s)^2')], [['L', 2], ['T', -2]]);
  assert.deepEqual([...parseUnit('m*(km/s)')], [['L', 2], ['T', -1]]);
  assert.deepEqual([...parseUnit('m/(s*s)')], [['L', 1], ['T', -2]]);
  assert.deepEqual([...parseUnit('1/s')], [['T', -1]]);
  // Junk that used to become a dimension of its own now says what is wrong.
  assert.throws(() => parseUnit('m2'), /'2' is a number, not a unit name/);
  assert.throws(() => parseUnit('km^'), /expected a whole number after '\^'/);
  assert.throws(() => parseUnit('(km/s'), /unbalanced/);
});

test('units: arithmetic after a unit literal is not swallowed by the unit', () => {
  // The suffix reader looks one token past `/` or `*` for another unit name.
  // When it finds a number instead it must rewind to *before* the operator:
  // the first version recorded the position in a field that did not exist, so
  // `5 km / 2` parsed as `5 km` followed by a statement `2` — a division lost
  // with no diagnostic at all.
  const body = (src) => parse(src).decls[0].body;
  assert.equal(body('fn main { let x = 5 km / 2 print x }')[0].expr.op, '/');
  assert.equal(body('fn main { let y = 10 km * 2 print y }')[0].expr.op, '*');
  assert.equal(body('fn main { let z = 5 km/s print z }')[0].expr.unit, 'km/s');
  // Division by a *unit name* is a unit expression, not an operation on the
  // number — the documented resolution of the one ambiguity here: after a
  // unit-suffixed literal, a known unit name is part of the unit, so a variable
  // that happens to be named `s` would be read as seconds (SYNTAX-v0.2 §3).
  assert.equal(body('fn main { let z = 5.0 km / s print z }')[0].expr.unit, 'km/s');
});

test('units: a literal may name its own unit, and only a known one', () => {
  const { ast } = checked('fn main { let a = 5 min print a }');
  const num = ast.decls[0].body[0].expr;
  assert.equal(num.unit, 'min');
  // A bare identifier after a number is *not* a unit unless it names one, so
  // `let s = 0` followed by an assignment to `s` still parses as two statements
  // (which it did not, the first time).
  const two = parse('fn main { let s = 0\n s = s + 1 }');
  assert.equal(two.decls[0].body.length, 2);
});

// ---------------------------------------------------------------------------
// 2. The conversion is in the tree
// ---------------------------------------------------------------------------

test('units: conversions are inserted where a unit is declared', () => {
  const ast = ok(`
    record Leg { length: real<km>, duration: real<s> }
    fn travel(distance: real<km>, speed: real<km/s>) -> real<s> { return distance / speed }
    fn main {
      let a: real<km> = 120
      let b: real<m> = a
      let t: real<s> = 2 min
      let leg = Leg { length: 500 m, duration: 1 min }
      print travel(10 km, 20 km/s)
      print b
      print t
    }`);
  const found = converts(ast).map((c) => [c.from, c.to, c.factor]);
  assert.deepEqual(found, [
    ['km', 'm', 1000],
    ['min', 's', 60],
    ['m', 'km', 0.001],
    ['min', 's', 60],
  ]);
});

test('units: the converted value is exactly one multiplication by the factor', async () => {
  // Not "approximately the right number": the claim is that the checker puts
  // `x * factor` in the tree, so the value is the product, bit for bit.
  const lines = await printed(`
    fn main {
      let a: real<km> = 123.456
      let b: real<m> = a
      let c: real<km> = b
      let t: real<s> = 1.5 min
      print b
      print c
      print t
    }`);
  assert.deepEqual(lines, ['123456', '123.456', '90']);
});

test('units: conversions at a call site and at a return agree in both engines', async () => {
  // Four conversions in one program: arguments in and out (km -> m, min -> s)
  // and a return in a different unit (m/s -> km/s).
  const src = `
    fn pace(d: real<m>, t: real<s>) -> real<km/s> { return d / t }
    fn main {
      let a: real<km> = 12.5
      let b: real<m> = a
      let t: real<s> = 0.75 min
      print b
      print t
      print pace(1 km, 2 min)
      print pace(3250 m, 4.5 s)
    }`;
  const interpreter = await printed(src);
  assert.equal(interpreter.length, 4);
  assert.deepEqual(interpreter.slice(0, 2), ['12500', '45']);
  if (!toolchain) return;
  const rust = compileRust(ok(src), { source: 'units_parity', resolution: 8 });
  const bin = compileNative(rust, { out: join(workDir, 'units_parity') }).binary;
  const native = execFileSync(bin, { encoding: 'utf8' }).trimEnd().split('\n');
  assert.deepEqual(native, interpreter);
});

test('units: the IR carries the conversion as data, not as a decision', () => {
  const ast = ok('fn main { let b: real<m> = 2.5 km print b }');
  const ir = buildEsir(ast, { checked: true });
  const json = JSON.stringify(ir);
  assert.match(json, /"k":"convert"/);
  const found = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.k === 'convert') found.push(n);
    Object.values(n).forEach(walk);
  })(ir);
  assert.equal(found.length, 1);
  assert.equal(found[0].factor, 1000);
  assert.equal(found[0].from, 'km');
  assert.equal(found[0].to, 'm');
});

// ---------------------------------------------------------------------------
// 3. What the checker refuses
// ---------------------------------------------------------------------------

test('units: adding values in different units is refused with the fix in the message', () => {
  const { errors } = checked(`
    fn main {
      let a: real<km> = 1
      let b: real<m> = 500
      print a + b
    }`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /cannot combine real<km> and real<m>/);
  assert.match(errors[0], /let b_in_km: real<km> = b/);
});

test('units: the refusal quotes the operand, not a variable name it invented', () => {
  // The repair has to be pastable. When the right operand is a literal, naming
  // it `b_in_km` would refer to nothing.
  const { errors } = checked(`
    fn main {
      let a: real<km> = 1
      print a + 500 m
    }`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /let rhs_in_km: real<km> = 500 m/);
});

test('units: a comparison converts instead of refusing (it produces a bool)', () => {
  ok(`
    fn main {
      let a: real<km> = 1
      let b: real<m> = 500
      print a > b
      print b > a
    }`);
});

test('units: a unit with no known factor is refused, not assumed to be 1', () => {
  // `L` is the *dimension* of length, not a unit with a factor, so it has the
  // right dimension and no relation to metres. The checker says so instead of
  // treating the two as interchangeable.
  const { errors } = checked(`
    fn main {
      let a: real<L> = 1
      let b: real<m> = a
      print b
    }`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /cannot convert real<L> to real<m> — no known conversion factor for 'L'/);
});

test('units: converting an integer would truncate, so it is refused', () => {
  const { errors } = checked(`
    fn main {
      let a: int<m> = 1500
      let b: int<km> = a
      print b
    }`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /would scale an integer/);
});

test('units: same scale under two spellings needs no conversion', () => {
  // N*m and J are the same numbers, so the checker inserts nothing and the
  // program costs exactly what it looks like it costs.
  const ast = ok('fn main { let a: real<N*m> = 2.0 let b: real<J> = a print b }');
  assert.equal(converts(ast).length, 0);
});

test('units: a derived unit with no spelling still converts by its scale', () => {
  // `km / (kg*m/s^2)` is `T^2/M` with scale 1000, but the flat unit grammar has
  // no way to write `1/(kg*m/s^2)`. The spelling is dropped; the scale is not,
  // so the conversion below still has an exact factor to insert.
  const ast = ok(`
    fn main {
      let a: real<km> = 1
      let b: real<kg*m/s^2> = 1
      let c = a / b
      let d: real<min^2/g> = c
      print d
    }`);
  const found = converts(ast);
  assert.equal(found.length, 1);
  // (1 km / 1 N) = 1000 s^2/kg; 1 min^2/g = 3600/0.001 = 3.6e6 s^2/kg.
  assert.ok(Math.abs(found[0].factor - 1000 / 3.6e6) < 1e-18, `factor ${found[0].factor}`);
});

test('units: dimension mismatches are still dimension mismatches', () => {
  const { errors } = checked(`
    fn main {
      let a: real<km> = 1
      let b: real<s> = a
      print b
    }`);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /dimension mismatch/);
});

// ---------------------------------------------------------------------------
// 4. Units where they matter most: the design space
// ---------------------------------------------------------------------------

const probe = `
space probe {
    x: real<km> in [0.5, 2.0]
    t: real<s> in [10.0, 60.0]
}
constraint fast_enough { cfg.x / cfg.t >= 1.0 km/min }
eigenstate {
    space probe
    subject to [fast_enough]
    minimize cfg.t as elapsed
    strategy certify 0.001
    mode one
}`;

test('units: a design-space dimension can carry a unit', async () => {
  const report = await run(probe);
  const es = report.eigenstates[0];
  // 1 km/min = 1/60 km/s, so at t = 10 s the smallest x that qualifies is
  // 0.1667 km — below the floor of 0.5, so the optimum is the time floor.
  assert.equal(es.certified.status, 'certified_optimal');
  assert.equal(es.eigenstates[0].config.t, 10);
  assert.equal(es.eigenstates[0].config.x, 0.5);
  // The evidence names the check as the author wrote it, not as the conversion
  // node the checker inserted.
  assert.equal(es.eigenstates[0].evidence.constraint_results[0].checks[0].check,
    'cfg.x / cfg.t >= 1 km/min');
});

test('units: a certified search encloses a converted constraint', async () => {
  // The constraint compares a km/s expression with a km/min literal; the
  // certified search scales the enclosure by the conversion factor rather than
  // refusing the program, and still proves the bound.
  const report = await run(probe);
  const c = report.eigenstates[0].certified;
  assert.equal(c.status, 'certified_optimal');
  assert.ok(c.gap <= 0.001, `gap ${c.gap}`);
  assert.ok(Number.isFinite(c.boxes));
});

test('units: a unit-typed space compiles and runs natively with the same result', async () => {
  if (!toolchain) return;
  const src = probe.replace('strategy certify 0.001\n    mode one', 'mode one\n    limit 2');
  const ast = ok(src);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.deepEqual(report.errors, []);
  const rust = compileRust(ok(src), { source: 'units_search', resolution: 8 });
  const bin = compileNative(rust, { out: join(workDir, 'units_search') }).binary;
  const out = execFileSync(bin, { encoding: 'utf8' }).trim().split('\n').filter((l) => l.startsWith('{'));
  const record = JSON.parse(out[0]);
  assert.equal(record.eigenstates[0].objective, report.eigenstates[0].eigenstates[0].objective);
  assert.equal(record.eigenstates[0].constraint_results[0].checks[0].check,
    'cfg.x / cfg.t >= 1 km/min');
});

test.after(() => rmSync(workDir, { recursive: true, force: true }));
