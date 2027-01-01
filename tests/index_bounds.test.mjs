// An index outside the array is a refusal (docs/ESIR-v0.2.md §1.33).
//
// The same program — `let a: [int; 3] = [1, 2, 3]`, then `a[i]` with `i = 3` —
// was three programs:
//
//   * the interpreter reported `index 3 is out of bounds for an array of
//     length 3` and exited 1;
//   * Rust detected it and called `panic!`, so the same words arrived wrapped
//     in a panic frame (`thread 'main' panicked at …`, a source location and a
//     `note: run with RUST_BACKTRACE=1` line) with exit 101;
//   * C did not check at all: it emitted `a.v[i]`, read past the end of the
//     struct and printed whatever memory held — `0` on this machine, exit 0.
//     That is undefined behaviour, and it is the one answer of the three that
//     cannot be called an answer.
//
// The rule now: one sentence from `src/array-bounds.mjs`, on stderr, exit 1, in
// every engine — for a read (`a[i]`), a write (`a[i] = v`), a nested subscript
// (`m[i][j] = v`) and a subscript through a record field (`p.xs[i] = v`), with
// the index and the length in the sentence. Both are `int`s, and §1.28 already
// guarantees three engines spell an integer identically, so a value may appear
// here (which is why `src/contract.mjs` omits floats and this does not).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { indexBoundsMessage } from '../src/array-bounds.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-index-bounds-'));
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
  return stderr.replace(/^RuntimeError: /, '').trim();
}

test('index bounds: an index inside the array is the same value in every engine', () => {
  // Every shape a subscript takes: a read, a write, a write through two levels,
  // a write through a record field, a read through a function parameter, an
  // index advanced in a loop, and `for x in xs` (which walks by construction).
  const src = `
    record P { xs: [int; 2], k: int }
    fn at(a: [int; 3], i: int) -> int { return a[i] }
    fn main {
      let m: [[int; 2]; 3] = [[1, 2], [3, 4], [5, 6]]
      let i: int = 1
      let j: int = 1
      print m[i][j]
      m[i][j] = 9
      print m[i][j]
      let p: P = P { xs: [7, 8], k: 0 }
      p.xs[1] = 5
      print p.xs[1]
      let a: [int; 3] = [1, 2, 3]
      a[0] = a[1] + 1
      print a[0]
      print at(a, 2)
      let k: int = 0
      while k < 3 { a[k] = a[k] * 10  k = k + 1 }
      print a[0]
      print a[2]
      let total: int = 0
      for x in a { total = total + x }
      print total
    }`;
  const want = runInterpreter('in-range', src);
  assert.equal(want.status, 0, `the interpreter must run it: ${want.stderr}`);
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'in-range', src);
    assert.equal(got.status, 0, `${backend}: ${got.stderr}`);
    assert.equal(got.stdout.trimEnd(), want.stdout.trimEnd(), `${backend}: printed values`);
  }
});

