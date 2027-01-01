// Fixed-size arrays: the surface, the refusals, and parity between the engines.
//
// The point of this suite is not "arrays work". It is that every boundary the
// feature has is a *named* boundary — a length that is not a literal, an
// element type the native backend would clone, an index the checker can prove
// wrong, a write to something that is not an array — and that the interpreter
// and the compiled binary agree on values, on copies, and on the wording of the
// one error that survives to run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, ParseError } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { makeLowering, typeToEsir } from '../src/esir-expr.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-arrays-'));
const toolchain = detectRustc();
const cc = detectCc();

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

// Statements print through console.log; capture rather than spawn for speed.
async function capture(src) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const report = await evaluateProgram(parse(src), { quiet: true });
    assert.deepEqual(report.errors, []);
    return { lines, report };
  } finally {
    console.log = original;
  }
}

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

test('arrays: the type annotation and the literal parse into the shapes the checker expects', () => {
  const ast = parse('fn main { let xs: [real<km>; 3] = [1 km, 2 km, 3 km] }');
  const let_ = ast.decls.find((d) => d.kind === 'Fn').body[0];
  assert.equal(let_.kind, 'Let');
  const ann = let_.annotation.array;
  assert.deepEqual(ann.elem, { base: 'real', unit: 'km' });
  assert.equal(ann.size, '3');
  assert.equal(typeof ann.line, 'number', 'the length keeps its line for diagnostics');
  assert.equal(let_.expr.kind, 'ArrayLit');
  assert.equal(let_.expr.elements.length, 3);
});

test('arrays: an element write is a statement, and `a[i] == x` is not one', () => {
  const write = parse('fn main { let xs: [int; 2] = [1, 2] xs[0] = 7 }').decls[0].body[1];
  assert.equal(write.kind, 'PathAssign');
  assert.equal(write.name, 'xs');

  const compare = parse('fn main { let xs: [int; 2] = [1, 2] if xs[0] == 7 { print 1 } }').decls[0].body[1];
  assert.equal(compare.kind, 'If', 'a comparison must not be mistaken for an assignment');
  assert.equal(compare.test.kind, 'Binary');
});

test('arrays: a length must be a literal the type can carry', () => {
  assert.throws(() => parse('fn main { let xs: [int; n] = [1] }'), ParseError);
  assert.throws(() => parse('fn main { let xs: [int; -1] = [1] }'), ParseError);
  refused('fn main { let xs: [int; 0] = [] }', 'ES0306', /length must be a positive integer literal/);
  refused('fn main { let xs: [int; 1000001] = [1] }', 'ES0306', /implausibly large/);
});

// ---------------------------------------------------------------------------
// Types and refusals
// ---------------------------------------------------------------------------

test('arrays: accepted forms — int, real, dimensioned real, bool, enum', () => {
  accepted('fn main { let xs: [int; 2] = [1, 2] print xs[0] }');
  accepted('fn main { let xs: [real; 2] = [1.0, 2.0] print xs[1] }');
  accepted('fn main { let xs: [real<km>; 2] = [1 km, 2 km] print xs[0] }');
  accepted('fn main { let bs: [bool; 2] = [true, false] print bs[1] }');
  accepted('space t { k: enum { fast, slow } } fn main { let ms: [k; 2] = [fast, slow] print ms[0] }');
});

test('arrays: a mixed int/real literal widens element-wise, like a scalar', () => {
  const ast = accepted('fn main { let xs: [real; 3] = [1, 2.5, 3] print xs[0] }');
  const lit = ast.decls[0].body[0].expr;
  assert.deepEqual(lit.elements.map((e) => e._type.base), ['real', 'real', 'real']);
});

test('arrays: an annotation supplies the element unit, so mixed spellings convert', () => {
  const ast = accepted('fn main { let ds: [real<km>; 3] = [1 km, 1500 m, 2 km] print ds[1] }');
  const elems = ast.decls[0].body[0].expr.elements;
  assert.deepEqual(elems.map((e) => e._type.unit), ['km', 'km', 'km']);
  assert.equal(elems[1].kind, 'Convert',
    'the element written in m gets a conversion node; the ones already in km do not');
});

test('arrays: without a declared unit, mixed units are refused rather than guessed', () => {
  refused('fn main { let ds = [1 km, 1500 m] print ds[0] }', 'ES0306', /mixes units/);
});

test('arrays: length is part of the type', () => {
  refused('fn main { let xs: [int; 3] = [1, 2] }', 'ES0306', /expected \[int; 3\], got \[int; 2\]/);
  refused('fn main { let xs: [int; 2] = [1] }', 'ES0306');
});

