// Integer arithmetic cannot leave the int range (docs/ESIR-v0.2.md §1.32).
//
// §1.31 fixed what a *conversion* does at the edge of an `int`: it is exact in
// ±(2^53 − 1), and a value past that has no int value, so all three engines
// refuse it. Arithmetic was the other half, and it was three programs:
//
//   `print 4000000000 * 4000000000`
//
//   * the interpreter printed `16000000000000000000` — a double past 2^53,
//     which is not an `int` at all;
//   * Rust refused to *compile* the program (`error: this arithmetic operation
//     will overflow`), so a program that runs on two engines does not build on
//     the third;
//   * C printed `-2446744073709551616`, the wrapped i64.
//
// The rule now is the conversion rule, in one sentence: `+`, `-` and `*` on
// `int` operands whose result is past ±(2^53 − 1) stop the program with
// `int arithmetic: '*' produced a value outside the int range ±(2^53 - 1)`
// (src/int-range.mjs), in every engine. The bound is tested in double precision
// in both emitters — an in-range exact result is representable, an out-of-range
// one rounds to at least 2^53 — so the check cannot miss and cannot fire
// falsely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { intArithmeticMessage, intModuloMessage } from '../src/int-range.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-int-arith-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();
const CLI = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');
const BACKENDS = [...(rust ? ['rust'] : []), ...(cc ? ['c'] : [])];

