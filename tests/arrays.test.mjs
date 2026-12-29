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
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-arrays-'));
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
  assert.equal(write.kind, 'IndexAssign');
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

test('arrays: element types the native backend cannot copy are refused with a reason', () => {
  const rec = refused('record P { x: int } fn main { let xs: [P; 1] = [P { x: 1 }] }', 'ES0306', /records and strings/);
  assert.ok(rec.length >= 1);
  refused('fn main { let ss: [string; 1] = ["a"] }', 'ES0306', /records and strings/);
  refused('fn main { let xs: [[int; 2]; 2] = [[1, 2], [3, 4]] }', 'ES0306', /records and strings/);
});

test('arrays: the operations the language does not have are refused, with the alternative', () => {
  refused('fn main { let xs: [int; 2] = [1, 2] print xs }', 'ES0301', /print its elements with a loop/);
  refused('fn main { let xs: [int; 2] = [1, 2] for x in xs { print x } }', 'ES0306', /for i in 0\.\.1/);
  refused('fn main { let xs: [int; 2] = [1, 2] } fn f { let e: [int; 0] = [] }', 'ES0306');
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

test('arrays: cleanup', () => {
  rmSync(work, { recursive: true, force: true });
});
