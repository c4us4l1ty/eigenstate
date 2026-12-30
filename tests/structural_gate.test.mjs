// M5 structural gate (ARCHITECTURE-v1 §8 I4): the first structural workload.
//
// `examples/structural_partition.es` sums a short-range interaction over 36
// particles two ways — particle-wise (every pair) and cell-partitioned (bin
// into a cells × cells grid, then evaluate or *skip* each cell pair). The
// search runs over `cells: int in [1, 6]` and must return a realization that
// beats the candidates an author would write by hand, with a witness.
//
// These tests hold each link of that chain through `src/structural.mjs`, the
// executable judge, which re-implements the particle set, the kernel and both
// realizations in JavaScript instead of trusting the program's numbers:
//
//   1. the recomputation and the program agree — work per realization, the
//      reference sum, the partitioned sum (the interpreter is asked through
//      the CLI, the ground truth the other parity probes use);
//   2. the winner is a partition (cells >= 2), is *not* one of the two
//      hand-written candidates, and beats both on counted work;
//   3. the witness holds: the differential is within 1e-9, the exercised box
//      margin is >= 1 (no skipped cell pair reached inside the kernel's
//      support), and the program's own `safe`/`exact` constraints are
//      satisfied;
//   4. the witness *discriminates*: widening the kernel's support past the box
//      cutoff — two textual substitutions — makes the winning realization's
//      differential fail, moves the record's winner, and shrinks the
//      admissible set. A witness that accepts both programs is decoration;
//   5. the C backend returns the same realization, objective and prints.
//
// What is deliberately not claimed: the I4 exit test (three workloads), and
// promotion-journal integration for a structural witness (that needs a second
// named verifier — the next slice). See docs/ROADMAP.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  DECLARED_TOLERANCE, HANDWRITTEN_CANDIDATES, STRUCTURAL_GATE_FORMAT,
  formatStructuralGate, referenceTotal, runStructuralGate, traverseJs, workTable,
} from '../src/structural.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workload = resolve(root, 'examples/structural_partition.es');

// One gate run for the whole file: it compiles the C backend and runs five
// subprocesses, so the assertions read a single report.
const report = runStructuralGate({ cwd: root, workload });
const checkOf = (name) => {
  const found = report.checks.find((entry) => entry.name === name);
  assert.ok(found, `gate reported no check named '${name}'`);
  return found;
};

test('structural gate: every check passes on the declared workload', () => {
  assert.equal(report.format, STRUCTURAL_GATE_FORMAT);
  const failed = report.checks.filter((entry) => !entry.ok);
  assert.deepEqual(failed.map((entry) => entry.name), [],
    `failing checks:\n${formatStructuralGate(report)}`);
  assert.equal(report.passed, true);
});

test('structural gate: the recomputation is the judge, not the program', () => {
  // The JS realization and the program's counted work agree for every cell
  // grid the space enumerates — so the objective is the algorithm's own count.
  const jsWork = workTable().map((row) => row.work);
  assert.deepEqual(jsWork, [666, 672, 446, 591, 716, 936]);
  assert.equal(referenceTotal(), 28.693593156619666);
  const winner = report.work_table.find((row) => row.cells === 3);
  assert.equal(winner.work, 446);
  assert.ok(Math.abs(winner.total - referenceTotal()) <= DECLARED_TOLERANCE);
  assert.ok(checkOf('record_objective_matches_recomputation').ok);
  assert.ok(checkOf('program_work_counts_match_recomputation').ok);
});

test('structural gate: the winner beats every hand-written candidate', () => {
  const winnerCells = 3;
  const winnerWork = report.work_table.find((row) => row.cells === winnerCells).work;
  for (const candidate of HANDWRITTEN_CANDIDATES) {
    const row = report.work_table.find((entry) => entry.cells === candidate.cells);
    assert.ok(winnerWork < row.work,
      `${candidate.name} ({cells: ${candidate.cells}}) work ${row.work} must exceed ${winnerWork}`);
    assert.notEqual(candidate.cells, winnerCells,
      'the winning realization must not be one the author wrote by hand');
  }
  assert.ok(checkOf('beats_every_handwritten_candidate').ok);
});

test('structural gate: the witness holds and it discriminates', () => {
  assert.ok(checkOf('witness_differential_within_tolerance').ok);
  assert.ok(checkOf('witness_margin_at_least_one').ok);
  assert.ok(checkOf('witness_exact_constraint_holds').ok);
  assert.ok(checkOf('witness_discriminates').ok,
    'widening the kernel past the box cutoff must destroy the partitioned realization');

  // The discrimination is not just a status: the arithmetic moves.
  const sound = traverseJs(3, { supportKm: 2.0 });
  const widened = traverseJs(3, { supportKm: 3.0 });
  const widenedReference = referenceTotal({ supportKm: 3.0 });
  assert.ok(Math.abs(sound.total - referenceTotal()) <= DECLARED_TOLERANCE);
  assert.ok(Math.abs(widened.total - widenedReference) > DECLARED_TOLERANCE,
    'with the kernel widened, the 3x3 traversal must not reproduce the reference');
});

test('structural gate: C returns the same realization as the interpreter', () => {
  assert.ok(checkOf('c_parity').ok, formatStructuralGate(report));
});

test('structural gate: the driver refuses a program it cannot judge', () => {
  // A workload without the kernel anchor must fail loudly rather than pass by
  // default: the gate fails closed on a source it no longer recognises.
  const result = spawnSync(process.execPath, [
    resolve(root, 'bench/structural_gate.mjs'), '--workload', 'examples/portable_search.es', '--quiet',
  ], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0, 'the gate must exit non-zero on a workload it cannot judge');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.passed, false);
});
