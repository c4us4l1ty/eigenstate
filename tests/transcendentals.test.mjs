// The transcendentals, bit for bit (docs/ESIR-v0.2.md §1.29, issue #71).
//
// `exp`, `log`, `sin` and `cos` are part of the language's observable behaviour:
// `print exp(x)` is a program's output, and an objective built from `exp` decides
// which configuration wins. The reference semantics is Node's `Math.*`, i.e.
// V8's fdlibm; the Rust backend has embedded a translation of it since §1.13
// precisely so that it does not depend on the host's maths library. The C
// backend called the host's — and glibc's `exp` is a different function that
// differs from V8's by one ulp on some arguments, which is a different program.
//
// The emitted C now carries the same algorithm (`FDLIBM_C` in
// `src/codegen/fdlibm.mjs`, a statement-by-statement translation of the Rust
// text next to it). This file is the standard it is held to: the same digits from
// three engines, on arguments chosen to walk every branch of the algorithm —
// including the six that issue #71 was filed with, and the ±400 nearest
// multiples of π/2, which are where argument reduction is hardest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-transcendental-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();
const CLI = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');

/** Deterministic pseudo-random doubles: a 64-bit LCG, so the corpus is fixed. */
function randomDoubles(count, seed) {
  let state = BigInt(seed);
  const out = [];
  while (out.length < count) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    const bits = Buffer.alloc(8);
    bits.writeBigUInt64LE(state, 0);
    const value = bits.readDoubleLE(0);
    if (Number.isFinite(value)) out.push(value);
  }
  return out;
}

/** The arguments every engine has to agree on. */
function corpus() {
  const values = [
    // The six arguments issue #71 was filed with.
    -0.47353598571375993, -2.4390185252635246, -5.9212561958890415,
    -3.808479541289794, -15.061890718994878, -13.37361424750171,
    // Domain boundaries and the values a formatter or a reduction forgets.
    0, -0, 1, -1, 0.5, -0.5, 2, 10, 1e-300, 1e300, 1e308, 5e-324,
    2.2250738585072014e-308, 1.7976931348623157e308, 1e21, 1e-7, 1e-6, 0.1,
    0.30000000000000004, 1 / 3, Math.PI / 2, Math.PI, 2 * Math.PI, -Math.PI / 2,
    709.782712893384, 710, -745.1332191019411, -746,
  ];
  // Every branch of the argument reduction lives near a multiple of π/2.
  for (let k = -400; k <= 400; k += 1) {
    values.push(k * (Math.PI / 2));
    values.push(k * (Math.PI / 2) + 1e-17 * k);
  }
  // Every exponent, so subnormals and overflow paths are both walked.
  for (let e = -1074; e <= 1023; e += 7) values.push(2 ** e);
  values.push(...randomDoubles(400, 20261231));
  return values;
}

/** A program that prints one function at every argument, one per line. */
function program(fn, values) {
  const lines = values.map((v) => `  print ${fn}(${literal(v)})`);
  return `fn main {\n${lines.join('\n')}\n}\n`;
}

/** A decimal literal that parses back to exactly this double. */
function literal(v) {
  if (Object.is(v, -0)) return '0.0 - 0.0';
  const text = String(v);
  if (/e/.test(text) || /\./.test(text)) return text;
  return `${text}.0`;
}

const VALUES = corpus();

function runInterpreter(src) {
  const file = join(work, 'program.es');
  writeFileSync(file, src);
  const out = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(out.status, 0, `interpreter failed: ${out.stderr}`);
  return out.stdout;
}