test('index bounds: an index outside the array stops the program, in every engine', () => {
  // Each case is a whole program, so a record declaration can sit where the
  // language puts it, and each names the index and length its failure has to
  // report. `print 0` first, so "nothing after the refusal" is a real claim.
  const cases = [
    ['a read past the end', 3, 3, `
      fn main {
        let a: [int; 3] = [1, 2, 3]
        let i: int = 3
        print a[i]
      }`],
    ['a negative index', -1, 3, `
      fn main {
        let a: [int; 3] = [1, 2, 3]
        let i: int = 0 - 1
        print a[i]
      }`],
    ['a write past the end', 3, 3, `
      fn main {
        let a: [int; 3] = [1, 2, 3]
        let i: int = 3
        a[i] = 7
        print a[0]
      }`],
    ['a nested write past the end', 3, 3, `
      fn main {
        let m: [[int; 2]; 3] = [[1, 2], [3, 4], [5, 6]]
        let i: int = 3
        let j: int = 0
        m[i][j] = 7
        print m[0][0]
      }`],
    ['a write through a record field', 2, 2, `
      record P { xs: [int; 2], k: int }
      fn main {
        let p: P = P { xs: [7, 8], k: 0 }
        let i: int = 2
        p.xs[i] = 1
        print p.k
      }`],
    ['an index advanced in a loop', 3, 3, `
      fn main {
        let a: [int; 3] = [1, 2, 3]
        let i: int = 0
        while i < 5 { print a[i]  i = i + 1 }
      }`],
    ['an index from a parameter', 3, 3, `
      fn at(a: [int; 3], i: int) -> int { return a[i] }
      fn main {
        let a: [int; 3] = [1, 2, 3]
        print at(a, 3)
      }`],
    ['a read of an array of records', 2, 2, `
      record P { k: int }
      fn main {
        let ps: [P; 2] = [P { k: 1 }, P { k: 2 }]
        let i: int = 2
        print ps[i].k
      }`],
  ];
  for (const [what, index, length, src] of cases) {
    const slug = `refuse-${what.replace(/[^a-z0-9]+/gi, '-')}`;
    const want = runInterpreter(slug, src);
    assert.equal(want.status, 1, `${what}: the interpreter must refuse`);
    assert.equal(message(want.stderr), indexBoundsMessage(index, length), `${what}: the sentence`);
    for (const backend of BACKENDS) {
      const got = runBackend(backend, slug, src);
      assert.equal(got.status, 1, `${backend} (${what}): must refuse with exit 1, not a panic or a read past the array`);
      // Byte equality, not a match: the old Rust binary printed the same words
      // inside a panic frame (exit 101), and the old C binary printed memory
      // (exit 0). Both fail this assertion, for different reasons.
      assert.equal(message(got.stderr), indexBoundsMessage(index, length), `${backend} (${what}): the sentence`);
    }
  }
});

test('index bounds: the C backend emits the check only where the index is a value', () => {
  // A constant subscript is in range or the checker refused the program
  // (`ES0306`), so it needs no runtime test — which keeps every program that
  // only uses `a[0]` byte-identical.
  const constant = 'fn main {\n  let a: [int; 3] = [1, 2, 3]\n  print a[0] + a[1]\n}\n';
  const value = 'fn main {\n  let a: [int; 3] = [1, 2, 3]\n  let i: int = 1\n  print a[i]\n}\n';
  const constantC = emitC(parse(constant), { source: 'constant.es', resolution: 8 });
  assert.doesNotMatch(constantC, /eig_index\(/, 'a constant index needs no check');
  const valueC = emitC(parse(value), { source: 'value.es', resolution: 8 });
  assert.match(valueC, /static int64_t eig_index\(int64_t i, int64_t len\)/, 'the helper is emitted');
  assert.match(valueC, /\.v\[eig_index\(/, 'the check wraps the subscript');
});

test('index bounds: an array inside a search objective lowers, where it did not build', () => {
  // The helpers that check a subscript are emitted on demand, and the scan that
  // answered "on demand" walked transform bodies only. A search objective that
  // indexes an array literal — `minimize [9, 3, 7, 1][cfg.i]` — reached
  // `eig_index_get` in the generated Rust without it being declared there, so
  // the program did not compile at all, while C (which checks inline) ran it and
  // the interpreter had no opinion to express. The scan walks the module now.
  const src = `
    space s { i: int in [0, 3] }
    eigenstate { space s minimize [9, 3, 7, 1][cfg.i] as err strategy grid mode one }
    fn main { print 1 }`;
  const want = runInterpreter('search-objective', src);
  assert.equal(want.status, 0, `the interpreter must run it: ${want.stderr}`);
  assert.equal(want.stdout.trim().split('\n')[0], '1', 'the printed value');
  for (const backend of BACKENDS) {
    const got = runBackend(backend, 'search-objective', src);
    assert.equal(got.status, 0, `${backend}: the program must build and run: ${got.stderr}`);
    assert.match(got.stdout, /"objective":1\b/, `${backend}: the optimum is the smallest element`);
    assert.match(got.stdout, /"returned":1\b/, `${backend}: one winner`);
  }
});

test('index bounds: a constant index outside the array is a checker error', () => {
  // The boundary of the previous claim: what the checker can see, it refuses at
  // build time, so the runtime rule only covers indices that are values.
  const errors = checkProgram(parse('fn main {\n  let a: [int; 3] = [1, 2, 3]\n  print a[3]\n}\n')).errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0], /out of bounds/);
});
