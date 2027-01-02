// The cost table, checked (docs/ESIR-v0.2.md §1.62).
//
// `bench/certify_cost.mjs` is the command the docs quote, so the docs' claim is
// only as good as the script: this file runs it and asserts the properties the
// prose depends on — the gap never exceeds the tolerance it was asked for, the
// work grows as the tolerance tightens, and every row is a *certificate* and not
// a sample dressed as one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function run(args) {
  return execFileSync(process.execPath, [join(ROOT, 'bench', 'certify_cost.mjs'), ...args], {
    encoding: 'utf8',
  });
}

test('certify cost: the gap never exceeds the tolerance the program asked for', () => {
  const doc = JSON.parse(run(['--json']));
  assert.ok(doc.rows.length >= 6, 'the table must have rows to be a table');
  for (const row of doc.rows) {
    assert.equal(row.status, 'certified_optimal', `${row.program} at ${row.tolerance}`);
    assert.ok(Number.isFinite(row.gap), `${row.program} at ${row.tolerance}: no gap`);
    assert.ok(row.gap >= 0 && row.gap <= row.tolerance,
      `${row.program}: gap ${row.gap} outside [0, ${row.tolerance}]`);
    assert.ok(row.boxes >= 1 && row.evaluations >= 1);
    // A box count and a wall time are both observations of this run; a zero wall
    // time would mean the clock was not read.
    assert.ok(Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0);
  }
});

test('certify cost: tightening the tolerance costs strictly more boxes', () => {
  const doc = JSON.parse(run(['--json']));
  const byProgram = new Map();
  for (const row of doc.rows) {
    if (!byProgram.has(row.program)) byProgram.set(row.program, []);
    byProgram.get(row.program).push(row);
  }
  for (const [program, rows] of byProgram) {
    rows.sort((a, b) => b.tolerance - a.tolerance);
    for (let i = 1; i < rows.length; i += 1) {
      assert.ok(rows[i].boxes > rows[i - 1].boxes,
        `${program}: ${rows[i].tolerance} took ${rows[i].boxes} boxes, `
        + `no more than ${rows[i - 1].tolerance}'s ${rows[i - 1].boxes}`);
      assert.ok(rows[i].gap < rows[i - 1].gap,
        `${program}: the gap did not follow the tolerance down`);
    }
  }
});

test('certify cost: a program with no certified search is refused, not silently skipped', () => {
  assert.throws(() => run(['--programs', 'examples/contract_checked.es']),
    /no `strategy certify <tol>` to rewrite/);
});