function runInterpreter(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  const out = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

function build(backend, name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: the checker must accept it`);
  const options = { source: `${name}.es`, resolution: 8 };
  return backend === 'rust'
    ? compileNative(compileRust(ast, options), { out: join(work, `${name}-r`) }).binary
    : compileC(emitC(ast, options), { out: join(work, `${name}-c`) }).binary;
}

function runBackend(backend, name, src) {
  const out = spawnSync(build(backend, name, src), [], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

/** The interpreter prefixes a runtime failure with `RuntimeError: `; the binaries do not. */
function message(stderr) {
  return stderr.replace(/^RuntimeError: /, '').trim();
}

function values(stdout) {
  return stdout.split('\n').filter((line) => !line.startsWith('{')).join('\n');
}

test('int arithmetic: a result inside the range is the same integer in every engine', () => {
  // The edges are the point: 2^53 - 1 is the widest int, `94906265 * 94906265`
  // is the largest square that stays inside, `9007199254740990 + 1` lands
  // exactly on the edge, and the mixed `int`/`real` and `%` / `/` forms must
  // keep working (they are not this rule's business).
  const lines = [
    'print 3 * 4 + 2',
    'print 94906265 * 94906265',
    'print 9007199254740990 + 1',
    'print 9007199254740991 - 9007199254740991',
    'print 9007199254740991 * 1',
    'print 0 - 9007199254740991',
    'print 9007199254740991 % 7',
    'print 10 / 4',
    'print 7 * 6 - 11 * 3',
    'let n: int = 4000000000',
    'let m: int = 2000000',
    'print n * m',
    'print n - m * 2',
  ];
  const src = `fn main {\n${lines.map((l) => `  ${l}`).join('\n')}\n}\n`;
  const want = runInterpreter('in-range', src);
  assert.equal(want.status, 0, `the interpreter must run it: ${want.stderr}`);
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'in-range', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    assert.equal(values(got.stdout), values(want.stdout), `${backend}: printed values`);
  }
});

test('int arithmetic: a result outside the range stops the program, in every engine', () => {
  // Literal overflow (which rustc used to reject at compile time), and the same
  // arithmetic through variables and a loop, so the claim is not about folding.
  const cases = [
    ['a literal product', 'print 4000000000 * 4000000000', '*'],
    ['a literal sum', 'print 9007199254740991 + 2', '+'],
    ['a literal difference', 'print 0 - 9007199254740991 - 2', '-'],
    ['a negated product', 'print (0 - 9007199254740991) * 2', '*'],
    ['a product of variables', 'let a: int = 4000000000\n  let b: int = 4000000000\n  print a * b', '*'],
    ['a sum inside a loop', 'let s: int = 9007199254740900\n  let i: int = 0\n  while i < 3 { s = s + 100000 i = i + 1 }\n  print s', '+'],
    ['an edge one past the range', 'print 9007199254740991 + 1', '+'],
  ];
  for (const [what, body, op] of cases) {
    const src = `fn main {\n  ${body}\n}\n`;
    const slug = `refuse-${what.replace(/[^a-z0-9]+/gi, '-')}`;
    const want = runInterpreter(slug, src);
    assert.equal(want.status, 1, `${what}: the interpreter must refuse`);
    assert.equal(message(want.stderr), intArithmeticMessage(op), `${what}: the sentence`);
    for (const backend of BACKENDS) {
      const got = runBackend(backend, slug, src);
      assert.equal(got.status, 1, `${backend} (${what}): must refuse`);
      assert.equal(message(got.stderr), intArithmeticMessage(op), `${backend} (${what}): the sentence`);
    }
  }
});

test('int arithmetic: the refused program compiles, where it used to not', () => {
  // The falsifier for the Rust half: `4000000000 * 4000000000` was not a
  // runtime divergence there, it was `error: this arithmetic operation will
  // overflow` from rustc — so the program did not build at all. The emitted
  // arithmetic is a checked call now, so the build succeeds and the program
  // stops at the same place the other two do.
  assert.ok(rust, 'rustc is needed to state this claim');
  const src = 'fn main {\n  print 4000000000 * 4000000000\n}\n';
  const built = build('rust', 'compiles-now', src);
  assert.ok(built, 'the program must compile');
  const out = spawnSync(built, [], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.equal(message(out.stderr), intArithmeticMessage('*'));
});

test('int arithmetic: a zero divisor that is a value fails the same way in every engine', () => {
  // The checker refuses a literal zero divisor (`ES0301`), so `% 0` reaches the
  // engines only as a value — and there it had three fates: the interpreter
  // reported `integer modulo by zero`, Rust panicked (the same words inside a
  // panic frame, exit 101) and C raised `SIGFPE`, printing nothing at all
  // (docs/ESIR-v0.2.md §1.32). A failure is a sentence, not a signal.
  const src = 'fn main {\n  print 1\n  let d: int = 0\n  print 5 % d\n}\n';
  const want = runInterpreter('modzero', src);
  assert.equal(want.status, 1, 'the interpreter must refuse');
  assert.equal(values(want.stdout).trim(), '1', 'nothing after the refusal');
  assert.equal(message(want.stderr), intModuloMessage(), 'the sentence');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'modzero', src);
    assert.equal(got.status, 1, `${backend}: must refuse`);
    assert.equal(values(got.stdout).trim(), '1', `${backend}: nothing after the refusal`);
    assert.equal(message(got.stderr), intModuloMessage(), `${backend}: the sentence`);
  }
});

test('int arithmetic: a literal zero divisor is a checker error, not a runtime one', () => {
  // The boundary of the claim above: what the checker can see, it refuses at
  // build time, in every engine, so the runtime rule only covers values.
  const errors = checkProgram(parse('fn main { print 5 % 0 }')).errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0], /divisor is zero/);
});

test('int arithmetic: an in-range result inside a search is unchanged', () => {
  // The check sits in the expression emitter, which the search paths share: a
  // grid objective that does int arithmetic must still agree with the
  // interpreter, record and all.
  const src = `
    space s { n: int in [0, 6] }
    eigenstate { space s minimize (cfg.n * cfg.n - 12) * (cfg.n * cfg.n - 12) as err strategy grid mode one }
    fn main { print 6 * 7 }`;
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  const want = runInterpreter('search', src);
  assert.equal(want.status, 0, want.stderr);
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'search', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    // The printed value, and the record with the one field whose job is to differ.
    assert.equal(values(got.stdout), values(want.stdout), `${backend}: printed values`);
    const rec = got.stdout.split('\n').find((l) => l.startsWith('{'));
    assert.ok(rec, `${backend}: a record`);
    assert.match(rec, /"objective":9\b/, `${backend}: the optimum is still found`);
  }
});
