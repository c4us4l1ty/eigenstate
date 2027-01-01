// An `int` is an integer (docs/ESIR-v0.2.md §1.31, issue #73).
//
// `floor`, `ceil` and `round` are the only builtins whose result the checker
// types `int`, and there were three disagreements about what that means:
//
//   * `round` was two functions. The interpreter is JavaScript, and
//     `Math.round` rounds a half toward `+inf` (`round(-0.5)` is `0`,
//     `round(-1.5)` is `-1`); the Rust backend lowered it to `f64::round`,
//     which rounds a half *away from zero* (`-1`, `-2`); the C backend refused
//     it by name.
//   * A result of `-0` was two spellings. `Math.ceil(-0.5)` and
//     `Math.round(-0.4)` are `-0`, and the interpreter printed `-0` for a value
//     whose type is `int` — while both compiled backends cast to `i64` and
//     printed `0`.
//   * An argument with no integer value was three. `floor(0.0 / 0.0)` printed
//     `NaN` in the interpreter, `0` in Rust, and — through a C cast of a NaN to
//     `int64_t`, which is undefined behaviour — `-9223372036854775808` in C. For
//     `floor(1e300)` the interpreter printed `1e300`, Rust saturated to
//     `i64::MAX`, and C again cast out of range.
//
// The rule now: the result is the nearest integer (for `round`, ties toward
// `+inf`), `int` has one zero, and a value with no `int` value is refused with
// one sentence from `src/int-range.mjs` in all three engines. C emits the rule
// rather than libm's `round`, so the last of the three is lowered everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { BACKEND_SUPPORT, backendRefusals } from '../src/esir.mjs';
import { intRangeMessage } from '../src/int-range.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-rounding-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();
const CLI = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');

/** A decimal literal that parses back to exactly this double. */
function literal(v) {
  if (Object.is(v, -0)) return '0.0 - 0.0';
  const text = String(v);
  if (/e/.test(text) || /\./.test(text)) return text;
  return `${text}.0`;
}

/** `print f(v)` for every named argument, one per line. */
function program(fn, values) {
  return `fn main {\n${values.map((v) => `  print ${fn}(${literal(v)})`).join('\n')}\n}\n`;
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

/** The interpreter prefixes a runtime failure with `RuntimeError: `; the binaries do not. */
function message(stderr) {
  return stderr.replace(/^RuntimeError: /, '');
}

/** Printed values, without any evidence record a search would append. */
function values(stdout) {
  return stdout.split('\n').filter((line) => !line.startsWith('{')).join('\n');
}

const BACKENDS = [...(rust ? ['rust'] : []), ...(cc ? ['c'] : [])];

test('rounding: floor, ceil and round print the interpreter\'s integer in every engine', () => {
  // The arguments are the ones where a rounding rule or a conversion is
  // visible: both halves at both signs, the two neighbours of a half, the
  // values where `floor(x + 0.5)` is not `Math.round` (0.49999999999999994),
  // both zeroes, subnormals, the exact-integer ceiling of a double (2^53), the
  // widest int still printed identically as a double and as an i64 (2^62), and
  // a seeded spread over ±2^53.
  const args = [
    0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 3.5, -3.5,
    0.49999999999999994, 0.5000000000000001, -0.49999999999999994, -0.5000000000000001,
    0, -0, 0.0 - 0.0, 1e-300, -1e-300, 5e-324, -5e-324,
    0.4, -0.4, 0.6, -0.6, 2.0, -2.0, 1 / 3, -1 / 3,
    // The edge of the language's int range on both sides of both boundaries.
    9007199254740991, -9007199254740991, 9007199254740990.5, -9007199254740990.5,
    2 ** 52, -(2 ** 52), 2 ** 52 + 0.5, -(2 ** 52) - 0.5, 1e15, -1e15,
  ];
  let state = 0x20261231n;
  const buffer = Buffer.alloc(8);
  for (let i = 0; i < 400; i += 1) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    buffer.writeBigUInt64LE(state, 0);
    const raw = buffer.readDoubleLE(0);
    // Scaled so every result is an int the language has; the scale can overflow
    // a large raw value, so the scaled value is what has to be finite.
    for (const scaled of [raw * 2 ** 42, raw * 2 ** -42]) {
      if (Number.isFinite(scaled) && Math.abs(scaled) <= 9007199254740991) args.push(scaled);
    }
  }

  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  for (const fn of ['floor', 'ceil', 'round']) {
    const src = program(fn, args);
    const want = runInterpreter(`round-${fn}`, src);
    assert.equal(want.status, 0, `${fn}: the interpreter must accept the corpus: ${want.stderr}`);
    for (const backend of BACKENDS) {
      const got = runBackend(backend, `round-${fn}`, src);
      assert.equal(got.status, 0, `${backend} ${fn}: ${got.stderr}`);
      const gotLines = values(got.stdout).trimEnd().split('\n');
      const wantLines = values(want.stdout).trimEnd().split('\n');
      assert.equal(gotLines.length, wantLines.length, `${backend} ${fn}: a different number of lines`);
      for (let i = 0; i < args.length; i += 1) {
        assert.equal(gotLines[i], wantLines[i],
          `${backend} ${fn}(${args[i]}): printed ${gotLines[i]}, interpreter printed ${wantLines[i]}`);
      }
    }
  }
});

