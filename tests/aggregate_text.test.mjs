// The record text form: `print` is now total over values.
//
// The container slice (§1.26) gave arrays one text form and refused everything
// else by name, because a record genuinely had none: the interpreter would have
// answered `[object Object]`, Rust its `Debug` struct, and C has no struct
// printer. This slice extends the same recursion instead of adding a second
// format, so what `print` cannot take is now exactly one thing — a call that
// returns nothing.
//
// Every claim here is a claim about agreement, so every test that can be is a
// comparison between the interpreter, the Rust binary and the C binary:
//
//   1. The contract: `{ f: v, g: w }`, each value by the same rules (a nested
//      aggregate recurses, a leaf goes through the scalar printer). The corpus is
//      the values where a second formatter would diverge — `-0`, `inf`, `NaN`,
//      `1e21`, `1e-7`, `1/3` — inside fields, not only as bare scalars.
//   2. Field order is the *type's*, not the literal's. Record literals are
//      order-insensitive, so the checker canonicalises them into declaration
//      order; the test asserts that in the IR, and asserts that two spellings of
//      the same record print the same bytes in all three engines.
//   3. Printing observes rather than copies: it introduces no erasure site and
//      changes no accounting bit, in any engine.
//   4. The refusal that remains is named: `print f()` where `f` returns nothing is
//      `ES0301` with the reason in the message — and a record, which used to be
//      refused, is not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const work = mkdtempSync(join(tmpdir(), 'es-aggregate-text-'));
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

const TEXT = [
  {
    name: 'a record whose literal spells its fields out of declaration order',
    src: `record P { x: int, y: real, ok: bool, tag: string }
fn main {
  let p: P = P { tag: "a b", y: 2.5, ok: true, x: 1 }
  print p
  print P { x: 1, y: 2.5, ok: true, tag: "a b" }
}`,
  },
  {
    name: 'reals inside fields, where a formatter would diverge',
    src: `record R { a: real, b: real, c: real, d: real }
fn main {
  let unit_v: real = 1.0
  let zero: real = 0.0
  print R { a: 0.1 + 0.2, b: 1.0 / 3.0, c: -0.0, d: unit_v / zero }
  print R { a: 0.0 - 1.0e21, b: 1.0e-7, c: zero / zero, d: 5.0e-324 }
}`,
  },
  {
    name: 'a record inside a record, and a record with no fields',
    src: `record Empty {}
record Inner { ok: bool, tag: string }
record Outer { inner: Inner, nothing: Empty, n: int }
fn main {
  print Outer { inner: Inner { ok: false, tag: "" }, nothing: Empty {}, n: 3 }
  print Outer { n: 3, nothing: Empty {}, inner: Inner { tag: "x", ok: true } }
}`,
  },
  {
    // The empty record is where a printer written by concatenation would emit
    // `{  }` (the separators with nothing between them) instead of `{}`, and
    // where C's placeholder field (`int _empty`) must not leak into the text.
    name: 'an empty record as an element, and an array of empty records',
    src: `record Empty {}
record Box { e: Empty, es: [Empty; 2] }
fn main {
  let es: [Empty; 2] = [Empty {}, Empty {}]
  print es
  print [[Empty {}, Empty {}], [Empty {}, Empty {}]]
  print Box { es: es, e: Empty {} }
}`,
  },
  {
    name: 'an array of records, and a nested array',
    src: `record P { x: int, y: real }
fn main {
  let ps: [P; 2] = [P { x: 1, y: 1.5 }, P { x: 2, y: 2.5 }]
  print ps
  let m: [[int; 2]; 2] = [[1, 2], [3, 4]]
  print m
  let g: [[P; 2]; 2] = [[ps[0], ps[1]], [ps[1], ps[0]]]
  print g
}`,
  },
  {
    name: 'a record whose fields are an array, an enum and a dimensioned real',
    src: `space t { k: enum { fast, slow } }
record Q { xs: [int; 3], pick: k, d: real<km> }
fn main {
  print Q { xs: [7, 8, 9], pick: slow, d: 0.62 km }
  print Q { d: 1500.0 m, xs: [1, 0, -1], pick: fast }
}`,
  },
  {
    name: 'printing a record read out of a table, through a loop and an index',
    src: `record Cell { q: int, r: real }
fn main {
  let cs: [Cell; 3] = [Cell { q: 1, r: 0.5 }, Cell { q: 2, r: 1.5 }, Cell { q: 3, r: 2.5 }]
  for c in cs { print c }
  print cs[1]
  let copy: [Cell; 3] = cs
  copy[0].q = 100
  print copy[0]
  print cs[0]
}`,
  },
];

test('aggregate text: the three engines agree on the text of a record', { skip: !rust || !cc }, async () => {
  for (const item of TEXT) {
    const interp = await interpret(item.src);
    assert.deepEqual(binaryOutput(item.src, 'rust'), interp.out, `${item.name}: rust`);
    assert.deepEqual(binaryOutput(item.src, 'c'), interp.out, `${item.name}: c`);
  }
});