test('arrays: a constant out-of-range index is a compile-time error, for reads and writes', () => {
  refused('fn main { let xs: [int; 2] = [1, 2] print xs[5] }', 'ES0306', /index 5 is out of bounds/);
  refused('fn main { let xs: [int; 2] = [1, 2] xs[2] = 5 }', 'ES0306', /index 2 is out of bounds/);
  refused('fn main { let xs: [int; 2] = [1, 2] print xs[-1] }', 'ES0306', /must be an integer|out of bounds/);
});

test('arrays: an index must be an int, and says so once', () => {
  const diags = refused('fn main { let xs: [int; 2] = [1, 2] print xs[1.5] }', 'ES0306', /must be an integer, got 1\.5/);
  assert.equal(diags.length, 1, `one mistake, one diagnostic; got ${JSON.stringify(diags)}`);
  refused('fn main { let xs: [int; 2] = [1, 2] let i: real = 1.0 print xs[i] }', 'ES0306', /must be an integer/);
});

test('arrays: record, string and nested array elements are element types now', () => {
  // Slice 1 refused these with a reason — "records and strings have clone
  // semantics the native backend does not implement element-wise yet" — and the
  // reason was true: `let b: Point = a` did not compile natively, because a read
  // of a non-`Copy` place moves it in Rust while an Eigenstate value stays
  // usable. Slice 2 fixed the emitter, so the refusal is gone rather than
  // reworded (docs/ESIR-v0.2.md §1.16). What the checker still refuses is an
  // element type neither engine has storage for.
  accepted('record P { x: int } fn main { let xs: [P; 1] = [P { x: 1 }] print xs[0].x }');
  accepted('fn main { let ss: [string; 1] = ["a"] print ss[0] }');
  accepted('fn main { let xs: [[int; 2]; 2] = [[1, 2], [3, 4]] print xs[1][0] }');
  // The length rule is unchanged, and it is what still bounds the type.
  refused('fn main { let e: [[int; 2]; 0] = [] }', 'ES0306');
});

test('arrays: the operations the language does not have are refused, with the alternative', () => {
  // `print xs` and `for x in xs` left this list on 2026-12-31 (docs/ESIR-v0.2.md
  // §1.26): both lower in all three engines now, and tests/array_surface.test.mjs
  // holds them to one text contract. What is still absent stays refused *by
  // name*, and the message names the construct that does exist instead.
  // A record and an array of aggregates left this list on the same day the two
  // above did, one slice later: §1.27 gave the record a text form and
  // tests/aggregate_text.test.mjs holds the three engines to it. An empty array
  // literal is still not a value, and `len` is still only for arrays and strings.
  refused('fn main { let xs: [int; 2] = [1, 2] } fn f { let e: [int; 0] = [] }', 'ES0306');
  refused('fn main { let xs: [int; 2] = [1, 2] print len(xs[0]) }', 'ES0900', /expected an array or a string/);
  refused('fn main { for c in "abc" { print c } }', 'ES0900', /only integer ranges and fixed arrays/);
  // Ragged arrays are still not a type: the length is a literal in `[T; N]`.
  refused('fn main { let xs: [int; 2] = [1, 2, 3] }', 'ES0306');
});

test('arrays: indexing and writing require an array', () => {
  refused('fn main { let x: int = 1 print x[0] }', 'ES0306', /indexing requires an array/);
  refused('fn main { let x: int = 1 x[0] = 2 }', 'ES0306', /is not an array/);
});

// ---------------------------------------------------------------------------
// IR
// ---------------------------------------------------------------------------

test('arrays: ESIR carries the length in the type and the new node kinds', () => {
  assert.deepEqual(typeToEsir({ base: 'array', elem: { base: 'int', dim: new Map() }, size: 3 }),
    { base: 'array', elem: { base: 'int', dimension: '1' }, size: 3 });

  const src = 'fn main { let xs: [real; 2] = [1.0, 2.0] xs[1] = 3.0 print xs[0] }';
  const ast = accepted(src);
  const ir = buildEsir(ast, { checked: true });
  const body = ir.module.transforms[0].body;
  assert.deepEqual(body.map((s) => s.k), ['let', 'indexassign', 'print']);
  assert.equal(body[0].e.k, 'arraylit');
  assert.equal(body[0].e.elems.length, 2);
  assert.deepEqual(body[0].t, { base: 'array', elem: { base: 'real', dimension: '1' }, size: 2 });
  assert.equal(body[1].idx.k, 'num');
  assert.deepEqual(ir.support.native.refused, [], 'arrays and indexing lower');
});

