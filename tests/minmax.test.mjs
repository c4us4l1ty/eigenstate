// `min` and `max` on reals are one rule (docs/ESIR-v0.2.md §1.34).
//
// `SYNTAX-v0.2.md` used to carry this as a known divergence — "`min`/`max` on
// NaN: JavaScript propagates NaN; Rust `f64::min/max` returns the non-NaN
// operand" — and the signed zeros were worse, because they look like ordinary
// numbers:
//
//   expression              interpreter   C before   Rust before
//   min(0.0 / 0.0, 1.0)     NaN           1          NaN
//   min(1.0, 0.0 / 0.0)     NaN           NaN        NaN
//   max(0.0 / 0.0, 1.0)     NaN           1          NaN
//   min(-0.0, 0.0)          -0            0          -0
//   max(0.0, -0.0)          0             -0         0
//
// The rule is the interpreter's, because it is the only one of the three that is
// a rule: IEEE 754's `minimum`/`maximum` *number* operations, which propagate
// NaN and order −0 below +0. C's `a < b ? a : b` returned the second argument
// whenever the two compared equal — so the answer depended on the order the
// arguments were written in for every pair of zeros — and `f64::min` ignores NaN
// by definition, so it returned the other operand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-minmax-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();
const CLI = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');
const BACKENDS = [...(rust ? ['rust'] : []), ...(cc ? ['c'] : [])];

/** A spelling of this double that the parser reads back as the same value. */
function expr(v) {
  if (Number.isNaN(v)) return '0.0 / 0.0';
  if (v === Infinity) return '1.0 / 0.0';
  if (v === -Infinity) return '0.0 - 1.0 / 0.0';
  if (Object.is(v, -0)) return '0.0 * (0.0 - 1.0)';
  const text = String(v);
  return /[.e]/.test(text) ? text : `${text}.0`;
}

