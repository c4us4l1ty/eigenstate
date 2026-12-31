// Named quantities (invariant I1, first kind): a `quantity` names one dimension
// by naming a unit of it, and its facts are checked constants.
//
// The suite exists because the declaration used to be *registered and ignored*:
// it parsed, it was listed as inert, and every claim about it was prose. The
// tests below are the exit evidence — each rule either accepts a program the
// engines then agree on, or refuses it with a code and a fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, ParseError } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-quantities-'));
const toolchain = detectRustc();

function check(src) {
  const ast = parse(src);
  const report = checkProgram(ast);
  return { ast, report, codes: report.diagnostics.map((d) => d.code) };
}

function accepted(src) {
  const { ast, report } = check(src);
  assert.deepEqual(report.diagnostics, [], `expected acceptance, got ${JSON.stringify(report.diagnostics)}`);
  return ast;
}

function refused(src, code, pattern) {
  const { report } = check(src);
  assert.ok(report.diagnostics.length > 0, 'expected a refusal');
  const hit = report.diagnostics.find((d) => d.code === code && (!pattern || pattern.test(d.message)));
  assert.ok(hit, `expected ${code}${pattern ? ` matching ${pattern}` : ''}, got ${JSON.stringify(report.diagnostics)}`);
  return report.diagnostics;
}

const VELOCITY = `quantity velocity {
    dimension speed: km/s
    escape = 11.2 km/s
}
`;

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

test('quantity: a dimension is a unit spelling, and facts carry their own unit', () => {
  const q = parse(VELOCITY).decls[0];
  assert.equal(q.kind, 'Quantity');
  assert.deepEqual(q.dims.map((d) => [d.name, d.unit]), [['speed', 'km/s']]);
  assert.equal(q.facts[0].name, 'escape');
  assert.equal(q.facts[0].expr.unit, 'km/s', 'the unit rides on the literal');
  assert.equal(q.facts[0].expr.value, 11.2);
});

test('quantity: a compound dimension is expressible (this used to be a grammar hole)', () => {
  const q = parse('quantity accel { dimension a: km^3/s^2 }').decls[0];
  assert.equal(q.dims[0].unit, 'km^3/s^2');
  accepted('quantity accel { dimension a: km^3/s^2 }\nfn f(mu: real<accel>) -> real<accel> { return mu }\nfn main { print f(398600 km^3/s^2) }');
});

test('quantity: the payload must be a unit spelling, not free text', () => {
  assert.throws(() => parse('quantity v { dimension d: }'), ParseError);
  assert.throws(() => parse('quantity v { dimension d: km / }'), ParseError);
});

// ---------------------------------------------------------------------------
// The type alias
// ---------------------------------------------------------------------------

test('quantity: `real<q>` is a type, and means the unit the quantity names', () => {
  accepted(`${VELOCITY}fn f(v: real<velocity>) -> real<velocity> { return v }
fn main { print f(1 km/s) }`);
  // The same dimension in another unit converts, like any declared position.
  accepted(`${VELOCITY}fn f(v: real<velocity>) -> real<velocity> { return v }
fn main { print f(1000 m/s) }`);
});

test('quantity: a value of another dimension is refused, with the dimension named', () => {
  refused(`${VELOCITY}fn f(v: real<velocity>) -> real<velocity> { return v }
fn main { print f(2 s) }`, 'ES0302', /dimension mismatch/);
});

test('quantity: the alias is usable in records, arrays and annotations', () => {
  accepted(`${VELOCITY}record Burn { dv: real<velocity> }
fn main {
    let b: Burn = Burn { dv: 0.5 km/s }
    let ds: [real<velocity>; 2] = [1 km/s, 2 km/s]
    print b.dv
    print ds[1]
}`);
});

test('quantity: a quantity is a type, not a value', () => {
  refused(`${VELOCITY}fn main { print velocity }`, 'ES0201', /unbound identifier 'velocity'/);
  refused(`${VELOCITY}fn f(v: velocity) -> real { return 1.0 }
fn main { print 1 }`, 'ES0301', /is a quantity; write 'real&lt;velocity&gt;'|is a quantity; write 'real<velocity>'/);
});

// ---------------------------------------------------------------------------
// Facts are checked constants
// ---------------------------------------------------------------------------

test('quantity: a fact is a constant with its dimension, usable anywhere a value is', () => {
  const ast = accepted(`${VELOCITY}fn main {
    let a: real<velocity> = escape
    let b: real<m/s> = escape
    print a
    print b
    print escape * 2.0
}`);
  const same = ast.decls[1].body[0].expr;   // let a: real<velocity> = escape
  assert.equal(same.kind, 'Number', 'the constant is substituted as a literal, so both engines fold it identically');
  assert.equal(same.value, 11.2);
  assert.equal(same.unit, 'km/s');
  const converted = ast.decls[1].body[1].expr; // let b: real<m/s> = escape
  assert.equal(converted.kind, 'Convert', 'into another unit the fact converts like any literal');
});

test('quantity: a fact of the wrong dimension is refused where it is written', () => {
  refused('quantity v { dimension s: km/s\n heavy = 11.2 kg }\nfn main { print 1 }', 'ES0302', /dimension mismatch/);
});

