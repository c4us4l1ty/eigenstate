// Erasure parity between the interpreter and the emitted binaries.
//
// src/thermo.mjs says a destroy-site is worth the width of its declared type.
// That claim is only worth something if the *binaries* count the same sites:
// otherwise `bits_erased` is an interpreter opinion about a program that the
// native engine runs with different storage rules, and a reader cannot tell the
// difference from the outside.
//
// So both emitters charge the same three sites the interpreter charges —
// a rebinding (`x = e`), an element write (`a[i] = e`), and a `let` emitted
// inside a loop body (whose slot is live again on the next iteration) — and
// print `{"thermo":{...}}` on stdout when `EIG_THERMO` is set. This file holds
// the two numbers together on a fixed corpus, in bits and per site.
//
// Caveats that stay true: the calibration is `declared-width` (not measured
// energy), widths are the emitters' storage widths, and the loop rule is
// *syntactic* — a `let` in a loop body is charged on every execution of the
// site, including the first one, which destroys nothing. That over-count is one
// slot per loop-body entry site and is what makes the rule expressible without
// shadow-stack bookkeeping; it is stated in docs/ARCHITECTURE-v1.md, not hidden
// here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import {
  compileC as buildC, compileNative, detectCc, detectRustc,
} from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-erasure-parity-'));
const RUST = detectRustc();
const CC = detectCc();

// The sites both reports carry. `admit`/`refuse` joined on 2026-12-31 with
// docs/ESIR-v0.2.md §1.35: the interpreter charged them from the start
// (`recordErasure(1, T, site)`), so the two refused statements were the only
// reason a program using them had no binary to compare against.
const SITES = ['rebind', 'element', 'field', 'loop_let', 'admit', 'refuse', 'unaccounted'];

