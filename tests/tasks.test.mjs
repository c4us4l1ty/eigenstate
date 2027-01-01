// `task` in C: the last declaration kind the C backend refused (docs/ESIR-v0.2.md
// §1.30).
//
// The refusal said "task declarations (the C backend has no task scheduler)",
// and that was never the reason. A `task` in this language carries no
// concurrency semantics — docs/SYNTAX-v0.2.md says so, the checker binds it in
// the same branch as a `fn` (`src/check.mjs`, `heldInside` and the body walk),
// the interpreter runs it as a function, and the Rust backend has lowered it as
// a plain sequential function since the first native slice. Both kinds reach the
// emitters as `module.transforms`, so the C emitter never branched on the
// distinction either: the row in `BACKEND_SUPPORT` was the whole divergence, and
// the same program was admissible on two engines and inadmissible on the third.
//
// What this file claims is the same program's *behaviour* on all three engines,
// for a task in every position it can appear in: called from `main`, called from
// another task, recursive, taking and returning records and arrays, `@derive
// Memo`, under a `contract`, with a `requires [capability]` list, printing from
// a `void` body, and called from an eigenstate objective and constraint.
//
// What it does not claim: that a task runs concurrently with anything (nothing
// in this repository does — `race` and `par` are refused by name in both
// compiled backends), or that a task's declaration form changes its code
// generation (it does not, deliberately: a task is a function).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { BACKEND_SUPPORT, backendRefusals, buildEsir } from '../src/esir.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-tasks-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();
const CLI = join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs');

const PROGRAMS = {
  'called from main': `
    task add(a: int, b: int) -> int { return a + b }
    fn main {
        print add(2, 3)
        print add(-7, 7)
    }`,
  'calling another task': `
    task twice(n: int) -> int { return n * 2 }
    task four_times(n: int) -> int { return twice(twice(n)) }
    fn main {
        print four_times(3)
        print four_times(0)
    }`,
  'recursive, with a base case': `
    task fact(n: int) -> int {
        if n <= 1 { return 1 }
        return n * fact(n - 1)
    }
    fn main {
        print fact(5)
        print fact(10)
    }`,
  'a record parameter and a record return': `
    record Point { x: real, y: real }
    task norm2(p: Point) -> real { return p.x * p.x + p.y * p.y }
    task shift(p: Point, k: real) -> Point { return Point { x: p.x + k, y: p.y + k } }
    fn main {
        let q: Point = shift(Point { x: 1.5, y: 2.5 }, 1.0)
        print norm2(q)
        print q
    }`,
  'an array parameter and an array return': `
    task ramp(n: int) -> [real; 3] {
        let k: real = 0.0 + n
        return [k, k + 1.0, k + 2.0]
    }
    task total(xs: [real; 3]) -> real { return xs[0] + xs[1] + xs[2] }
    fn main {
        let xs: [real; 3] = ramp(2)
        print xs
        print total(xs)
        print ramp(3)[1]
    }`,
  'a void body that prints': `
    task announce(label: string) {
        print "hello"
        print len(label)
    }
    fn main {
        announce("abc")
        announce("de")
    }`,
  'a contract that holds': `
    contract non_negative for step {
        requires x >= 0.0
        ensures result >= x
    }
    task step(x: real) -> real { return x + 0.5 }
    fn main {
        print step(0.25)
        print step(4.0)
    }`,
  'a requires list': `
    capability net { connect(url) }
    task fetch(url: string) requires [net] -> int { return len(url) }
    fn main {
        print fetch("ab")
        print fetch("abcd")
    }`,
  'called from a constraint and an objective': `
    task near(x: real) -> bool { return (x - 0.5) * (x - 0.5) <= 0.1 }
    task gap(x: real) -> real { return (x - 0.5) * (x - 0.5) }
    space s { x: real in [0.0, 1.0] }
    constraint centred { near(cfg.x) }
    eigenstate {
        space s
        subject to [centred]
        minimize gap(cfg.x) as err
        strategy grid
        mode one
    }
    fn main {
        print near(0.5)
        print gap(0.75)
    }`,
  'memoized with @derive Memo': `
    @derive Memo
    task square(n: int) -> int { return n * n }
    fn main {
        print square(4)
        print square(4)
        print square(5)
    }`,
  'memoized under a contract': `
    contract positive for area {
        requires r >= 1.0
        ensures result >= 0.0
    }
    @derive Memo
    task area(r: real) -> real { return r * r }
    fn main {
        print area(2.0)
        print area(2.0)
    }`,
  'a requires that breaks': `
    @derive Memo
    task area(r: real) -> real { return r * r }
    contract positive for area {
        requires r >= 1.0
        ensures result >= 0.0
    }
    fn main {
        print area(0.5)
    }`,
  'a contract that breaks': `
    contract positive for take {
        requires x > 0.0
        ensures result > 0.0
    }
    task take(x: real) -> real { return x - 1.0 }
    fn main {
        print take(0.5)
    }`,
};

