// Writing through a path: `r.f = e`, `cs[i].f = e`, `m[i][j] = e`.
//
// Records and arrays became values in earlier slices, but a value you cannot
// write into is a value you can only replace wholesale: before this, a field
// could be read (`cs[2].v`) and an element could be replaced (`cs[2] = …`), and
// nothing in between. These tests hold the four claims the feature rests on:
//
//   1. **One path grammar, three engines.** A field of a record, a field of an
//      element, and an element of a nested array print the same digits from the
//      interpreter, the Rust backend and the C backend.
//   2. **The copy is what makes it a value write.** `let b = a; b[0].f = 1`
//      must leave `a[0].f` alone — in the interpreter too, which is why the
//      interpreter's copy of an aggregate became recursive in this slice. A
//      shallow copy would have made the interpreter the one engine where a
//      write travels through a copy.
//   3. **The destroy-site is named.** A field write destroys the field's
//      storage and an element write destroys an element's; the erasure report
//      distinguishes them, and so does every engine's counter.
//   4. **The frozen encoding is frozen.** A single-index write keeps the v0.2
//      IR shape (`indexassign`), so a program that existed before this feature
//      keeps its digest, its lineage key and its declaration-cache entry; only
//      a field step or a longer path is the new `pathassign`.
//
// Refusals are part of the surface: an unknown field, a value of the wrong type,
// a field of something that is not a record, and a literal index that cannot be
// in bounds are all statically rejected rather than left to run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import {
  compileC as buildC, compileNative, detectCc, detectRustc,
} from '../src/codegen/native.mjs';
import { analyzeProgramReuse } from '../src/constraint-reuse.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-path-assign-'));
const rust = detectRustc();
const cc = detectCc();
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

async function interpret(src) {
  const ast = parse(src);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], `${src}\n${JSON.stringify(checked.diagnostics)}`);
  const out = [];
  const log = console.log;
  console.log = (...args) => out.push(args.join(' '));
  try {
    const report = await evaluateProgram(ast, { quiet: true });
    assert.deepEqual(report.errors, [], src);
    return { out, thermo: report.thermo, report };
  } finally {
    console.log = log;
  }
}

function binaryOutput(source, backend) {
  const ast = parse(source);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], source);
  const out = join(work, `probe-${Math.random().toString(36).slice(2)}`);
  const { binary } = backend === 'rust'
    ? compileNative(compileRust(ast, { source: null }), { out })
    : buildC(emitC(ast, { source: null }), { out });
  return execFileSync(binary, { encoding: 'utf8' }).trim().split('\n');
}

function refused(source, code, pattern) {
  const ast = parse(source);
  const report = checkProgram(ast);
  assert.ok(report.errors.length > 0, `expected a refusal for: ${source}`);
  const joined = report.diagnostics.map((d) => `${d.code} ${d.message}`).join('\n');
  assert.match(joined, new RegExp(code), `expected ${code} in:\n${joined}`);
  if (pattern) assert.match(joined, pattern);
}

const PARITY = [
  {
    name: 'a field of a record',
    src: `record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 1.5 }
  p.x = 7
  p.y = p.y + 0.25
  print p.x
  print p.y
}`,
  },
  {
    name: 'a field of an array element',
    src: `record P { x: int, y: real }
fn main {
  let ps: [P; 3] = [P { x: 1, y: 1.0 }, P { x: 2, y: 2.0 }, P { x: 3, y: 3.0 }]
  ps[1].x = 20
  ps[1].y = ps[0].y + ps[2].y
  print ps[1].x
  print ps[1].y
  print ps[0].x
}`,
  },
  {
    name: 'an element of a nested array',
    src: `fn main {
  let m: [[int; 2]; 2] = [[1, 2], [3, 4]]
  m[1][0] = 30
  m[0][1] = m[0][1] + 40
  print m[1][0]
  print m[0][1]
  print m[0][0]
}`,
  },
  {
    name: 'a copy is a copy, element fields included',
    src: `record P { x: int }
fn main {
  let a: [P; 2] = [P { x: 1 }, P { x: 2 }]
  let b: [P; 2] = a
  b[0].x = 100
  print a[0].x
  print b[0].x
  let r: P = a[1]
  r.x = 55
  print a[1].x
  print r.x
}`,
  },
  {
    name: 'a parameter is a copy, so a callee cannot write into the caller',
    src: `record Box { n: int, m: [[int; 2]; 2] }
fn touch(b: Box) -> int {
  b.n = 99
  b.m[1][1] = 99
  return b.n
}
fn main {
  let bx: Box = Box { n: 1, m: [[1, 2], [3, 4]] }
  print touch(bx)
  print bx.n
  print bx.m[1][1]
}`,
  },
  {
    name: 'an aggregate read into a literal is copied, not shared',
    src: `record P { x: int }
record O { p: P }
fn main {
  let cs: [P; 2] = [P { x: 1 }, P { x: 2 }]
  let o: O = O { p: cs[0] }
  o.p.x = 9
  print o.p.x
  print cs[0].x
  let nested: [[int; 2]; 2] = [[1, 2], [3, 4]]
  let held: [int; 2] = nested[0]
  held[0] = 77
  print held[0]
  print nested[0][0]
}`,
  },
  {
    name: 'the index may read the array being written',
    src: `fn main {
  let xs: [int; 3] = [10, 20, 30]
  let i: int = 1
  xs[i] = xs[i] + xs[i + 1]
  print xs[0]
  print xs[1]
  print xs[2]
}`,
  },
];