function buildBackend(backend, src, name) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: the checker must accept it`);
  if (backend === 'rust') {
    const text = compileRust(ast, { source: `${name}.es`, resolution: 8 });
    return compileNative(text, { out: join(work, name) }).binary;
  }
  const text = emitC(ast, { source: `${name}.es`, resolution: 8 });
  return compileC(text, { out: join(work, `${name}-c`) }).binary;
}

test('transcendentals: every engine prints the same digits for exp, log, sin and cos', () => {
  assert.ok(rust && cc, 'both toolchains are needed to state this claim');
  for (const fn of ['exp', 'log', 'sin', 'cos']) {
    const src = program(fn, VALUES);
    const want = runInterpreter(src).split('\n');
    for (const backend of ['rust', 'c']) {
      const binary = buildBackend(backend, src, `${fn}-${backend}`);
      const out = spawnSync(binary, [], { encoding: 'utf8' });
      assert.equal(out.status, 0, `${backend} ${fn}: ${out.stderr}`);
      const got = out.stdout.split('\n');
      assert.equal(got.length, want.length, `${backend} ${fn}: a different number of lines`);
      for (let i = 0; i < VALUES.length; i += 1) {
        assert.equal(got[i], want[i],
          `${backend} ${fn}(${VALUES[i]}): printed ${got[i]}, interpreter printed ${want[i]}`);
      }
    }
  }
});

test('transcendentals: the six arguments issue #71 was filed with now agree exactly', () => {
  // The pinned values are the point of the issue: a smoke test on exp(-1.5) and
  // exp(-4.0) agrees in every implementation, so the corpus above is what says
  // the port is the same algorithm. These are the arguments that were measured
  // wrong before it, so they are named here rather than only sampled.
  const cases = [
    [-0.47353598571375993, '0.6227961718523201'],
    [-2.4390185252635246, '0.08724643963014278'],
    [-5.9212561958890415, '0.0026818291573040874'],
    [-3.808479541289794, '0.022181879962649025'],
    [-15.061890718994878, '0.00000028754377742545267'],
    [-13.37361424750171, '0.0000015556544269830502'],
  ];
  const src = `fn main {\n${cases.map(([x]) => `  print exp(0.0 - ${String(x).replace('-', '')})`).join('\n')}\n}\n`;
  const want = cases.map(([, expected]) => expected);
  const lines = runInterpreter(src).trimEnd().split('\n');
  assert.deepEqual(lines, want, 'the interpreter is the reference for these values');
  for (const backend of ['rust', 'c']) {
    const out = spawnSync(buildBackend(backend, src, `pinned-${backend}`), [], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(out.stdout.trimEnd().split('\n'), want, `${backend}: the pinned arguments`);
  }
});

test('transcendentals: an example built on exp and sin agrees in every engine', () => {
  // `examples/structural_partition.es` is the program that surfaced #71: its
  // `reference_total()` printed 28.693593156619666 natively and
  // 28.69359315661967 in C. The whole printed output is compared, not just the
  // number that was wrong, because the same reduction is used everywhere in it.
  const file = join(import.meta.dirname, '..', 'examples', 'structural_partition.es');
  const src = readFileSync(file, 'utf8');
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0, interp.stderr);
  for (const backend of ['rust', 'c']) {
    const out = spawnSync(buildBackend(backend, src, `partition-${backend}`), [], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const withoutRecord = out.stdout.split('\n').filter((l) => !l.startsWith('{')).join('\n');
    assert.equal(withoutRecord, interp.stdout,
      `${backend}: structural_partition's printed values differ from the interpreter's`);
    assert.match(interp.stdout, /^28\.693593156619666$/m,
      'the value the issue measured is still the one this program prints');
  }
});

test('transcendentals: a program without one carries no fdlibm', () => {
  // The translation is 440 lines of C. It is emitted only for a program that
  // calls one of the four builtins, so every other program's generated C is
  // unchanged by this slice — the same rule the store prelude and the certify
  // prelude follow, stated here so a regression is a failure rather than a
  // larger binary nobody looks at.
  const plain = 'fn main { print 1 }\n';
  const ast = parse(plain);
  assert.deepEqual(checkProgram(ast).errors, []);
  const c = emitC(ast, { source: 'plain.es', resolution: 8 });
  assert.ok(!c.includes('eig_fd_exp'), 'a program without exp must not carry fdlibm');
  const uses = parse('fn main { print exp(1.0) }\n');
  assert.deepEqual(checkProgram(uses).errors, []);
  assert.ok(emitC(uses, { source: 'uses.es', resolution: 8 }).includes('eig_fd_exp'),
    'a program with exp must carry fdlibm');
});