test('arrays: an array of records carries its element type through the IR', () => {
  const src = 'record P { x: int, y: real } fn main { let xs: [P; 2] = [P { x: 1, y: 2.0 }, P { x: 3, y: 4.0 }] print xs[0].x }';
  const ir = buildEsir(accepted(src), { checked: true });
  const body = ir.module.transforms[0].body;
  assert.deepEqual(body[0].t, { base: 'array', elem: { base: 'record', name: 'P' }, size: 2 });
  assert.deepEqual(ir.support.native.refused, [], 'an array of records lowers; only its clone did not exist');
});

test('arrays: the lowering is total — arrayliterals and index assigns do not throw', () => {
  const lower = makeLowering();
  const ast = accepted('fn main { let xs: [int; 2] = [1, 2] xs[0] = xs[1] print xs[0] }');
  const out = lower.stmt(ast.decls[0].body[0]);
  assert.equal(out.k, 'let');
  const assign = lower.stmt(ast.decls[0].body[1]);
  assert.equal(assign.k, 'indexassign');
});

// ---------------------------------------------------------------------------
// Interpreter semantics
// ---------------------------------------------------------------------------

test('arrays: reads, writes and passing to a function', async () => {
  const { lines } = await capture(`
fn total(xs: [real; 3]) -> real {
    return xs[0] + xs[1] + xs[2]
}
fn main {
    let xs: [real; 3] = [1.5, 2.5, 3.0]
    xs[1] = 10.0
    print total(xs)
    print xs[1]
}
`);
  assert.deepEqual(lines, ['14.5', '10'], '1.5 + 10 + 3 after the element write');
});

test('arrays: an array is a value — a callee cannot change the caller', async () => {
  const { lines } = await capture(`
fn bump(xs: [int; 2]) -> [int; 2] {
    xs[0] = 99
    return xs
}
fn main {
    let xs: [int; 2] = [1, 2]
    let ys: [int; 2] = bump(xs)
    print xs[0]
    print ys[0]
}
`);
  assert.deepEqual(lines, ['1', '99'], 'argument passing copies, exactly as Rust does');
});

test('arrays: binding an array copies it', async () => {
  const { lines } = await capture(`
fn main {
    let a: [int; 2] = [1, 2]
    let b: [int; 2] = a
    b[0] = 7
    print a[0]
    print b[0]
}
`);
  assert.deepEqual(lines, ['1', '7']);
});

test('arrays: a computed out-of-range index is a run-time error with one wording', async () => {
  await assert.rejects(
    (async () => {
      const report = await evaluateProgram(parse(`
fn main {
    let xs: [int; 2] = [1, 2]
    let i: int = 5
    print xs[i]
}
`), { quiet: true });
      assert.deepEqual(report.errors, []);
    })(),
    (e) => /index 5 is out of bounds for an array of length 2/.test(e.message || String(e)),
  );
});

// ---------------------------------------------------------------------------
// Aggregate elements (slice 2): value semantics at every boundary
// ---------------------------------------------------------------------------

test('arrays: an aggregate element is copied on bind, call and return', async () => {
  const { lines } = await capture(`
record P { x: int, y: real }

fn touch(xs: [P; 2]) -> P {
    xs[0] = P { x: 99, y: 9.0 }
    return xs[0]
}

fn main {
    let a: [P; 2] = [P { x: 1, y: 1.0 }, P { x: 2, y: 2.0 }]
    let b: [P; 2] = a
    b[0] = P { x: 7, y: 7.0 }
    let got: P = touch(a)
    print a[0].x
    print b[0].x
    print got.x
    print a[0].x
}
`);
  // The bind copies (a is untouched by b), the call copies (a is untouched by
  // the element write inside `touch`), and the returned record is the callee's
  // copy — the same three points a scalar array agrees on.
  assert.deepEqual(lines, ['1', '7', '99', '1']);
});

test('arrays: a string element is a value too', async () => {
  const { lines } = await capture(`
fn main {
    let s: [string; 2] = ["alpha", "beta"]
    let t: [string; 2] = s
    t[0] = "omega"
    s[1] = s[0]
    print s[0]
    print s[1]
    print t[0]
}
`);
  assert.deepEqual(lines, ['alpha', 'alpha', 'omega']);
});

test('arrays: a nested array is copied as a whole', async () => {
  const { lines } = await capture(`
fn main {
    let g: [[int; 2]; 2] = [[1, 2], [3, 4]]
    let h: [[int; 2]; 2] = g
    h[0] = [9, 8]
    print g[0][0]
    print h[0][0]
    print g[1][1]
}
`);
  assert.deepEqual(lines, ['1', '9', '4']);
});

// ---------------------------------------------------------------------------
// Native parity
// ---------------------------------------------------------------------------