test('quantity: a fact needs a unit and a literal value', () => {
  refused('quantity v { dimension s: km/s\n esc = 11.2 }\nfn main { print 1 }', 'ES0307', /needs a unit/);
  refused('quantity v { dimension s: km/s\n esc = 2.0 * 3.0 km/s }\nfn main { print 1 }', 'ES0307', /literal with its unit/);
});

test('quantity: constants never silently shadow, and cannot be shadowed ambiguously', () => {
  refused('quantity v { dimension s: km/s\n abs = 2.0 km/s }\nfn main { print 1 }', 'ES0307', /already a builtin/);
  refused('quantity a { dimension s: km/s\n x = 1 km/s }\nquantity b { dimension s: km/s\n x = 2 km/s }\nfn main { print 1 }',
    'ES0205', /duplicate constant 'x'/);
  // A local of the same name is not ambiguous: the local wins, as it always did.
  accepted(`${VELOCITY}fn main { let escape: real = 2.0\n print escape }`);
});

// ---------------------------------------------------------------------------
// Declaration-shaped refusals
// ---------------------------------------------------------------------------

test('quantity: exactly one dimension, from the unit table, with a dimension', () => {
  refused('quantity v { }\nfn main { print 1 }', 'ES0307', /exactly one 'dimension'/);
  refused('quantity v { dimension a: km\n dimension b: s }\nfn main { print 1 }', 'ES0307', /exactly one 'dimension'/);
  refused('quantity v { dimension d: furlong }\nfn main { print 1 }', 'ES0304', /unknown unit/);
  refused('quantity v { dimension d: m/m }\nfn main { print 1 }', 'ES0307', /dimensionless/);
});

test('units: a unit this language does not know is named, in a literal too', () => {
  // `degC` is not in the unit table. At statement level the checker names it
  // (`ES0304`); inside an array or record literal the number parser correctly
  // refuses to swallow it, and the reader used to get "expected PUNCT ',' but
  // got IDENT 'degC'" — a sentence about punctuation for a mistake about units.
  for (const src of [
    'fn main { let xs: [real; 2] = [1.0 degC, 2.0 degC] }',
    'record C { T: real }\nfn main { let c: C = C { T: 2 degC } }',
  ]) {
    assert.throws(() => parse(src), (e) => {
      assert.ok(e instanceof ParseError, src);
      assert.match(e.message, /'degC' is a unit this language does not know/, src);
      assert.match(e.message, /known units: .*km/, 'the message lists what it does know');
      return true;
    });
  }
  // The same shape for a missing comma, which is the other cause it names…
  assert.throws(() => parse('fn main { let xs: [int; 2] = [1 2] }'), ParseError);
  // …and a statement boundary is not mistaken for one: two statements on one
  // line after a value still parse, because a literal list is the only place
  // where an identifier cannot follow a value.
  const two = parse('fn main { let a: int = 1 b = 2 print a + b }').decls[0].body;
  assert.deepEqual(two.map((st) => st.kind), ['Let', 'Assign', 'PrintStmt']);
});

test('quantity: a name that a unit or a type already owns is refused', () => {
  refused('quantity km { dimension d: m }\nfn main { print 1 }', 'ES0307', /already a unit/);
  refused('record P { x: int }\nquantity P { dimension d: m }\nfn main { print 1 }', 'ES0307', /record of the same name/);
  refused('quantity velocity { dimension s: km/s }\nquantity velocity { dimension s: m/s }\nfn main { print 1 }',
    'ES0205', /duplicate quantity/);
});

// ---------------------------------------------------------------------------
// Status, IR and parity
// ---------------------------------------------------------------------------

test('quantity: the declaration is statically checked, not registered', () => {
  const { ast } = check(VELOCITY + 'fn main { print escape }');
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.status['quantity:velocity'], 'statically_checked');
  assert.ok(!ir.module.inert.some((i) => i.kind === 'quantity'),
    'a checked declaration must not also be reported as inert');
  const q = ir.module.quantities[0];
  assert.deepEqual(
    { name: q.name, dimension: q.dimension, unit: q.unit, type: q.type },
    { name: 'velocity', dimension: 'speed', unit: 'km/s', type: { base: 'real', dimension: 'L*T^-1' } },
  );
  assert.deepEqual(q.facts.map((f) => [f.name, f.value, f.unit]), [['escape', 11.2, 'km/s']]);
  const ob = ir.obligations.find((o) => o.kind === 'quantity' && o.subject === 'velocity');
  assert.equal(ob.status, 'statically_checked');
});

test('quantity: the built binary and the interpreter agree on constants and conversions', () => {
  if (!toolchain) return;
  const file = join(ROOT, 'examples', 'named_quantities.es');
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0, interp.stderr);
  const rust = compileRust(parse(readFileSync(file, 'utf8')), { source: 'named_quantities' });
  const { binary } = compileNative(rust, { out: join(work, 'named_quantities') });
  assert.equal(execFileSync(binary, { encoding: 'utf8' }), interp.stdout);
});

test('quantity: cleanup', () => {
  rmSync(work, { recursive: true, force: true });
});