test('aggregate text: field order is the type\'s, not the literal\'s', { skip: !rust || !cc }, async () => {
  const declared = `record P { x: int, y: real, z: int }
fn main {
  let p: P = P { z: 3, y: 2.5, x: 1 }
  print p
}`;
  const spelled = `record P { x: int, y: real, z: int }
fn main {
  let p: P = P { x: 1, y: 2.5, z: 3 }
  print p
}`;
  // The IR is where the claim is decided, so it is asserted there rather than
  // inferred from equal output: every record literal is stored with its fields in
  // declaration order, whatever order the source wrote them in.
  for (const src of [declared, spelled]) {
    const ast = parse(src);
    checkProgram(ast);
    const ir = buildEsir(ast, { source: null, checked: true });
    const lit = JSON.stringify(ir.module);
    assert.match(lit, /"fields":\[\{"name":"x".*"name":"y".*"name":"z"/,
      `record literal fields are not in declaration order:\n${lit.slice(0, 400)}`);
  }
  const a = await interpret(declared);
  const b = await interpret(spelled);
  assert.deepEqual(a.out, ['{ x: 1, y: 2.5, z: 3 }']);
  assert.deepEqual(b.out, a.out);
  assert.deepEqual(binaryOutput(declared, 'rust'), a.out);
  assert.deepEqual(binaryOutput(declared, 'c'), a.out);
});

test('aggregate text: printing is not a destruction site', async () => {
  const withPrint = `record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 2.5 }
  print p
  let ps: [P; 2] = [p, P { x: 2, y: 3.5 }]
  print ps
}`;
  const without = `record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 2.5 }
  let ps: [P; 2] = [p, P { x: 2, y: 3.5 }]
  print ps[0].x
}`;
  const a = await interpret(withPrint);
  const b = await interpret(without);
  // A print statement is not a destruction site and moves no accounting bit: the
  // only difference between these two programs is the text they emit.
  assert.deepEqual(a.thermo.erasure_sites, b.thermo.erasure_sites);
  assert.equal(a.thermo.bits_erased, b.thermo.bits_erased);
  // And a value that is printed is unchanged afterwards: the interpreter's text
  // form is a read, not the copy-then-mutate the field path needed.
  const after = await interpret(`record P { x: int }
fn main {
  let p: P = P { x: 1 }
  print p
  p.x = p.x + 1
  print p
}`);
  assert.deepEqual(after.out, ['{ x: 1 }', '{ x: 2 }']);
});

test('aggregate text: what print still refuses is a call with no value', () => {
  refused('fn nothing { print 1 }\nfn main { print nothing() }', 'ES0301', /returns no value/);
  // The old refusals are gone, and their absence is the point of the slice: a
  // record and an array of aggregates check clean *and* agree in all three
  // engines (the corpus above), rather than being refused by one rule and
  // mis-printed by three.
  for (const src of [
    'record P { x: int }\nfn main { let p: P = P { x: 1 } print p }',
    'record P { x: int }\nfn main { let ps: [P; 2] = [P { x: 1 }, P { x: 2 }] print ps }',
    'fn main { let m: [[int; 2]; 2] = [[1, 2], [3, 4]] print m }',
  ]) {
    const report = checkProgram(parse(src));
    assert.deepEqual(report.errors, [], `${src}\n${JSON.stringify(report.diagnostics)}`);
  }
});

test('§1.80 a string literal is the bytes it names, and an unknown escape is refused', () => {
  // Before this, an escape the lexer did not implement lost its backslash in
  // silence: a Windows path printed without its separator, `\u00e9` printed as
  // `u00e9` — while docs/ESIR-v0.2.md advertised `\u{…}`. A string literal is the
  // one place a compiler can rewrite the user's bytes without any number moving.
  const B = String.fromCharCode(92);
  const cp = (n) => `${B}u{${n.toString(16).toUpperCase()}}`;
  const dir = mkdtempSync(join(tmpdir(), 'es-text-'));
  const file = join(dir, 'text.es');
  const cli = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');
  const runQuiet = (src) => {
    writeFileSync(file, src);
    return spawnSync(process.execPath, [cli, 'run', file, '--quiet'], { encoding: 'utf8' });
  };
  try {
    const ok = runQuiet(`fn main {
  print "tab:[${B}t] cr:[${B}r] quote:[${B}"] slash:[${B}${B}]"
  print "${cp(0xe9)} ${cp(0x1f600)} ${B}u0048"
}
`);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, `tab:[\t] cr:[\r] quote:["] slash:[${B}]\n\u00e9 \u{1F600} H\n`);

    // Unknown escapes are refused, by name, at the escape — not eaten.
    for (const bad of [`"C:${B}path"`, `"${B}q"`, `"${B}x41"`, `"${B}u12"`, `"${B}u{110000}"`, `"${B}u{}"`, `"${B}u{12"`, `"${B}u{zz}"`]) {
      const refused = runQuiet(`fn main {\n  print ${bad}\n}\n`);
      assert.equal(refused.status, 1, `${bad} must be refused: ${refused.stdout}`);
      assert.match(refused.stderr, /ES0100/);
      assert.match(refused.stderr, /escape|hex digits|code point/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
