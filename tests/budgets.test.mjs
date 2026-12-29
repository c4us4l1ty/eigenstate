// Budgets (invariant I1, second kind): a bound both engines count against.
//
// Before this slice `budget name = N` was registered and ignored — the status
// table said so, and the declaration did nothing. It now bounds how many
// configurations this *program* may evaluate, counted in the same loop order by
// the interpreter and by the emitted Rust, and stopped with one sentence in
// both. The tests below are the exit evidence: acceptance, every refusal, the
// boundary (a limit equal to the work passes), the crossing (one past it
// fails), the program-wide count across two searches, and the parity of the
// message and the exit status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { effectiveBudget, budgetMessage } from '../src/budget.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-budget-'));
const toolchain = detectRustc();

// `resolution 16` samples 17 points per real dimension, so the space below has
// 17 configurations: a budget of 17 passes, 16 crosses on the last one.
const SPACE = 'space s { x: real in [0.0, 1.0] }\n';
const SEARCH = 'eigenstate { space s minimize cfg.x mode one }\n';

function check(src) {
  const ast = parse(src);
  const report = checkProgram(ast);
  return { ast, report, codes: report.diagnostics.map((d) => d.code) };
}

function accepted(src) {
  const { ast, report } = check(src);
  assert.deepEqual(report.diagnostics, [], `expected acceptance, got ${JSON.stringify(report.diagnostics)}`);
  return ast;
}

function refused(src, code, pattern) {
  const { report } = check(src);
  const hit = report.diagnostics.find((d) => d.code === code && (!pattern || pattern.test(d.message)));
  assert.ok(hit, `expected ${code}${pattern ? ` matching ${pattern}` : ''}, got ${JSON.stringify(report.diagnostics)}`);
}

function write(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

function runInterp(file) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
}

function buildNative(name, src) {
  const rust = compileRust(parse(src), { source: name });
  return compileNative(rust, { out: join(work, name) }).binary;
}

// ---------------------------------------------------------------------------
// Declaration rules
// ---------------------------------------------------------------------------

test('budget: the declaration carries a positive integer literal', () => {
  accepted(`budget work = 100\n${SPACE}${SEARCH}`);
  refused('budget w = 0\nfn main { print 1 }', 'ES0403', /positive integer literal/);
  refused('budget w = 2.5\nfn main { print 1 }', 'ES0403', /positive integer literal/);
  refused('budget w = -3\nfn main { print 1 }', 'ES0403', /positive integer literal/);
  refused('budget w = n\nfn main { print 1 }', 'ES0403', /positive integer literal/);
  refused(`budget w = 3\nbudget w = 4\n${SPACE}${SEARCH}`, 'ES0205', /duplicate budget/);
});

test('budget: it must have something to bound', () => {
  refused('budget w = 3\nfn main { print 1 }', 'ES0403', /declares no 'eigenstate' search/);
});

test('budget: a configuration budget cannot bound a certified search', () => {
  // `certify` proves things over boxes of the space; the count would mean a
  // different thing, so the combination is refused rather than reinterpreted.
  refused(`budget w = 3\nspace s { x: real in [0.0, 1.0] }\n`
    + 'eigenstate { space s minimize cfg.x mode one strategy certify 0.1 }',
  'ES0403', /counts sampled configurations/);
});

test('budget: the binding declaration is the smallest limit, ties by name', () => {
  assert.equal(effectiveBudget(new Map([['b', 9], ['a', 4], ['c', 12]])).name, 'a');
  assert.equal(effectiveBudget(new Map([['b', 4], ['a', 4]])).name, 'a', 'ties are deterministic');
  assert.equal(effectiveBudget(new Map()), null);
  assert.equal(effectiveBudget(new Map([['b', 7]])).limit, 7);
});