test('arrays: the compiled binary matches the interpreter on the example', () => {
  if (!toolchain) return;
  const file = join(ROOT, 'examples', 'burn_schedule.es');
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0, interp.stderr);
  const rust = compileRust(parse(readFileSync(file, 'utf8')), { source: 'burn_schedule' });
  const { binary } = compileNative(rust, { out: join(work, 'burn_schedule') });
  const native = execFileSync(binary, { encoding: 'utf8' });
  assert.equal(native, interp.stdout, 'same values, same order, same digits');
});

test('arrays: an out-of-range read panics with the interpreter\'s wording', () => {
  if (!toolchain) return;
  const src = `
fn main {
    let xs: [int; 2] = [1, 2]
    let i: int = 5
    print xs[i]
}
`;
  const rust = compileRust(parse(src), { source: 'oob' });
  const { binary } = compileNative(rust, { out: join(work, 'oob') });
  const run = spawnSync(binary, { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /index 5 is out of bounds for an array of length 2/);
});

test('arrays: assigning to a parameter compiles (it used to be interpreter-only)', () => {
  if (!toolchain) return;
  const rust = compileRust(parse('fn bump(x: int) -> int { x = x + 1 return x } fn main { print bump(1) }'),
    { source: 'param_mut' });
  const { binary } = compileNative(rust, { out: join(work, 'param_mut') });
  assert.equal(execFileSync(binary, { encoding: 'utf8' }).trim(), '2');
});

test('arrays: both backends reproduce the aggregate corpus', () => {
  // The corpus a backend has to agree on, one program per aggregate element kind
  // and one per copy boundary. `run` is the reference; each backend is compiled
  // and compared byte for byte, which is the obligation
  // tests/backend_conformance.test.mjs states for every backend in one place.
  const corpus = {
    'record elements': `record Cell { v: real, hits: int }
fn total(cs: [Cell; 3]) -> real {
    let s: real = 0.0
    let i: int = 0
    while i < 3 { s = s + cs[i].v i = i + 1 }
    return s
}
fn main {
    let cs: [Cell; 3] = [Cell { v: 1.5, hits: 2 }, Cell { v: 2.5, hits: 0 }, Cell { v: 3.0, hits: 7 }]
    cs[1] = Cell { v: cs[0].v + 0.25, hits: cs[2].hits }
    print total(cs)
    print cs[1].v
    print cs[1].hits
}`,
    'string elements': `fn main {
    let s: [string; 3] = ["alpha", "beta", "gamma"]
    s[1] = s[0]
    print s[1]
    print s[2]
    let t: [string; 3] = s
    t[0] = "omega"
    print s[0]
    print t[0]
}`,
    'nested arrays': `fn main {
    let g: [[int; 2]; 3] = [[1, 2], [3, 4], [5, 6]]
    print g[1][0]
    let h: [[int; 2]; 3] = g
    h[0] = [9, 8]
    print g[0][0]
    print h[0][0]
}`,
    'a record holding an array': `record Bag { xs: [real; 3], tag: int }
fn bump(b: Bag) -> real { return b.xs[0] + b.xs[2] }
fn main {
    let g: Bag = Bag { xs: [1.0, 2.0, 3.0], tag: 4 }
    let h: Bag = g
    h = Bag { xs: [9.0, 8.0, 7.0], tag: 5 }
    print g.xs[0]
    print h.xs[0]
    print bump(g)
}`,
    'a record copied and reused': `record Point { x: real, y: real }
fn shift(p: Point) -> Point { return Point { x: p.x + 98.0, y: p.y } }
fn main {
    let a: Point = Point { x: 1.0, y: 2.0 }
    let b: Point = a
    print a.x
    print b.x
    print shift(a).x
    print a.x
}`,
    'a string copied and reused': `fn main {
    let a: string = "hello"
    let b: string = a
    print a
    print b
    print a
}`,
  };
  let index = 0;
  for (const [what, src] of Object.entries(corpus)) {
    const file = join(work, `agg${index}.es`);
    writeFileSync(file, src);
    const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
    assert.equal(interp.status, 0, `${what}: the interpreter refused it: ${interp.stderr}`);
    const want = interp.stdout;
    if (toolchain) {
      const rust = compileRust(parse(src), { source: `agg${index}` });
      const { binary } = compileNative(rust, { out: join(work, `agg${index}_rust`) });
      assert.equal(execFileSync(binary, { encoding: 'utf8' }), want, `${what}: native`);
    }
    if (cc) {
      const c = emitC(parse(src), { source: `agg${index}.es` });
      const { binary } = compileC(c, { out: join(work, `agg${index}_c`) });
      assert.equal(execFileSync(binary, { encoding: 'utf8' }), want, `${what}: c`);
    }
    index += 1;
  }
});

test('arrays: cleanup', () => {
  rmSync(work, { recursive: true, force: true });
});