test('rounding: the rule is pinned, ties toward +inf and one zero', () => {
  // A corpus can only compare engines with each other; this states the values, so
  // a change of rule has to move this table rather than agree on both sides.
  const expected = [
    ['round', -0.5, '0'], ['round', -1.5, '-1'], ['round', -2.5, '-2'],
    ['round', 0.5, '1'], ['round', 1.5, '2'], ['round', 2.5, '3'],
    ['round', 0.49999999999999994, '0'], ['round', -0.49999999999999994, '0'],
    ['round', -0.4, '0'], ['round', 0.0 - 0.0, '0'],
    ['floor', -0.5, '-1'], ['floor', 0.0 - 0.0, '0'], ['floor', 2.5, '2'],
    ['ceil', -0.5, '0'], ['ceil', 2.5, '3'], ['ceil', 0.0 - 0.0, '0'],
    // The widest int the language has: 2^53 - 1 is the last value an `int` can
    // take, and it is the last one whose digits a double and an `i64` agree on.
    ['floor', 9007199254740991, '9007199254740991'],
    ['round', -9007199254740991, '-9007199254740991'],
    // 2^52 - 0.5 is the last half a double can hold (above 2^52 the spacing is
    // 1, then 2), so it is where the tie rule and the range meet.
    ['ceil', 4503599627370495.5, '4503599627370496'],
    ['round', 4503599627370495.5, '4503599627370496'],
    ['round', -4503599627370495.5, '-4503599627370495'],
  ];
  const src = `fn main {\n${expected.map(([fn, v]) => `  print ${fn}(${literal(v)})`).join('\n')}\n}\n`;
  const want = expected.map(([, , text]) => text);
  const interp = runInterpreter('round-pinned', src);
  assert.equal(interp.status, 0, interp.stderr);
  assert.deepEqual(values(interp.stdout).trimEnd().split('\n'), want, 'the interpreter is the reference');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'round-pinned', src);
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(values(got.stdout).trimEnd().split('\n'), want, `${backend}: the pinned rule`);
  }
});

test('rounding: a value with no int value is refused with one sentence, everywhere', () => {
  // NaN and anything outside ±(2^63 - 1). The interpreter's numbers are doubles,
  // Rust's `as i64` saturates and C's cast is undefined behaviour, so the only
  // answer that is the same in three engines is to refuse — and the sentence has
  // to come from one owner (`src/int-range.mjs`), or the engines drift.
  const cases = [
    ['floor', '0.0 / 0.0', 'nan'],
    ['ceil', '0.0 / 0.0', 'nan'],
    ['round', '0.0 / 0.0', 'nan'],
    ['floor', '1e300', 'range'],
    ['round', '1e300', 'range'],
    ['ceil', '0.0 - 1e300', 'range'],
    ['floor', '9007199254740992.0', 'range'],
    ['round', '0.0 - 9007199254740993.0', 'range'],
    ['ceil', '1e18', 'range'],
    ['ceil', '1.0 / 0.0', 'range'],
    ['floor', '0.0 - 1.0 / 0.0', 'range'],
  ];
  for (const [fn, arg, reason] of cases) {
    const src = `fn main {\n  print 0\n  print ${fn}(${arg})\n  print 1\n}\n`;
    const want = runInterpreter(`refuse-${fn}`, src);
    assert.equal(want.status, 1, `${fn}(${arg}): the interpreter must refuse`);
    assert.equal(message(want.stderr).trim(), intRangeMessage(fn, reason), `${fn}(${arg}): the sentence`);
    assert.equal(values(want.stdout), '0\n', `${fn}(${arg}): nothing after the refusal`);
    for (const backend of BACKENDS) {
      const got = runBackend(backend, `refuse-${fn}`, src);
      assert.equal(got.status, 1, `${backend} ${fn}(${arg}): must refuse`);
      assert.equal(message(got.stderr).trim(), intRangeMessage(fn, reason), `${backend} ${fn}(${arg}): the sentence`);
      assert.equal(values(got.stdout), '0\n', `${backend} ${fn}(${arg}): nothing after the refusal`);
    }
  }
});

test('rounding: the C backend lowers round now, and says so', () => {
  // The falsifier for the last of the three: `round` was in C's refusal table
  // with "the C backend lowers floor and ceil only", so a program calling it
  // compiled on two engines and not the third.
  const spec = BACKEND_SUPPORT.c;
  assert.ok(!Object.hasOwn(spec.refusedBuiltins, 'round'), 'round is not refused in C any more');
  assert.deepEqual(Object.keys(spec.refusedBuiltins), ['push'], 'push is the only refused builtin');
  const src = 'fn main { print round(2.5) print floor(2.5) print ceil(2.5) }';
  assert.deepEqual(backendRefusals(parse(src), 'c'), [], 'a program using all three is not refused');
});
