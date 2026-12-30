// M5 structural gate (ARCHITECTURE-v1 §8 I4): three workloads and the exit test.
//
// I4 asks for one thing three times over: "on a declared workload, the search
// returns a structural realization that (a) beats every candidate the author
// wrote by hand on the declared objective, and (b) carries a witness that the
// differential suite validates" — and demotes the capability if that does not
// happen on three distinct workloads.
//
// The three workloads deliberately differ in *kind*, not just in data:
//
//   1. `examples/structural_partition.es` — geometric: particle-wise pairs
//      versus a cell-partitioned traversal that skips cell pairs by box
//      distance. The witness is a box-margin safety argument plus a
//      differential against the pair loop.
//   2. `examples/structural_index_lookup.es` — access structure: linear scan
//      versus a hash-bucket index over a counting-sorted order array. The
//      witness is answer equality with the scan, over every query.
//   3. `examples/structural_truncation.es` — precision: sum every term versus
//      sum a prefix and stop. The witness is an *analytic* geometric tail bound
//      plus the differential that bound predicts.
//
// In all three the structural family is declared by the author; what the search
// supplies is the member no author wrote. That is what the gate establishes and
// the report says so, rather than implying the tool invents structures.
//
// `src/structural.mjs` is the judge: it re-implements each workload's data and
// both realizations in JavaScript, recomputes the whole table the space
// enumerates, runs the interpreter and the C backend through the CLI, and
// requires agreement. It also proves each witness *discriminates* — a declared
// mutation of the winning realization must make its own evidence reject it and
// move the search. These tests hold each link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import {
  EXIT_WORKLOADS_REQUIRED, INDEX_BUCKETS, PARTICLE_TOLERANCE, SERIES_DEPTHS,
  SERIES_TOLERANCE, STRUCTURAL_GATE_FORMAT, WORKLOADS,
  formatStructuralGate, fullSumJs, indexWorkTable, prefixSumJs, referenceTotal,
  runStructuralGate, scanLookupJs, seriesWorkTable, traverseJs, workTable,
} from '../src/structural.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// One gate run for the whole file: it compiles three C binaries and runs nine
// subprocesses, so every assertion below reads the same report.
const report = runStructuralGate({ cwd: root });
const byId = new Map(report.workloads.map((workload) => [workload.id, workload]));
const workload = (id) => {
  const found = byId.get(id);
  assert.ok(found, `gate reported no workload '${id}'`);
  return found;
};
const checkOf = (id, name) => {
  const found = workload(id).checks.find((entry) => entry.name === name);
  assert.ok(found, `workload '${id}' reported no check named '${name}'`);
  return found;
};

test('structural gate: the I4 exit test is met on three distinct workloads', () => {
  assert.equal(report.format, STRUCTURAL_GATE_FORMAT);
  for (const entry of report.workloads) {
    const failed = entry.checks.filter((check) => !check.ok);
    assert.deepEqual(failed.map((check) => check.name), [],
      `workload '${entry.id}' failed:\n${formatStructuralGate(report)}`);
  }
  assert.equal(report.exit_test.required, EXIT_WORKLOADS_REQUIRED);
  assert.ok(report.exit_test.judged >= EXIT_WORKLOADS_REQUIRED);
  assert.equal(report.exit_test.exit_test_met, true);
  // Three genuinely different structural changes, not three spellings of one.
  const structures = new Set(report.workloads.map((entry) => entry.structure));
  assert.equal(structures.size, report.workloads.length);
});

test('structural gate: workload 1 — the cell grid beats the pair loop and 2x2 blocks', () => {
  const id = 'particle-partition';
  const table = workTable();
  assert.deepEqual(table.map((row) => row.work), [666, 672, 446, 591, 716, 936]);
  // The recomputation agrees with the program's own printed counts.
  assert.ok(checkOf(id, 'program_work_counts_match_recomputation').ok);
  const winner = workload(id).winner;
  assert.deepEqual(winner.config, { cells: 3 });
  const winnerRow = table.find((row) => row.cells === 3);
  assert.equal(winner.objective, winnerRow.work);
  // The witness holds: the partitioned sum is the reference sum to float order,
  // and the tightest skip sits exactly at the support boundary.
  assert.ok(Math.abs(winnerRow.total - referenceTotal()) <= PARTICLE_TOLERANCE);
  assert.equal(winnerRow.margin, 1);
  assert.ok(checkOf(id, 'beats_every_handwritten_candidate').ok);
  assert.ok(checkOf(id, 'witness_discriminates').ok);
});