/** A program that exercises each charge site at least once, and its counts. */
const CORPUS = [
  {
    name: 'rebind',
    // Two rebindings of one int: two 64-bit slots destroyed.
    src: `fn main {
  let x: int = 1
  x = 2
  x = 3
  print x
}`,
    bits: 128,
    sites: { rebind: 2, element: 0, field: 0, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'loop_let',
    // Three rebindings of `i` plus three executions of `let q` in the body.
    src: `fn main {
  let i: int = 0
  while i < 3 {
    let q: int = i
    i = i + 1
  }
  print i
}`,
    bits: 384,
    sites: { rebind: 3, element: 0, field: 0, loop_let: 3, unaccounted: 0 },
  },
  {
    name: 'element',
    // One element write destroys one element, not the array.
    src: `fn main {
  let a: [int; 4] = [0, 0, 0, 0]
  a[1] = 7
  print a[1]
}`,
    bits: 64,
    sites: { rebind: 0, element: 1, field: 0, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'element_record',
    // An element write destroys the *element*, and an element that is a record is
    // worth the sum of its fields (int 64 + real 64), not the array, and not one
    // pointer. Array slice 2 made record elements legal; this is the row that
    // says the accounting followed them.
    src: `record P { x: int, y: real }
fn main {
  let a: [P; 2] = [P { x: 1, y: 2.0 }, P { x: 3, y: 4.0 }]
  a[1] = P { x: 5, y: 6.0 }
  print a[1].x
}`,
    bits: 128,
    sites: { rebind: 0, element: 1, field: 0, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'string_rebind',
    // A string has no declared width in this model, so a rebinding is *counted as
    // unaccounted* rather than guessed at 0 bits or at a pointer width. The C and
    // Rust emitters agree site for site — a gap that is reported is not a gap
    // that is hidden.
    src: `fn main {
  let s: string = "aa"
  s = "bbb"
  print s
}`,
    bits: 0,
    sites: { rebind: 0, element: 0, field: 0, loop_let: 0, unaccounted: 1 },
  },
  {
    name: 'bool',
    src: `fn main {
  let b: bool = true
  b = false
  print 1
}`,
    bits: 1,
    sites: { rebind: 1, element: 0, field: 0, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'record',
    src: `record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 2.0 }
  p = P { x: 3, y: 4.0 }
  print p.x
}`,
    bits: 128,
    sites: { rebind: 1, element: 0, field: 0, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'field',
    // Three field writes (two through an element, one on a plain record) and
    // one element write of a nested array. A field destroys the field's
    // storage (int: 64 bits) and an element its element's, so the two sites
    // must be counted separately — that is the whole point of naming them.
    src: `record P { x: int, y: real }
fn main {
  let ps: [P; 2] = [P { x: 1, y: 1.0 }, P { x: 2, y: 2.0 }]
  let p: P = P { x: 3, y: 3.0 }
  ps[0].x = 10
  ps[1].x = ps[0].x + 1
  p.x = 4
  let m: [[int; 2]; 2] = [[1, 2], [3, 4]]
  m[1][1] = 9
  print ps[1].x + p.x + m[1][1]
}`,
    bits: 256,
    sites: { rebind: 0, element: 1, field: 3, loop_let: 0, unaccounted: 0 },
  },
  {
    name: 'array_iteration',
    // A `for x in xs` over an array of records: the iteration binding itself is
    // free (a fresh copy per iteration destroys nothing), but a field write on
    // that copy destroys the copy's previous field and a `let` in the body runs
    // again on the same storage. Three iterations, so three of each — and the
    // three engines must agree, because none of them can tell a fresh copy from a
    // used one (docs/ESIR-v0.2.md §1.26).
    src: `record C { q: int }
fn main {
  let cs: [C; 3] = [C { q: 1 }, C { q: 2 }, C { q: 3 }]
  for c in cs {
    c.q = c.q + 1
    let twice: int = c.q * 2
    print twice
  }
  print cs[0].q
}`,
    bits: 3 * 64 + 3 * 64,
    sites: { rebind: 0, element: 0, field: 3, loop_let: 3, unaccounted: 0 },
  },
  {
    name: 'for_loop_let',
    // The `for` lowering is a different code path in both emitters; the loop
    // body's `let` must still be charged once per iteration. `0..4` is five
    // iterations here (the range is inclusive), hence four sites of 64 bits
    // times… five: 5 rebinds of `total` + 5 `let doubled` = 640 bits.
    src: `fn main {
  let total: int = 0
  for i in 0..4 {
    let doubled: int = i + i
    total = total + doubled
  }
  print total
}`,
    bits: 640,
    sites: { rebind: 5, element: 0, field: 0, loop_let: 5, unaccounted: 0 },
  },
  {
    name: 'admit',
    // An admission charges **one** bit, not the width of the value it binds:
    // admitting a fact erases the unknown state, and the interpreter has always
    // said so. Two admissions of a 64-bit int and a 128-bit record: 2 bits.
    src: `record P { x: int, y: real }
fn main {
  admit n = 7
  admit p = P { x: 1, y: 2.0 }
  print n + p.x
}`,
    bits: 2,
    sites: { rebind: 0, element: 0, field: 0, loop_let: 0, admit: 2, refuse: 0, unaccounted: 0 },
  },
  {
    name: 'admit_in_loop',
    // A loop body's `admit` is charged once per execution and is **not** also
    // charged a `loop_let` slot: the loop rule is a rule about `let`
    // statements, and the interpreter applies it per statement kind. Three
    // iterations, one admission each, and one rebinding of the counter.
    src: `fn main {
  let i: int = 0
  while i < 3 {
    admit q = i * 2
    print q
    i = i + 1
  }
}`,
    bits: 3 + 3 * 64,
    sites: { rebind: 3, element: 0, field: 0, loop_let: 0, admit: 3, refuse: 0, unaccounted: 0 },
  },
  {
    name: 'refuse',
    // A refusal charges one bit and binds nothing; the value is still
    // evaluated, which is why the corpus program prints from inside it.
    src: `fn speak(k: int) -> int {
  print k
  return k
}
fn main {
  refuse r = speak(5)
  print 1
}`,
    bits: 1,
    sites: { rebind: 0, element: 0, field: 0, loop_let: 0, admit: 0, refuse: 1, unaccounted: 0 },
  },
];

/** The interpreter's own accounting, from a checked AST. */
async function interpreter(src) {
  const ast = parse(src);
  const report = checkProgram(ast);
  assert.deepEqual(report.errors, [], `${src}\n${JSON.stringify(report.diagnostics)}`);
  const run = await evaluateProgram(ast, {});
  assert.deepEqual(run.errors, [], src);
  return run.thermo;
}

/** The `{"thermo":...}` line a binary prints when asked for it. */
function binaryThermo(binary) {
  const stdout = execFileSync(binary, {
    encoding: 'utf8',
    env: { ...process.env, EIG_THERMO: '1' },
  });
  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  const records = lines.map((l) => JSON.parse(l));
  const thermo = records.map((r) => r.thermo).find(Boolean);
  assert.ok(thermo, `no thermo line in ${JSON.stringify(stdout)}`);
  return thermo;
}

function same(name, engine, got, want) {
  assert.equal(got.bits_erased, want.bits, `${name}: ${engine} bits_erased`);
  for (const site of SITES) {
    assert.equal(got[site] ?? 0, want.sites[site] ?? 0, `${name}: ${engine} ${site}`);
  }
}

test('erasure parity: the corpus expectations still describe the interpreter', async () => {
  for (const item of CORPUS) {
    const thermo = await interpreter(item.src);
    assert.equal(thermo.bits_erased, item.bits, `${item.name}: bits`);
    for (const site of SITES) {
      assert.equal(thermo.erasure_sites[site], item.sites[site] ?? 0, `${item.name}: ${site}`);
    }
    assert.equal(thermo.calibration, 'declared-width');
  }
});

test('erasure parity: the C binary counts what the interpreter counts', { skip: !CC }, async () => {
  for (const item of CORPUS) {
    const want = await interpreter(item.src);
    const built = buildC(emitC(parse(item.src), { resolution: 8 }), {
      out: join(work, `c_${item.name}`),
    });
    const got = binaryThermo(built.binary);
    same(item.name, 'C', got, item);
    assert.equal(got.bits_erased, want.bits_erased, `${item.name}: C matches the interpreter`);
  }
});

test('erasure parity: the Rust binary counts what the interpreter counts', { skip: !RUST }, async () => {
  for (const item of CORPUS) {
    const want = await interpreter(item.src);
    const rust = compileRust(parse(item.src), { source: item.name });
    const { binary } = compileNative(rust, { out: join(work, `rust_${item.name}`) });
    const got = binaryThermo(binary);
    same(item.name, 'Rust', got, item);
    assert.equal(got.bits_erased, want.bits_erased, `${item.name}: Rust matches the interpreter`);
  }
});

test('erasure parity: the line is opt-in, so a default binary prints only the program', { skip: !CC }, () => {
  const item = CORPUS[0];
  const built = buildC(emitC(parse(item.src), { resolution: 8 }), {
    out: join(work, 'c_default'),
  });
  const stdout = execFileSync(built.binary, { encoding: 'utf8' });
  assert.doesNotMatch(stdout, /thermo/, 'instrumentation must not change the default output');
});

test('erasure parity: a program with no destroy-site reports nothing, even when asked', { skip: !CC }, () => {
  // Not a silent zero: the line is absent because there is nothing to report,
  // and the plumbing is not emitted at all, so the program's output is exactly
  // what it was before erasure accounting existed.
  const built = buildC(emitC(parse(`fn main {
  let a: int = 1
  let b: int = 2
  print a + b
}`), { resolution: 8 }), { out: join(work, 'c_none') });
  const asked = execFileSync(built.binary, {
    encoding: 'utf8',
    env: { ...process.env, EIG_THERMO: '1' },
  });
  assert.equal(asked.trim(), '3');
});

test('erasure parity: an engine that cannot type a site reports it, it does not guess', async () => {
  // The interpreter is the one engine that can be handed an unchecked AST. It
  // reports the site as unaccounted with zero bits; the count of charges is not
  // inflated to hide the missing width.
  const unchecked = await evaluateProgram(
    parse(`fn main {
  let x: int = 1
  x = 2
  print x
}`),
    {},
  );
  assert.deepEqual(unchecked.errors, []);
  assert.equal(unchecked.thermo.bits_erased, 0);
  assert.equal(unchecked.thermo.erasure_sites.unaccounted, 1);
});
