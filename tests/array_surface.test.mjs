// The array surface: `len`, `for x in xs`, and `print xs`.
//
// These three were the stated absences of the container — `print` because "no
// formatting contract is agreed between the engines", `for x in xs` and `len`
// because neither lowered. Each one is a *claim about agreement*, not about
// syntax, so each test here is a comparison between the interpreter, the Rust
// binary and the C binary rather than an assertion about one engine:
//
//   1. `print xs` has one text contract: `[a, b, c]`, each element rendered by
//      the same printer a scalar uses. The corpus below includes the values where
//      a naive formatter diverges (`0.1 + 0.2`, `1e-7`, `1e21`, `-0`, `1/3`), so
//      the contract is tested where it could break rather than where it is easy.
//   2. `len(xs)` is the length *in the type*, so it folds to a number at check
//      time — asserted against the IR, not against an opinion: no `builtin` node
//      named `len` survives for an array, so no engine can disagree about it.
//   3. `len(s)` counts UTF-8 bytes in every engine. The interpreter used to
//      count UTF-16 code units, which agreed with `strlen` only for ASCII.
//   4. `for x in xs` binds a *copy* of one element per iteration and walks a
//      snapshot of the sequence: a body that writes the element, or the array,
//      cannot change the walk. Both facts were divergences before this slice
//      (the interpreter walked the live array).
//   5. Nothing became silently printable *by this slice*: a record and an array
//      of aggregates were refused by name while they had no agreed text form.
//      §1.27 later gave them one (tests/aggregate_text.test.mjs), so what is left
//      here is the boundary this slice drew around `len` and `for`.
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

const work = mkdtempSync(join(tmpdir(), 'es-array-surface-'));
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
    return { out, thermo: report.thermo };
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
  return execFileSync(binary, { encoding: 'utf8' }).trimEnd().split('\n');
}

function refused(source, code, pattern) {
  const ast = parse(source);
  const report = checkProgram(ast);
  assert.ok(report.errors.length > 0, `expected a refusal for: ${source}`);
  const joined = report.diagnostics.map((d) => `${d.code} ${d.message}`).join('\n');
  assert.match(joined, new RegExp(code), `expected ${code} in:\n${joined}`);
  if (pattern) assert.match(joined, pattern);
}

// The text contract, in the form that can break: one program per element type,
// with the values a formatter gets wrong.
const TEXT = [
  {
    name: 'ints, including the negative and the widest exact values',
    src: `fn main {
  let a: [int; 3] = [0, -7, 42]
  print a
  let b: [int; 2] = [-9007199254740991, 9007199254740991]
  print b
}`,
  },
  {
    name: 'reals where shortest-round-trip formatting diverges',
    src: `fn main {
  let a: [real; 3] = [0.1 + 0.2, 1.0 / 3.0, 2.0]
  print a
  let b: [real; 3] = [1.0e-7, 1.0e21, -0.0]
  print b
  let c: [real; 2] = [123456789012345678901.0, 5.0e-324]
  print c
}`,
  },
  {
    name: 'dimensioned reals print the numbers, not the unit',
    src: `fn main {
  let ds: [real<km>; 3] = [0.62 km, 1500.0 m, 2.5 km]
  print ds
}`,
  },
  {
    name: 'bools and strings',
    src: `fn main {
  let bs: [bool; 3] = [true, false, true]
  print bs
  let ss: [string; 2] = ["ab", "c d"]
  print ss
}`,
  },
  {
    name: 'an enum element prints its variant',
    src: `space t { k: enum { fast, slow } }
fn main {
  let ms: [k; 2] = [fast, slow]
  print ms
}`,
  },
  {
    name: 'iteration and printing through an element or a field',
    src: `record Box { xs: [int; 3], name: string }
fn main {
  let m: [[int; 2]; 2] = [[1, 2], [3, 4]]
  for v in m[0] { print v }
  print m[1]
  let b: Box = Box { xs: [7, 8, 9], name: "b" }
  for v in b.xs { print v }
  print b.xs
  print len(b.xs)
  print len(b.name)
}`,
  },
  {
    name: 'len of an array, of a nested array element, and of a string',
    src: `fn main {
  let m: [[int; 3]; 2] = [[1, 2, 3], [4, 5, 6]]
  print len(m)
  print len(m[1])
  print len("héllo")
  print len("")
}`,
  },
  {
    name: 'for over an array, over a nested array, and over a record array',
    src: `record P { x: int, y: real }
fn main {
  let m: [[int; 2]; 2] = [[1, 2], [3, 4]]
  for row in m { print row }
  let ps: [P; 2] = [P { x: 1, y: 1.5 }, P { x: 2, y: 2.5 }]
  for p in ps { print p.x print p.y }
  let ss: [string; 2] = ["a", "b"]
  for s in ss { print s }
}`,
  },
];

test('array surface: the three engines agree on the text of an array', { skip: !rust || !cc }, async () => {
  for (const item of TEXT) {
    const interp = await interpret(item.src);
    assert.deepEqual(binaryOutput(item.src, 'rust'), interp.out, `${item.name}: rust`);
    assert.deepEqual(binaryOutput(item.src, 'c'), interp.out, `${item.name}: c`);
  }
});