test('structural gate: workload 2 — the index beats both the scan and every hand-picked bucket count', () => {
  const id = 'index-lookup';
  const { scan, rows } = indexWorkTable();
  assert.deepEqual(rows.map((row) => row.buckets), [...INDEX_BUCKETS]);
  // The recomputation reproduces the program's whole work table, including the
  // interior optimum: 32 buckets is cheaper than both 24 and 48.
  const work = new Map(rows.map((row) => [row.buckets, row.work]));
  assert.deepEqual([...work.values()], [496, 420, 384, 360, 352, 368, 384]);
  assert.ok(work.get(32) < work.get(24) && work.get(32) < work.get(48),
    'the optimum must be interior, not a corner of the space');
  assert.ok(checkOf(id, 'program_work_counts_match_recomputation').ok);
  // Same answers as the scan, for every query — that is the witness.
  const winner = rows.find((row) => row.buckets === 32);
  assert.equal(winner.found, scan.found);
  assert.equal(winner.checksum, scan.checksum);
  assert.ok(checkOf(id, 'witness_answers_match_the_reference').ok);
  assert.ok(checkOf(id, 'beats_every_handwritten_candidate').ok);
  assert.ok(checkOf(id, 'witness_discriminates').ok);
  // Sanity: the scan really is the expensive realization.
  assert.ok(scan.work > 3 * winner.work);
  assert.deepEqual(scanLookupJs(), scan);
});

test('structural gate: workload 3 — the prefix the tolerance permits beats summing everything', () => {
  const id = 'series-truncation';
  const { full, rows } = seriesWorkTable();
  assert.deepEqual(rows.map((row) => row.depth), [...SERIES_DEPTHS]);
  assert.equal(full.sum, 2, 'the series sums to 2 in binary64 at this length');
  // The author's round prefix is refused by the bound, not quietly summed.
  const d16 = rows.find((row) => row.depth === 16);
  assert.ok(d16.tail_bound > SERIES_TOLERANCE);
  // The winner is the first depth whose analytic bound fits, and the bound
  // covers the differential exactly.
  const winner = rows.find((row) => row.depth === 18);
  assert.ok(winner.tail_bound <= SERIES_TOLERANCE);
  assert.ok(Math.abs(winner.sum - full.sum) <= winner.tail_bound);
  assert.deepEqual(prefixSumJs(18), winner);
  assert.deepEqual(fullSumJs(), full);
  assert.ok(checkOf(id, 'author_round_prefix_is_refused').ok);
  assert.ok(checkOf(id, 'witness_bound_covers_the_differential').ok);
  assert.ok(checkOf(id, 'beats_every_admissible_handwritten_candidate').ok);
  assert.ok(checkOf(id, 'witness_discriminates').ok);
});

test('structural gate: every workload is reproduced by the C backend', () => {
  for (const entry of report.workloads) {
    assert.ok(checkOf(entry.id, 'c_parity').ok,
      `workload '${entry.id}' diverged between the interpreter and C:\n${formatStructuralGate(report)}`);
  }
});

test('structural gate: the declared claims stay narrower than the result', () => {
  // The report must not claim that the search invents structural families, and
  // must name the promotion-journal gap.
  assert.match(report.claims.what_this_does_not_establish, /invent/);
  assert.match(report.claims.what_this_does_not_establish, /journal/);
  assert.match(report.claims.what_this_does_not_establish, /wall-time/);
});

test('structural gate: judging a subset does not open the exit test', () => {
  const subset = runStructuralGate({ cwd: root, only: 'particle-partition' });
  assert.equal(subset.workloads.length, 1);
  assert.equal(subset.workloads[0].passed, true, 'the workload itself still passes');
  assert.equal(subset.exit_test.exit_test_met, false,
    'one passing workload must not be reported as the I4 exit');
  assert.equal(subset.exit_test.required, EXIT_WORKLOADS_REQUIRED);
});

test('structural gate: the driver exits by the exit test, not by the subset', () => {
  const result = spawnSync(process.execPath, [
    resolve(root, 'bench/structural_gate.mjs'), '--only', 'index-lookup', '--quiet',
  ], { cwd: root, encoding: 'utf8' });
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.workloads.length, 1);
  assert.equal(parsed.workloads[0].passed, true);
  assert.equal(parsed.exit_test.exit_test_met, false);
  assert.notEqual(result.status, 0, 'a subset run must exit non-zero: the exit test is not met');

  const ids = WORKLOADS.map((entry) => entry.id);
  assert.deepEqual(ids, ['particle-partition', 'index-lookup', 'series-truncation']);
});

test('structural gate: judging fails closed when a workload cannot be read', () => {
  // A judge that cannot run a workload must say so, not pass it. Pointing the
  // gate at an empty directory exercises exactly that path.
  const empty = mkdtempSync(join(tmpdir(), 'es-gate-empty-'));
  try {
    const blind = runStructuralGate({ cwd: empty });
    assert.equal(blind.exit_test.exit_test_met, false);
    for (const entry of blind.workloads) {
      assert.equal(entry.passed, false, `'${entry.id}' must not pass when its source is missing`);
      assert.deepEqual(entry.checks.map((check) => check.name), ['gate_ran']);
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