/** Write a program to the scratch directory and return its path. */
function writeProgram(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

/** Run a program on the interpreter through the CLI, capturing both streams. */
function runInterpreter(name, src) {
  const out = spawnSync(process.execPath, [CLI, 'run', writeProgram(name, src), '--quiet'], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

/** Compile and run a program on one compiled backend. */
function runBackend(backend, name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: the checker must accept it`);
  const options = { source: `${name}.es`, resolution: 8 };
  const built = backend === 'rust'
    ? compileNative(compileRust(ast, options), { out: join(work, `${name}-r`) }).binary
    : compileC(emitC(ast, options), { out: join(work, `${name}-c`) }).binary;
  const out = spawnSync(built, [], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

/**
 * The interpreter reports a runtime failure with `RuntimeError: ` in front of the
 * sentence; the binaries print the sentence. That difference is the interpreter's
 * error-reporting shape and is the same for a `fn` (it is not something this
 * slice introduces), so the comparison drops the prefix rather than the sentence.
 */
function message(stderr) {
  return stderr.replace(/^RuntimeError: /, '');
}

/** A program's printed values: every line that is not an evidence record. */
function values(stdout) {
  return stdout.split('\n').filter((line) => !line.startsWith('{')).join('\n');
}

/** A program's evidence records, with the one field whose job is to differ normalised. */
function records(stdout, backend) {
  const own = backend === 'rust' ? '"backend":"native"' : '"backend":"c"';
  return stdout.split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => line.replace(own, '"backend":"<backend>"'));
}

test('task: every engine prints the same values, for a task in every position', () => {
  assert.ok(rust && cc, 'both toolchains are needed to state this claim');
  for (const [what, src] of Object.entries(PROGRAMS)) {
    if (what === 'a contract that breaks' || what === 'a requires that breaks'
      || what.startsWith('memoized')) continue;
    const want = runInterpreter(what.replace(/[^a-z0-9]+/gi, '-'), src);
    assert.equal(want.status, 0, `${what}: the interpreter must accept it`);
    const rustRun = runBackend('rust', what.replace(/[^a-z0-9]+/gi, '-'), src);
    const cRun = runBackend('c', what.replace(/[^a-z0-9]+/gi, '-'), src);
    assert.equal(values(cRun.stdout), values(want.stdout), `c (${what}): printed values`);
    assert.equal(values(rustRun.stdout), values(want.stdout), `rust (${what}): printed values`);
    assert.equal(cRun.status, 0, `c (${what}): exit status`);
    assert.equal(cRun.stderr, '', `c (${what}): no diagnostics`);
    if (what === 'called from a constraint and an objective') {
      // The search writes a record; its numbers and its shape are the
      // interpreter's, and the two compiled backends write the same bytes.
      assert.ok(records(cRun.stdout, 'c').length > 0, 'the search must record its result');
      assert.deepEqual(records(cRun.stdout, 'c'), records(rustRun.stdout, 'rust'),
        'the two compiled backends must write the same record');
    }
  }
});

test('task: a memoized task caches the same calls in both compiled backends', () => {
  // `@derive Memo` on a task is the one place a task's own body changes shape
  // (the cache wrapper), so the evidence line it appends is compared as text
  // between the two binaries. The interpreter does not append that line — the
  // memo evidence is emitted by the compiled backends only, for a `fn` as for a
  // task — so the values are compared on all three and the line on the two.
  assert.ok(rust && cc, 'both toolchains are needed to state this claim');
  const cases = [
    // Three calls, two distinct arguments: one hit, two misses.
    ['memoized with @derive Memo', 'memo', '16\n16\n25\n', /"square":\{"hits":1,"misses":2\}/],
    // A contract *and* a cache on the same task: the contract wrapper sits
    // outermost, so a cached value still passed its clauses on the call that
    // computed it — the same ordering the Rust backend uses for a `fn`.
    ['memoized under a contract', 'memo-contract', '4\n4\n', /"area":\{"hits":1,"misses":1\}/],
  ];
  for (const [what, slug, printed, line] of cases) {
    const src = PROGRAMS[what];
    const want = runInterpreter(`task-${slug}`, src);
    assert.equal(want.status, 0, want.stderr);
    assert.equal(values(want.stdout), printed, `${what}: the interpreter's values`);
    const rustRun = runBackend('rust', `task-${slug}`, src);
    const cRun = runBackend('c', `task-${slug}`, src);
    assert.equal(values(cRun.stdout), values(want.stdout), `${what}: c printed values`);
    const cMemo = cRun.stdout.split('\n').filter((l) => l.includes('"memo"'));
    assert.equal(cMemo.length, 1, `${what}: c emits one memo evidence line`);
    assert.deepEqual(cMemo, rustRun.stdout.split('\n').filter((l) => l.includes('"memo"')),
      `${what}: the two compiled backends must count the same hits and misses`);
    assert.match(cMemo[0], line, `${what}: the cache counts the repeated call as a hit`);
  }
});

test('task: a contract on a task breaks the same way in every engine', () => {
  // A failing clause is a runtime failure: the sentence, the stream and the exit
  // status have to match, because a program's failure is part of its behaviour.
  assert.ok(rust && cc, 'both toolchains are needed to state this claim');
  // Both clause kinds: `ensures` on the value the body returned, and `requires`
  // before the call — the latter through the memo wrapper, since that is the one
  // place the C and Rust wrapper order could disagree without any value changing.
  for (const what of ['a contract that breaks', 'a requires that breaks']) {
    const src = PROGRAMS[what];
    const slug = `task-violate-${what.split(' ')[1]}`;
    const want = runInterpreter(slug, src);
    assert.equal(want.status, 1, `${what}: the interpreter must fail the run`);
    assert.equal(values(want.stdout), '', `${what}: nothing is printed before the clause is checked`);
    for (const backend of ['rust', 'c']) {
      const got = runBackend(backend, slug, src);
      assert.equal(got.status, 1, `${backend} (${what}): a broken clause is a failure`);
      assert.equal(values(got.stdout), '', `${backend} (${what}): nothing may be printed`);
      assert.equal(message(got.stderr), message(want.stderr), `${backend} (${what}): the sentence`);
    }
  }
});

test('task: the C backend\'s support record says it lowers one', () => {
  // The falsifier: before this slice `backendRefusals` answered with "task
  // declarations (the C backend has no task scheduler)" and the support matrix
  // had a `refuses` row for `Task`, so this test fails on the old tree with a
  // sentence rather than a boolean.
  const spec = BACKEND_SUPPORT.c;
  assert.ok(spec.lowersKinds.includes('Task'), 'C must declare that it lowers a task');
  assert.ok(!Object.hasOwn(spec.refusedKinds, 'Task'), 'and must not refuse it');
  assert.ok(spec.loweredSummary.includes('task'), 'the prose summary names it too');

  const src = PROGRAMS['called from main'];
  assert.deepEqual(backendRefusals(parse(src), 'c'), [], 'a task program is not refused in C');
  assert.deepEqual(backendRefusals(parse(src), 'native'), [], 'nor in the native backend');

  // The IR still says which kind the declaration was: the disposition changed,
  // the classification did not (`module.transforms[].kind`).
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { resolution: 8 });
  const kinds = ir.module.transforms.map((t) => `${t.name}:${t.kind}`).sort();
  assert.deepEqual(kinds, ['add:task', 'main:transform'], 'a task reaches the IR as a task');
});
