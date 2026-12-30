// M6 / F4 L2 — operator evolution (FRONTIER App. A.1 Innovation V).
//
// L1 evolved genomes under the author's fixed operator set. L2 evolves the
// operator *policy*: which typed mutation to reach for, how often, adapted
// from the credit each operator earned. `bench/evolution_operators.mjs`
// declares the rule; these tests hold it to what it says:
//
//   1. the adaptation step is a pure integer function with the declared
//      bounds — no operator is ever extinguished, the total is capped, and the
//      same credit vector always produces the same policy;
//   2. a whole meta-loop is deterministic under a seed (two runs, same digest)
//      and its verdict is internally consistent — `exit_test_met` cannot be
//      true with one declared workload, whatever the numbers say;
//   3. the layer boundary holds: L2 adapts the policy only. The fitness,
//      admissible set, seeding and admission rule of every meta-generation are
//      L1's, and the run reports the policy it used.
//
// The L2 *capability* is not claimed: the exit test asks for two workloads and
// this slice declares one. The run reports that honestly, and so does this
// file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OPERATORS, UNIFORM_POLICY } from '../bench/evolution_loop.mjs';
import {
  ADAPTATION, L2_LABEL, WORKLOADS, adaptPolicy, compareToBaseline, runOperatorEvolution,
} from '../bench/evolution_operators.mjs';

const zeroStats = () => Object.fromEntries(OPERATORS.map((name) => [name, {
  draws: 0, evaluations: 0, selected: 0, admissions: 0, credit: 0,
}]));

const withCredit = (credits) => {
  const stats = zeroStats();
  OPERATORS.forEach((name, index) => { stats[name].credit = credits[index] ?? 0; });
  return stats;
};

test('L2: adaptation is pure, bounded and never extinguishes an operator', () => {
  // No credit anywhere is no evidence: the policy does not move.
  assert.deepEqual(adaptPolicy(UNIFORM_POLICY, zeroStats()), [...UNIFORM_POLICY]);
  assert.deepEqual(adaptPolicy([2, 5, 1], zeroStats()), [2, 5, 1]);

  // All credit on one operator → weights rise but stay inside the declared
  // bounds, and the others keep at least one point each.
  const specialised = adaptPolicy(UNIFORM_POLICY, withCredit([1, 0, 0]));
  assert.ok(specialised.every((w) => w >= ADAPTATION.minWeight && w <= ADAPTATION.maxWeight),
    `weights ${JSON.stringify(specialised)} must stay within [${ADAPTATION.minWeight}, ${ADAPTATION.maxWeight}]`);
  assert.equal(specialised[1], ADAPTATION.minWeight);
  assert.equal(specialised[2], ADAPTATION.minWeight);
  assert.ok(specialised[0] > specialised[1], 'the credited operator must gain weight');
  assert.ok(specialised.reduce((sum, w) => sum + w, 0) <= ADAPTATION.maxTotal);
  assert.ok(specialised.every(Number.isInteger));

  // Determinism: same credit, same policy, and the input is not mutated.
  assert.deepEqual(adaptPolicy(UNIFORM_POLICY, withCredit([0.5, 0.25, 0.25])),
    adaptPolicy(UNIFORM_POLICY, withCredit([0.5, 0.25, 0.25])));
  assert.deepEqual([...UNIFORM_POLICY], [1, 1, 1]);
});

test('L2: the meta-loop is deterministic and its verdict is honest', async () => {
  // Separate journals per run: the run digest chains the promotion journal's
  // replay, so two runs sharing a directory would not be comparable.
  const dirA = mkdtempSync(join(tmpdir(), 'es-l2-test-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'es-l2-test-b-'));
  const options = {
    metaGenerations: 2,
    seed: 0xC0FFEE,
    generations: 3,
    populationSize: 4,
    offspringPerParent: 2,
    maxEvaluations: 40,
  };
  try {
    const first = await runOperatorEvolution({ ...options, workdir: dirA });
    const second = await runOperatorEvolution({ ...options, workdir: dirB });
    assert.equal(first.label, L2_LABEL);
    assert.equal(first.digest, second.digest, 'same seed and budget must give the same run digest');

    // The layer boundary: L1's rules are untouched by L2.
    assert.deepEqual(first.config.operators, [...OPERATORS]);
    assert.deepEqual(first.config.baselinePolicy, [...UNIFORM_POLICY]);
    assert.deepEqual(first.config.adaptation, { ...ADAPTATION });
    for (const run of first.runs) {
      assert.ok(run.policy.every(Number.isInteger) && run.policy.every((w) => w >= 1));
      assert.ok(run.fitness === null || Number.isInteger(run.fitness));
    }

    // Meta-generation 0 is the author's uniform policy; later generations are
    // adapted from credit and are not required to differ (convergence is fine).
    assert.deepEqual(first.runs[0].policy, [...UNIFORM_POLICY]);
    assert.equal(first.runs[0].uniform, true);

    // Verdict consistency, and the gate cannot open on one workload.
    const v = first.verdict;
    assert.equal(v.exit_test_met, false);
    assert.ok(v.workloads_declared < v.workloads_required);
    assert.equal(WORKLOADS.length, 1);
    for (const cmp of first.comparisons) {
      assert.ok(['better-fitness', 'same-fitness-fewer-evaluations',
        'same-fitness-same-evaluations', 'worse-fitness', 'no-incumbent',
        'baseline-had-no-incumbent'].includes(cmp.status));
      assert.equal(cmp.strictly_better, cmp.status === 'better-fitness'
        || cmp.status === 'same-fitness-fewer-evaluations');
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('L2: comparison prefers fitness, then evaluations', () => {
  const baseline = { fitness: 2000, evaluations: 10, incumbent: { genome: { steps: 2000 } } };
  assert.equal(compareToBaseline(baseline, { fitness: 1000, evaluations: 10, incumbent: {} }).status,
    'better-fitness');
  assert.equal(compareToBaseline(baseline, { fitness: 2000, evaluations: 7, incumbent: {} }).status,
    'same-fitness-fewer-evaluations');
  assert.equal(compareToBaseline(baseline, { fitness: 4000, evaluations: 30, incumbent: {} }).status,
    'worse-fitness');
  assert.equal(compareToBaseline(baseline, { fitness: null, evaluations: 0, incumbent: null }).status,
    'no-incumbent');
});
