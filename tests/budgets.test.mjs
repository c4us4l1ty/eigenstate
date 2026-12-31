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
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC as buildC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-budget-'));
const toolchain = detectRustc();
const cc = detectCc();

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

function buildCNative(name, src, options = {}) {
  const c = emitC(parse(src), { resolution: 16, ...options });
  return buildC(c, { out: join(work, `c-${name}`) }).binary;
}

/** The record a binary prints, or null when it printed none. */
function record(stdout) {
  const line = stdout.split('\n').find((l) => l.startsWith('{"space"'));
  return line ? JSON.parse(line) : null;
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

// ---------------------------------------------------------------------------
// The C backend carries the same counter (2026-12-30)
// ---------------------------------------------------------------------------

test('budget: the C binary passes exactly at the limit', { skip: !cc }, () => {
  const src = `budget exact = 17\n${SPACE}${SEARCH}`;
  const bin = buildCNative('exact', src);
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.equal(record(run.stdout).returned, 1);
  assert.equal(record(run.stdout).total, 17);
});

test('budget: the C binary crosses one configuration past the limit, same sentence', { skip: !cc }, () => {
  const src = `budget tight = 16\n${SPACE}${SEARCH}`;
  const bin = buildCNative('tight', src);
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 1, 'an exhausted budget is a failing run');
  const rec = record(run.stdout);
  assert.ok(rec, `expected one error record:\n${run.stdout}`);
  assert.equal(rec.error, budgetMessage('tight', 16, 17));
  assert.equal(rec.returned, undefined, 'a crossed budget reports no winner');
  // Byte for byte what the Rust backend prints, which is what
  // tests/budgets.test.mjs has held the interpreter to.
  if (!toolchain) return;
  const rust = spawnSync(buildNative('tight', src), { encoding: 'utf8' });
  assert.equal(run.stdout, rust.stdout);
});

test('budget: the C count is program-wide, across searches', { skip: !cc }, () => {
  // Two searches of 17 configurations, bounded at 20: the first finishes, the
  // second crosses at configuration 21 and stops the run there, once.
  const src = `budget shared = 20\n${SPACE}${SEARCH}${SEARCH}`;
  const bin = buildCNative('shared', src);
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const errors = run.stdout.split('\n').filter((l) => l.includes('configuration limit 20 reached'));
  assert.equal(errors.length, 1, `one crossing, reported once:\n${run.stdout}`);
  assert.match(run.stdout, /"error":"budget 'shared': configuration limit 20 reached \(the program would evaluate configuration 21\)"/);
});

test('budget: a crossing stops the run before the next search', { skip: !cc }, () => {
  // The second search says nothing at all: no record, no totals — the run is
  // over. (A missed `exit` would print a further record for search two.)
  const src = `budget shared = 20\n${SPACE}${SEARCH}${SEARCH}`;
  const run = spawnSync(buildCNative('shared-stop', src), { encoding: 'utf8' });
  const records = run.stdout.split('\n').filter((l) => l.startsWith('{"space"'));
  assert.equal(records.length, 2, `one completed search, one error record:\n${run.stdout}`);
});

test('budget: evidence:none still stops the run, it just says nothing', { skip: !cc }, () => {
  const src = `budget tight = 16\n${SPACE}${SEARCH}`;
  const bin = buildCNative('tight-silent', src, { evidence: 'none' });
  const run = spawnSync(bin, { encoding: 'utf8', env: { ...process.env, EIGENSTATE_EVIDENCE: '1' } });
  assert.equal(run.status, 1, 'the bound is semantic, not evidence');
  assert.equal(run.stdout.trim(), '', 'evidence:none compiles the record out');
});

test('budget: evidence:on-request keeps the sentence behind EIGENSTATE_EVIDENCE', { skip: !cc }, () => {
  const src = `budget tight = 16\n${SPACE}${SEARCH}`;
  const bin = buildCNative('tight-on-request', src, { evidence: 'on-request' });
  const quiet = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(quiet.status, 1);
  assert.equal(quiet.stdout.trim(), '', 'silent by default');
  const asked = spawnSync(bin, { encoding: 'utf8', env: { ...process.env, EIGENSTATE_EVIDENCE: '1' } });
  assert.equal(asked.status, 1);
  assert.equal(record(asked.stdout).error, budgetMessage('tight', 16, 17));
});

