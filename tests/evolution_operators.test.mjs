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
// Since 2026-12-30 the driver declares two workloads on **two landscapes**, and
// the policy is over three roles (shrink, grow, swap) that each landscape binds
// to its own typed operators. The exit test is met by measurement: on the
// orbital landscape the credit goes to `shrink`, on the structural one to
// `grow`, and no single hardcoded policy wins both. What is *not* claimed here
// is open-ended capability — see `docs/ROADMAP.md` step 6.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OPERATORS, UNIFORM_POLICY } from '../bench/evolution_loop.mjs';
import {
  ADAPTATION, L2_LABEL, LOOPS, ROLES, WORKLOADS, adaptPolicy, compareToBaseline,
  creditProfile, profilesAreDistinct, runOperatorEvolution,
} from '../bench/evolution_operators.mjs';

const zeroStats = () => Object.fromEntries(OPERATORS.map((name) => [name, {
  draws: 0, evaluations: 0, selected: 0, admissions: 0, credit: 0,
}]));

const withCredit = (credits) => {
  const stats = zeroStats();
  OPERATORS.forEach((name, index) => { stats[name].credit = credits[index] ?? 0; });
  return stats;
};

const withCreditStructural = (credits) => {
  const stats = {};
  LOOPS.structural.operators.forEach((name, index) => {
    stats[name] = { draws: 0, evaluations: 0, selected: 0, admissions: 0, credit: credits[index] ?? 0 };
  });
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

    // The layer boundary: L1's rules are untouched by L2. The policy is over
    // roles; each declared landscape keeps its own operators and fitness unit.
    assert.deepEqual(first.config.roles, [...ROLES]);
    assert.deepEqual(first.config.adaptation, { ...ADAPTATION });
    assert.deepEqual(Object.keys(first.config.landscapes).sort(), ['orbital', 'structural']);
    assert.deepEqual(first.config.landscapes.orbital.operators, [...OPERATORS]);
    assert.deepEqual(first.config.landscapes.orbital.roles, [...OPERATORS.slice(0, 0), ...ROLES]);
    assert.equal(first.config.landscapes.orbital.unit, 'steps');
    assert.equal(first.config.landscapes.structural.unit, 'counted operations');
    assert.deepEqual(first.workloads.map((entry) => entry.workload), [...WORKLOADS]);
    for (const entry of first.workloads) {
      for (const run of entry.runs) {
        assert.ok(run.policy.every(Number.isInteger) && run.policy.every((w) => w >= 1));
        assert.ok(run.fitness === null || Number.isInteger(run.fitness));
      }
      // Meta-generation 0 is the author's uniform policy; later generations are
      // adapted from credit and are not required to differ (convergence is fine).
      assert.deepEqual(entry.runs[0].policy, [...UNIFORM_POLICY]);
      assert.equal(entry.runs[0].uniform, true);
      for (const cmp of entry.comparisons) {
        assert.ok(['better-fitness', 'same-fitness-fewer-evaluations',
          'same-fitness-same-evaluations', 'worse-fitness', 'no-incumbent',
          'baseline-had-no-incumbent'].includes(cmp.status));
        assert.equal(cmp.strictly_better, cmp.status === 'better-fitness'
          || cmp.status === 'same-fitness-fewer-evaluations');
      }
    }

    // The verdict is a function of what happened, and it names its own blocker
    // when it is shut. Two workloads now exist, so "fewer than two" is not an
    // available excuse any more.
    const v = first.verdict;
    assert.equal(v.workloads_declared, WORKLOADS.length);
    assert.ok(v.workloads_declared >= 2);
    assert.notEqual(v.blocked_by, 'fewer_than_two_workloads');
    assert.equal(v.exit_test_met, v.beats_baseline_on_every_workload
      && v.adapted_policy_is_not_uniform && v.credit_profiles_distinct);
    if (!v.exit_test_met) assert.equal(typeof v.blocked_by, 'string');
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

test('L2: a credit profile names the operator that paid, and only admission credit counts', () => {
  // Draws and selections are not evidence: only an admission credits an operator.
  const drawsOnly = zeroStats();
  drawsOnly['steps-double'].draws = 40;
  drawsOnly['steps-double'].selected = 12;
  assert.equal(creditProfile(drawsOnly).dominant, null);
  assert.equal(creditProfile(drawsOnly).total_credit, 0);

  // Credit is reported by *role*, because that is what the policy is over.
  const halving = creditProfile(withCredit([1.5, 0, 0]));
  assert.equal(halving.dominant, 'shrink');
  assert.equal(halving.dominant_share, 1);
  assert.equal(halving.by_role[0].operators[0].operator, 'steps-halve');

  const mixed = creditProfile(withCredit([0.75, 0.25, 0]));
  assert.equal(mixed.dominant, 'shrink');
  assert.equal(mixed.dominant_share, 0.75);

  // The same numbers on a landscape that binds the roles differently give the
  // same role: the role is the invariant, the operator is the local spelling.
  const structural = creditProfile(withCreditStructural([0, 1.0, 0]), LOOPS.structural);
  assert.equal(structural.dominant, 'grow');
  assert.equal(structural.by_role[1].operators[0].operator, 'buckets-finer');
});

test('L2: two workloads that reward the same operator do not count as two', () => {
  // This is the criterion a workload count cannot fake. Two copies of the same
  // signal are one measurement, however many workloads are declared.
  const same = [creditProfile(withCredit([1.5, 0, 0])), creditProfile(withCredit([0.5, 0, 0]))];
  assert.equal(profilesAreDistinct(same), false);

  const different = [creditProfile(withCredit([1.5, 0, 0])), creditProfile(withCredit([0, 1.0, 0]))];
  assert.equal(profilesAreDistinct(different), true);

  // No credit at all is not a distinct profile: it is an absence of signal.
  assert.equal(profilesAreDistinct([creditProfile(zeroStats()), creditProfile(withCredit([1, 0, 0]))]), false);
});

test('L2: the shipped run reports its blocker by name, not just a false flag', async () => {
  // One declared workload → the gate cannot open whatever the numbers say. The
  // blocker names the *first* condition that failed: with a single
  // meta-generation there is no adapted policy to compare, which is checked
  // before the workload count.
  const single = await runOperatorEvolution({
    metaGenerations: 1, generations: 1, maxEvaluations: 2,
    workloads: ['orbital-cartesian-rk4'],
  });
  assert.equal(single.verdict.exit_test_met, false);
  assert.equal(single.verdict.workloads_declared, 1);
  assert.equal(single.verdict.blocked_by, 'no_adapted_policy');
  assert.equal(single.workloads.length, 1);

  // The real run declares two workloads, so its blocker (if any) must be one of
  // the conditions that a workload count cannot fix.
  const twoWorkloads = await runOperatorEvolution({
    metaGenerations: 2, generations: 2, populationSize: 2, offspringPerParent: 2, maxEvaluations: 6,
  });
  assert.equal(twoWorkloads.verdict.workloads_declared, 2);
  if (!twoWorkloads.verdict.exit_test_met) {
    assert.ok(['workloads_share_one_credit_profile',
      'adapted_policy_did_not_beat_baseline_on_every_workload'].includes(twoWorkloads.verdict.blocked_by),
    `unexpected blocker ${twoWorkloads.verdict.blocked_by}`);
  }
});

test('L2: the exit test is met by measurement — opposite roles on two landscapes', async () => {
  // The headline claim, pinned. Full declared budget, default seed: the same
  // adaptation rule has to win on a landscape whose optimum is a boundary
  // (orbital, `shrink`) and on one whose optimum is interior (structural,
  // `grow`). If this stops holding, the exit test must stop being reported met.
  const report = await runOperatorEvolution({ metaGenerations: 3 });
  assert.deepEqual(report.workloads.map((entry) => entry.workload), [...WORKLOADS]);
  assert.deepEqual(report.verdict.dominant_roles, ['shrink', 'grow']);
  assert.equal(report.verdict.credit_profiles_distinct, true);
  assert.equal(report.verdict.beats_baseline_on_every_workload, true);
  assert.equal(report.verdict.exit_test_met, true);
  assert.equal(report.verdict.blocked_by, null);

  // Each workload's adapted policy points a different way, which is exactly what
  // a hardcoded policy could not do.
  const policies = report.workloads.map((entry) => entry.verdict.best_adapted.policy);
  assert.deepEqual(policies[0], [6, 1, 1]);
  assert.deepEqual(policies[1], [1, 6, 1]);
  for (const entry of report.workloads) {
    assert.equal(entry.verdict.beats_baseline, true, entry.workload);
  }
});