test('path assignment: the three engines print the same digits', { skip: !rust || !cc }, async () => {
  for (const item of PARITY) {
    const interp = await interpret(item.src);
    assert.deepEqual(binaryOutput(item.src, 'rust'), interp.out, `${item.name}: rust`);
    assert.deepEqual(binaryOutput(item.src, 'c'), interp.out, `${item.name}: c`);
  }
});

test('path assignment: an interpreter copy is deep, so a write cannot travel through it', async () => {
  // The whole slice depends on this: without a recursive copy, `b[0].x = 100`
  // would change `a[0].x` in the interpreter and nowhere else.
  const { out } = await interpret(`record P { x: int }
fn main {
  let a: [P; 2] = [P { x: 1 }, P { x: 2 }]
  let b: [P; 2] = a
  b[0].x = 100
  print a[0].x
  print b[0].x
}`);
  assert.deepEqual(out, ['1', '100']);
});

test('path assignment: a field write charges the field, an element write charges the element', async () => {
  const { thermo } = await interpret(`record P { x: int, y: real }
fn main {
  let ps: [P; 2] = [P { x: 1, y: 1.0 }, P { x: 2, y: 2.0 }]
  ps[0].x = 3      // field, 64 bits
  ps[1].y = 4.0    // field, 64 bits
  ps[1] = P { x: 5, y: 5.0 }   // element, 128 bits
  print ps[0].x
}`);
  assert.equal(thermo.erasure_sites.field, 2, 'two field writes');
  assert.equal(thermo.erasure_sites.element, 1, 'one element write');
  assert.equal(thermo.erasure_sites.rebind, 0);
  assert.equal(thermo.bits_erased, 64 + 64 + 128);
});

test('path assignment: single-index writes keep the v0.2 IR shape, longer paths do not', () => {
  const bodyOf = (src) => {
    const ast = parse(src);
    const checked = checkProgram(ast);
    assert.deepEqual(checked.errors, [], src);
    return buildEsir(ast, { source: null, checked: true }).module.transforms[0].body;
  };
  // The frozen v0.2 encoding: a single index write is still `indexassign`, so a
  // program written before field assignment existed keeps its IR digest, its
  // lineage key and its declaration-cache entry.
  const single = bodyOf('fn main { let xs: [int; 2] = [1, 2] xs[0] = 7 }');
  assert.deepEqual(single.map((st) => st.k), ['let', 'indexassign']);

  const twoSteps = bodyOf('fn main { let m: [[int; 2]; 2] = [[1, 2], [3, 4]] m[0][1] = 7 }');
  assert.deepEqual(twoSteps.map((st) => st.k), ['let', 'pathassign']);
  assert.deepEqual(twoSteps[1].path.map((step) => step.k), ['idx', 'idx']);

  const field = bodyOf(`record P { x: int }
fn main {
  let p: P = P { x: 1 }
  p.x = 2
}`);
  assert.deepEqual(field.map((st) => st.k), ['let', 'pathassign']);
  assert.deepEqual(field[1].path.map((step) => step.k), ['f']);
  assert.deepEqual(field[1].path[0].name, 'x');
  // The width the write destroys travels with the statement, which is how the
  // two native backends charge the same bits the interpreter charges.
  assert.equal(field[1].wt.base, 'int');
});

test('path assignment: a field of a non-record, an unknown field and a bad value are refused', () => {
  refused('fn main { let x: int = 1  x.f = 2 }', 'ES0900', /field assignment needs a record/);
  refused('record P { x: int }\nfn main { let p: P = P { x: 1 }  p.nope = 2 }', 'ES0205', /has no field 'nope'/);
  refused('record P { x: int }\nfn main { let p: P = P { x: 1 }  p.x = 2.5 }', 'ES0900', /field 'x': expected int, got real/);
  refused('fn main { let xs: [int; 2] = [1, 2]  xs[5] = 1 }', 'ES0306', /index 5 is out of bounds for 'xs' of length 2/);
  refused('fn main { let xs: [int; 2] = [1, 2]  xs[0].f = 1 }', 'ES0900', /field assignment needs a record/);
});

test('path assignment: writing through a path makes the writer impure for reuse', () => {
  // A constraint (or a helper it calls) that writes through a path must not be
  // cached: the cache is keyed by cfg reads, and a write is not a read.
  const decls = parse(`record P { x: int }
fn touch(p: P) -> int {
  p.x = p.x + 1
  return p.x
}
fn main { print 1 }`).decls;
  const analysis = analyzeProgramReuse(decls);
  const facts = analysis.get('touch');
  const impure = facts ? facts.pure === false : true;
  assert.equal(impure, true, 'a function that writes through a path was treated as pure');
});