function runInterpreter(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  const out = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

function runBackend(backend, name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: the checker must accept it`);
  const options = { source: `${name}.es`, resolution: 8 };
  const binary = backend === 'rust'
    ? compileNative(compileRust(ast, options), { out: join(work, `${name}-r`) }).binary
    : compileC(emitC(ast, options), { out: join(work, `${name}-c`) }).binary;
  const out = spawnSync(binary, [], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

function values(stdout) {
  return stdout.split('\n').filter((line) => !line.startsWith('{')).join('\n');
}

test('min/max: every pair prints the interpreter\'s answer in both backends', () => {
  // The special values are the ones where the three engines disagreed: NaN, both
  // infinities, both zeroes, the numbers either side of them, subnormals, the
  // edge of the int range, and a seeded spread. Each is printed as `min(a, b)`
  // and as `min(b, a)`, so an order-dependent answer cannot hide.
  const specials = [
    0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, Number.NaN, Infinity, -Infinity,
    5e-324, -5e-324, 1e308, -1e308, 2 ** 53, -(2 ** 53), 1 / 3,
  ];
  const pairs = [];
  for (const a of specials) for (const b of specials) pairs.push([a, b]);
  let state = 0x20270101n;
  const buffer = Buffer.alloc(8);
  const spread = [];
  for (let i = 0; i < 120; i += 1) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    buffer.writeBigUInt64LE(state, 0);
    const raw = buffer.readDoubleLE(0);
    // Scaled so a value is finite; NaN and the zeroes come from the list above.
    if (Number.isFinite(raw)) spread.push(Math.round(raw * 2 ** 40) / 2 ** 40);
  }
  for (let i = 0; i + 1 < spread.length; i += 2) pairs.push([spread[i], spread[i + 1]]);

  const lines = [];
  for (const [a, b] of pairs) {
    for (const [l, r] of [[a, b], [b, a]]) {
      lines.push(`print min(${expr(l)}, ${expr(r)})`);
      lines.push(`print max(${expr(l)}, ${expr(r)})`);
    }
  }
  const src = `fn main {\n${lines.map((l) => `  ${l}`).join('\n')}\n}\n`;
  const want = runInterpreter('corpus', src);
  assert.equal(want.status, 0, `the interpreter must run the corpus: ${want.stderr}`);
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  const wantLines = values(want.stdout).trimEnd().split('\n');
  assert.equal(wantLines.length, lines.length, 'one line per call');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'corpus', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    const gotLines = values(got.stdout).trimEnd().split('\n');
    assert.equal(gotLines.length, wantLines.length, `${backend}: a different number of lines`);
    for (let i = 0; i < wantLines.length; i += 1) {
      assert.equal(gotLines[i], wantLines[i], `${backend}: line ${i + 1} (${lines[i]})`);
    }
  }
});

test('min/max: the rule is pinned — NaN propagates, −0 is below +0', () => {
  // The table from the header, as literal expectations: a change of rule has to
  // move this list instead of agreeing on both sides.
  const cases = [
    ['print min(0.0 / 0.0, 1.0)', 'NaN'],
    ['print min(1.0, 0.0 / 0.0)', 'NaN'],
    ['print max(0.0 / 0.0, 1.0)', 'NaN'],
    ['print max(1.0, 0.0 / 0.0)', 'NaN'],
    ['print min(0.0 / 0.0, 0.0 / 0.0)', 'NaN'],
    ['print min(0.0, 0.0 * (0.0 - 1.0))', '-0'],
    ['print min(0.0 * (0.0 - 1.0), 0.0)', '-0'],
    ['print max(0.0, 0.0 * (0.0 - 1.0))', '0'],
    ['print max(0.0 * (0.0 - 1.0), 0.0)', '0'],
    ['print min(0.0, 0.0)', '0'],
    ['print max(0.0, 0.0)', '0'],
    ['print min(1.0, 2.0)', '1'],
    ['print max(1.0, 2.0)', '2'],
    // An infinity loses to a finite number and wins over everything below it.
    ['print min(1.0 / 0.0, 2.0)', '2'],
    ['print max(0.0 - 1.0 / 0.0, 2.0)', '2'],
    ['print max(0.0 - 1.0 / 0.0, 0.0 / 0.0)', 'NaN'],
    // Nested: the rule composes, and a NaN anywhere makes the whole answer NaN.
    ['print min(min(0.0, 0.0 * (0.0 - 1.0)), 1.0)', '-0'],
    ['print max(max(1.0, 2.0), 0.0 / 0.0)', 'NaN'],
  ];
  const src = `fn main {\n${cases.map(([l]) => `  ${l}`).join('\n')}\n}\n`;
  const want = runInterpreter('pinned', src);
  assert.equal(want.status, 0, want.stderr);
  assert.deepEqual(values(want.stdout).trimEnd().split('\n'), cases.map(([, v]) => v), 'the interpreter is the rule');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'pinned', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    assert.deepEqual(values(got.stdout).trimEnd().split('\n'), cases.map(([, v]) => v), `${backend}: the pinned table`);
  }
});

test('min/max: on ints this rule does not apply, and mixed arguments promote', () => {
  // An `int` has no NaN and no `-0`, so `i64::min` is already the rule there and
  // the checker widens a mixed call to `real` before either emitter sees it.
  const src = `fn main {
  print min(3, 7)
  print max(3, 7)
  print min(0 - 3, 7)
  print max(0 - 3, 0 - 7)
  print min(1, 2.5)
  print max(1.5, 2)
}`;
  const want = runInterpreter('ints', src);
  assert.equal(want.status, 0, want.stderr);
  assert.deepEqual(values(want.stdout).trimEnd().split('\n'), ['3', '7', '-3', '-3', '1', '2']);
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'ints', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    assert.deepEqual(values(got.stdout).trimEnd().split('\n'), ['3', '7', '-3', '-3', '1', '2'], `${backend}: ints`);
  }
});
