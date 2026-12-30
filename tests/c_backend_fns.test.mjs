// C backend function lowering: fn declarations, statements, fixed-size
// arrays as value structs, and a user `main` — the subset the Rust backend
// has always lowered and the C backend used to refuse wholesale ("fn
// declarations (the C backend has no statement emitter)"). Each program's
// C binary record must reproduce the interpreter's (the conformance kit's
// `shared` projection). Records lower since the record slice (parity cases
// in tests/c_backend_records.test.mjs); memoized functions since the memo
// slice (parity + hit/miss-line cases at the end of this file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { backendRefusals } from '../src/esir.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-c-fns-'));
const cc = detectCc();
const SKIP = !cc && 'no C compiler found';

function shared(rec) {
  const first = rec.eigenstates?.[0];
  return {
    space: rec.space,
    total: rec.total,
    considered: rec.considered,
    admissible: rec.admissible,
    returned: rec.returned,
    mode: rec.mode,
    strategy: rec.strategy,
    configs: (rec.eigenstates || []).map((e) => e.config),
    objectives: (rec.eigenstates || []).map((e) => e.objectives),
    constraint_results: first
      ? (first.constraint_results ?? first.evidence?.constraint_results)
      : null,
  };
}

async function assertParity(name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: program must check clean`);
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, [], `${name}: interpreter must accept it`);
  const built = buildC(compileC(parse(src), { resolution: 8 }), { out: join(workDir, name) });
  const stdout = execFileSync(built.binary, { encoding: 'utf8' });
  const rec = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l)).find((r) => r.space);
  assert.ok(rec, `${name}: C binary emitted no search record`);
  assert.deepEqual(shared(rec), shared(report.eigenstates[0]), `${name}: C record must reproduce the interpreter's`);
  return stdout;
}

test('c fns: recursion, if and early return', { skip: SKIP }, async () => {
  await assertParity('fact', `
    fn fact(n: int) -> int {
        if n <= 1 { return 1 }
        return n * fact(n - 1)
    }
    space s { n: int in [0, 6] }
    eigenstate { space s minimize fact(cfg.n) as f strategy grid mode one }`);
});

test('c fns: arrays by value, index assignment and indexing', { skip: SKIP }, async () => {
  await assertParity('arrays', `
    fn bump(a: [int; 4], k: int) -> [int; 4] {
        let out: [int; 4] = a
        out[0] = out[0] + k
        out[3] = out[3] * 2
        return out
    }
    fn total(a: [int; 4]) -> int {
        let s: int = 0
        let i: int = 0
        while i < 4 {
            s = s + a[i]
            i = i + 1
        }
        return s
    }
    space s { k: int in [0, 3] }
    eigenstate { space s minimize total(bump([1, 2, 3, 4], cfg.k)) as t strategy grid mode one }`);
});

test('c fns: for ranges ascend and descend (inclusive)', { skip: SKIP }, async () => {
  await assertParity('forloops', `
    fn sum_range(lo: int, hi: int) -> int {
        let s: int = 0
        for i in lo..hi { s = s + i }
        return s
    }
    fn sum_down(hi: int, lo: int) -> int {
        let s: int = 0
        for i in hi..lo { s = s + i }
        return s
    }
    space s { n: int in [0, 5] }
    eigenstate { space s minimize sum_range(1, cfg.n) + sum_down(5, 1) as t strategy grid mode one }`);
});

test('c fns: let shadowing evaluates the initializer against the outer binding', { skip: SKIP }, async () => {
  await assertParity('shadow', `
    fn shadow(x: int) -> int {
        let x: int = x + 1
        if x > 2 {
            let x: int = x * 10
            return x
        }
        return x
    }
    space s { n: int in [0, 4] }
    eigenstate { space s minimize shadow(cfg.n) as v strategy grid mode one }`);
});

test('c fns: enum parameters compare as strings', { skip: SKIP }, async () => {
  await assertParity('enums', `
    space s { flavor: enum { fast, exact } x: real in [0.0, 1.0] }
    fn cost_of(f: flavor, x: real) -> real {
        if f == exact { return x * 2.0 }
        return x
    }
    eigenstate { space s minimize cost_of(cfg.flavor, cfg.x) as c strategy grid mode one }`);
});

test('c fns: a user main prints (string/int/real/bool) before the searches', { skip: SKIP }, async () => {
  const stdout = await assertParity('mainprints', `
    fn main {
        print "hello"
        print 42
        print 1.5
        print true
    }
    space s { x: int in [0, 2] }
    eigenstate { space s minimize cfg.x as v strategy grid mode one }`);
  const lines = stdout.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['hello', '42', '1.5', 'true'],
    'main output formats must match the interpreter/Rust spellings');
  assert.ok(lines[4].startsWith('{'), 'the search record follows main, as in the Rust backend');
});

test('c fns: records and memoized functions lower (no refusal)', () => {
  const rec = `
    record point { x: real y: real }
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x as err strategy grid mode one }`;
  assert.deepEqual(backendRefusals(parse(rec), 'c'), [],
    'record declarations lower in the C backend (value structs)');

  const memo = `
    @derive Memo
    fn sq(a: real) -> real { return a * a }
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize sq(cfg.x) as e strategy grid mode one }`;
  assert.deepEqual(backendRefusals(parse(memo), 'c'), [],
    'memoized functions lower in the C backend (wrapper caches)');
  assert.deepEqual(backendRefusals(parse(memo), 'native'), [],
    'the native backend lowers the same program');
});

async function assertMemoLine(name, src, stdout) {
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, [], `${name}: interpreter must accept it`);
  const line = stdout.split('\n').find((l) => l.startsWith('{"memo":'));
  assert.ok(line, `${name}: C binary emitted no memo stats line`);
  assert.deepEqual(JSON.parse(line).memo, report.memo.functions,
    `${name}: memo hit/miss counts must match the interpreter's`);
}

test('c fns: @derive Memo recursion caches through the wrapper', { skip: SKIP }, async () => {
  const src = `
    @derive Memo
    fn fib(n: int) -> int {
        if n < 2 { return n }
        return fib(n - 1) + fib(n - 2)
    }
    space s { k: int in [0, 6] }
    eigenstate { space s minimize fib(cfg.k) + fib(cfg.k) as v strategy grid mode one }`;
  const stdout = await assertParity('fib', src);
  await assertMemoLine('fib', src, stdout);
});

test('c fns: @derive Memo keys record parameters by value', { skip: SKIP }, async () => {
  const src = `
    record Point { x: real, y: real }
    @derive Memo
    fn pnorm(p: Point) -> real { return p.x * p.x + p.y * p.y }
    space s { k: int in [0, 3] }
    eigenstate { space s minimize pnorm(Point { x: 1.0, y: 2.0 }) + pnorm(Point { x: 1.0, y: 2.0 }) + cfg.k as v strategy grid mode one }`;
  const stdout = await assertParity('recmemo', src);
  await assertMemoLine('recmemo', src, stdout);
});

test('c fns: @derive Memo zero-argument functions cache', { skip: SKIP }, async () => {
  const src = `
    @derive Memo
    fn base_case() -> int { return 40 }
    space s { k: int in [0, 3] }
    eigenstate { space s minimize base_case() + base_case() + cfg.k as v strategy grid mode one }`;
  const stdout = await assertParity('zeromemo', src);
  await assertMemoLine('zeromemo', src, stdout);
});

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});