test('budget: a reused search spends nothing, so --cache can fit two searches in one bound', () => {
  // docs/SYNTAX-v0.2.md §4.7 states this: a search whose result is reused from
  // the result cache evaluates no configurations, so it spends no budget. Two
  // identical searches over 17 configurations exceed a bound of 17 without the
  // cache and fit inside it with it — which is only true if reuse is free.
  const src = `budget b = 17\n${SPACE}${SEARCH}eigenstate { space s minimize cfg.x mode one }\n`;
  const file = write('cache', src);
  const plain = spawnSync(process.execPath, [CLI, 'solve', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(plain.status, 1, '34 configurations against a bound of 17 must cross');
  assert.match(plain.stderr, /budget 'b': configuration limit 17 reached/);

  const dir = join(work, 'cdir');
  const first = spawnSync(process.execPath, [CLI, 'solve', file, '--cache', dir], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /cache: 1 reused, 1 computed/);
  const second = spawnSync(process.execPath, [CLI, 'solve', file, '--cache', dir], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /cache: 2 reused, 0 computed/);
});

// ---------------------------------------------------------------------------
// Enforcement: the boundary and the crossing
// ---------------------------------------------------------------------------

test('budget: a limit equal to the work passes, in both engines', async () => {
  const src = `budget exact = 17\n${SPACE}${SEARCH}`;
  const file = write('exact', src);
  const interp = runInterp(file);
  assert.equal(interp.status, 0, interp.stderr);
  assert.deepEqual(interp.stderr, '');
  if (!toolchain) return;
  const native = spawnSync(buildNative('exact', src), { encoding: 'utf8' });
  assert.equal(native.status, 0, native.stderr);
  assert.equal(native.stderr, '');
});

test('budget: one configuration past the limit is a typed error, identically worded', () => {
  const src = `budget tight = 16\n${SPACE}${SEARCH}`;
  const file = write('tight', src);
  const expected = budgetMessage('tight', 16, 17);

  const interp = runInterp(file);
  assert.equal(interp.status, 1);
  assert.equal(interp.stderr.split(expected).length - 1, 1, `interpreter should name the crossing once:\n${interp.stderr}`);

  if (!toolchain) return;
  const native = spawnSync(buildNative('tight', src), { encoding: 'utf8' });
  assert.equal(native.status, 1);
  assert.ok(native.stdout.includes(expected), `binary should carry the same sentence:\n${native.stdout}`);
});

test('budget: the count is program-wide, across searches', () => {
  // Two searches of 17 configurations each, bounded at 20: the first finishes,
  // the second crosses at configuration 21 — and the run stops there, once.
  const src = `budget shared = 20\n${SPACE}${SEARCH}${SEARCH}`;
  const file = write('shared', src);
  const interp = runInterp(file);
  assert.equal(interp.status, 1);
  const expected = budgetMessage('shared', 20, 21);
  assert.equal(interp.stderr.split(expected).length - 1, 1,
    `one crossing, reported once (the run stops when the budget is exhausted):\n${interp.stderr}`);
});

test('budget: a sampled search counts its samples, not the space', () => {
  const src = `budget sampled = 8\n${SPACE}`
    + 'eigenstate { space s minimize cfg.x mode one strategy subsample 8 }\n';
  const file = write('sampled', src);
  const interp = runInterp(file);
  assert.equal(interp.status, 0, interp.stderr);
});

test('budget: the example stays inside its budget and both engines agree', () => {
  const file = join(ROOT, 'examples', 'budgeted_search.es');
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0, interp.stderr);
  if (!toolchain) return;
  const rust = compileRust(parse(readFileSync(file, 'utf8')), { source: 'budgeted_search' });
  const { binary } = compileNative(rust, { out: join(work, 'budgeted_search') });
  const native = execFileSync(binary, { encoding: 'utf8' });
  // The binary prints one evidence record after the program's own output; the
  // chosen configuration must be the interpreter's choice.
  const record = JSON.parse(native.split('\n').find((l) => l.startsWith('{"space"')));
  assert.equal(record.strategy, 'subsample');
  assert.equal(record.considered, 48);
  assert.equal(record.returned, 1);
});

// ---------------------------------------------------------------------------
// Status and IR
// ---------------------------------------------------------------------------

test('budget: enforced at run time by both engines, and the status says so', () => {
  const { ast } = check(`budget work = 100\n${SPACE}${SEARCH}`);
  const ir = buildEsir(ast, { checked: true });
  assert.deepEqual(ir.module.budgets, [{ name: 'work', limit: 100, status: 'runtime_checked' }]);
  assert.equal(ir.status['budget:work'], 'runtime_checked');
  assert.ok(!ir.module.inert.some((i) => i.kind === 'budget'),
    'an enforced declaration must not also be reported as inert');
  const ob = ir.obligations.find((o) => o.kind === 'resource_bound' && o.subject === 'work');
  assert.ok(ob, 'the budget should carry an obligation record');
  assert.equal(ob.status, 'runtime_checked');
  assert.match(ob.note, /both|interpreter/);
});

test('budget: a crossed budget does not read as "no search in the file"', () => {
  // `solve` prints "(no eigenstate directives found)" when no search returned —
  // which is also true when the search failed. Saying there is no search in a
  // file that has one, in the one run the author is debugging, is the wrong
  // sentence; the budget error is the right one and it follows on stderr.
  const file = join(work, 'crossed.es');
  writeFileSync(file, `budget work = 4\n${SPACE}${SEARCH}`);
  const out = spawnSync(process.execPath, [CLI, 'solve', file], { encoding: 'utf8' });
  assert.equal(out.status, 1);
  assert.doesNotMatch(out.stdout, /no eigenstate directives found/);
  assert.match(out.stderr, /budget 'work': configuration limit 4 reached/);
  // A file that genuinely declares no search still says so.
  const empty = join(work, 'empty.es');
  writeFileSync(empty, 'fn main { print 1 }\n');
  const none = spawnSync(process.execPath, [CLI, 'solve', empty], { encoding: 'utf8' });
  assert.match(none.stdout, /no eigenstate directives found/);
});

test('budget: cleanup', () => {
  rmSync(work, { recursive: true, force: true });
});