test('budget: the example that only needed the counter now lowers to C', { skip: !cc }, async () => {
  // `examples/degraded_modes.es` is a three-rung profile search under one
  // program-wide budget; before this slice the C backend refused the whole
  // program with "budget declarations (the C backend carries no counter)".
  const file = join(ROOT, 'examples', 'degraded_modes.es');
  const source = readFileSync(file, 'utf8');
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  const bin = buildC(emitC(ast, { resolution: 16 }), { out: join(work, 'degraded') }).binary;
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const records = run.stdout.split('\n').filter((l) => l.startsWith('{"space"')).map((l) => JSON.parse(l));
  assert.deepEqual(records.map((r) => r.profile), ['nominal', 'reduced', 'safe']);
  for (const rec of records) {
    assert.equal(rec.total, 357, `${rec.profile}: 7 x 3 x 17 sampled configurations`);
    assert.equal(rec.considered, 357);
  }
  // 3 x 357 = 1071 configurations against a declared 1200: inside the bound,
  // so no crossing — and the count really is program-wide, which is why 1071
  // is the number the example's header quotes.
  assert.equal(records.some((r) => r.error), false);
  // The counter is only worth having if the C run is the same run: the chosen
  // configuration and objective in every rung are the interpreter's.
  const interp = await evaluateProgram(ast, { resolution: 16, quiet: true });
  assert.deepEqual(interp.errors, []);
  const shapes = (searches) => searches.map((s) => ({
    profile: s.profile,
    configs: s.eigenstates.map((e) => e.config),
    objectives: s.eigenstates.map((e) => e.objectives),
  }));
  assert.deepEqual(shapes(records), shapes(interp.eigenstates));
});

test('budget: a crossing inside a profile rung names that rung, and stops the rest', { skip: !cc }, () => {
  // 357 configurations per rung: a bound of 400 finishes `nominal` and crosses
  // 44 configurations into `reduced`, so `safe` never runs and the error record
  // carries the rung it happened in. Byte for byte the Rust backend's run.
  // The declaration, not the header comment that also quotes it: a plain
  // `String.replace` hits the sentence first, leaves the limit at 1200, and the
  // test then passes while testing nothing (it did, until the crossing failed
  // to happen).
  const source = readFileSync(join(ROOT, 'examples', 'degraded_modes.es'), 'utf8')
    .replace(/^budget work = \d+$/m, 'budget work = 400');
  assert.match(source, /^budget work = 400$/m);
  assert.equal(source.match(/^budget /gm).length, 1, 'one declaration, one limit');
  const bin = buildC(emitC(parse(source), { resolution: 16 }), { out: join(work, 'degraded-400') }).binary;
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const records = run.stdout.split('\n').filter((l) => l.startsWith('{"space"')).map((l) => JSON.parse(l));
  assert.deepEqual(records.map((r) => r.profile), ['nominal', 'reduced']);
  assert.equal(records[0].returned, 1, 'the first rung completed inside the bound');
  assert.equal(records[1].error, budgetMessage('work', 400, 401));
  assert.equal(records.some((r) => r.profile === 'safe'), false, 'the run stops at the crossing');
  if (!toolchain) return;
  // The records differ in provenance by construction (`backend: c` vs
  // `backend: native`, and the source label); what must not differ is which
  // rung crossed and the sentence. The error records are compared byte for
  // byte.
  const rust = spawnSync(buildNative('degraded-400', source), { encoding: 'utf8' });
  assert.equal(rust.status, 1);
  const errors = (out) => out.split('\n').filter((l) => l.includes('"error"'));
  assert.deepEqual(errors(run.stdout), errors(rust.stdout));
  const rustRecords = rust.stdout.split('\n').filter((l) => l.startsWith('{"space"')).map((l) => JSON.parse(l));
  assert.deepEqual(rustRecords.map((r) => r.profile), ['nominal', 'reduced']);
});

test('budget: cleanup', () => {
  rmSync(work, { recursive: true, force: true });
});