test('array surface: `len` of an array is the length in the type, folded in the IR', () => {
  const body = (src) => {
    const ast = parse(src);
    const checked = checkProgram(ast);
    assert.deepEqual(checked.errors, [], src);
    return buildEsir(ast, { source: null, checked: true }).module.transforms[0].body;
  };
  // Folded: the statement is a `let` whose expression is a number, and there is
  // no `builtin` node named `len` anywhere in the program.
  const arr = body('fn main { let xs: [int; 3] = [1, 2, 3] let n = len(xs) print n }');
  assert.deepEqual(arr.map((st) => st.k), ['let', 'let', 'print']);
  assert.equal(arr[1].e.k, 'num');
  assert.equal(arr[1].e.v, 3);
  assert.doesNotMatch(JSON.stringify(arr), /"name":"len"/);
  // Not folded: a string's length is a runtime fact (`strlen` / `String::len`).
  const str = body('fn main { let s: string = "abc" let n = len(s) print n }');
  assert.match(JSON.stringify(str), /"k":"builtin","name":"len"/);
});

test('array surface: `for` over an array is marked in the IR, a range keeps its shape', () => {
  const bodyOf = (src) => {
    const ast = parse(src);
    checkProgram(ast);
    return buildEsir(ast, { source: null, checked: true }).module.transforms[0].body;
  };
  const range = bodyOf('fn main { for i in 0..2 { print i } }');
  assert.equal(range[0].k, 'for');
  assert.equal(range[0].over, undefined, 'a range loop must keep the v0.2 encoding');
  assert.ok(Object.keys(range[0]).every((k) => ['k', 'name', 'iter', 'body'].includes(k)),
    `unexpected field on a range for: ${JSON.stringify(Object.keys(range[0]))}`);

  const arr = bodyOf('fn main { let xs: [int; 2] = [1, 2] for v in xs { print v } }');
  assert.equal(arr[1].k, 'for');
  assert.equal(arr[1].over, 'array');
  assert.deepEqual(arr[1].elem, { base: 'int', dimension: '1' });
});

test('array surface: an iteration binds a copy and walks a snapshot', async () => {
  // A record element written inside the body must not reach the array...
  const copy = await interpret(`record P { x: int }
fn main {
  let ps: [P; 2] = [P { x: 1 }, P { x: 2 }]
  for p in ps { p.x = 100 }
  print ps[0].x
  print ps[1].x
}`);
  assert.deepEqual(copy.out, ['1', '2']);
  // ...and writing the array inside the body must not change the walk.
  const snapshot = await interpret(`fn main {
  let xs: [int; 3] = [1, 2, 3]
  for v in xs {
    xs[2] = 99
    print v
  }
  print xs[2]
}`);
  // The interpreter walked the live array before this slice and printed
  // 1, 2, 99 here while both binaries printed 1, 2, 3.
  assert.deepEqual(snapshot.out, ['1', '2', '3', '99']);
});

test('array surface: iteration charges the body, not the walk', async () => {
  // A `let` in the body is a loop-local destruction; a field write on the
  // iteration copy is a field site (the write destroys the copy's previous
  // field, and every engine charges it because none of them can tell a fresh
  // copy from a used one — that agreement is the point).
  const { thermo } = await interpret(`record C { q: int }
fn main {
  let cs: [C; 3] = [C { q: 1 }, C { q: 2 }, C { q: 3 }]
  for c in cs {
    c.q = c.q + 1
    let twice: int = c.q * 2
    print twice
  }
}`);
  assert.equal(thermo.erasure_sites.field, 3, 'one field write per iteration');
  assert.equal(thermo.erasure_sites.loop_let, 3, 'one loop-local let per iteration');
  assert.equal(thermo.erasure_sites.rebind, 0);
  assert.equal(thermo.bits_erased, 3 * 64 + 3 * 64);
});

test('array surface: what `len` and `for` refuse is still refused by name', () => {
  // Printing a record, an array of records and an array of arrays used to be
  // refused here; §1.27 gave all three an agreed text form, and the parity corpus
  // in tests/aggregate_text.test.mjs is what holds them now. The `len`/`for`
  // boundary is this slice's and has not moved.
  refused('fn main { print len(3) }', 'ES0900', /expected an array or a string/);
  refused('fn main { for c in "abc" { print c } }', 'ES0900', /only integer ranges and fixed arrays/);
});

test('array surface: an integer literal past 2^53 is refused, not printed twice', async () => {
  // Found while writing the corpus above: `9223372036854775807` was typed `int`
  // because it fits in i64, but the interpreter's ints are doubles, so it printed
  // 9223372036854776000 there and rustc refused the native build — the exact
  // divergence the old "fits in i64" rule was written to prevent. The rule is now
  // the range every engine shares.
  refused('fn main { let x: int = 9223372036854775807 print x }', 'ES0900', /exact integer range/);
  // A bare literal past 2^53 is a real, and all three engines print the double it
  // actually is — the same digits, rather than one exact answer and one refusal.
  const src = 'fn main { print 9223372036854775807 }';
  const interp = await interpret(src);
  assert.deepEqual(interp.out, ['9223372036854776000']);
  assert.deepEqual(binaryOutput(src, 'rust'), interp.out);
  assert.deepEqual(binaryOutput(src, 'c'), interp.out);
});
