// Evolution loop L2 — operator evolution (FRONTIER App. A.1 Innovation V,
// ROADMAP step 6, M6). L1 evolved *genomes* under a fixed operator set
// (`bench/evolution_loop.mjs`: `steps-halve`, `steps-double`,
// `integrator-swap`, each drawn with probability 1/3). L2 evolves the
// *operator policy itself*: which of those typed mutations to reach for, and
// how often.
//
// Layer discipline (FRONTIER App. A.1): L2 may change how variation is
// chosen. It may not touch the objective, the admissible set, the fitness
// ordering, the admission rule or the seeds — those are L3's territory and L3
// is gated behind externally specified, versioned meta-constraints. Every
// constant below is part of this run's declared contract and is printed.
//
// Declared rule (deterministic, no new syntax):
//   * A policy is one integer weight per operator (positive total). L1's
//     author-written policy is UNIFORM = [1, 1, 1]; offspring draw an operator
//     from the seeded PRNG in proportion to those weights.
//   * Credit: an admission credits the operator that produced it with the
//     relative fitness improvement over its parent,
//     (parent.steps − child.steps) / parent.steps — dimensionless, so a
//     step-halving and a step-doubling count the same when they buy the same
//     fraction. Credit is the only signal L2 reads; it never sees the
//     incumbent's identity.
//   * Adaptation (ADAPTATION below, all integers, no floating-point drift in
//     the policy): share_o = credit_o / Σ credit (uniform when Σ credit = 0),
//     weight_o = clamp(1 + round(α · share_o · SPREAD), MIN_WEIGHT, MAX_WEIGHT),
//     then the largest weights are trimmed until the total is ≤ MAX_TOTAL. No
//     operator is ever extinguished (MIN_WEIGHT = 1): a policy that can delete
//     an operator can lock itself out of the only mutation that would have
//     helped, and this loop has no mechanism to notice.
//   * Meta-generations: each meta-generation is one complete L1 run with the
//     same seed, budget, workload and admission rule, differing only in the
//     policy. Meta-generation 0 is the uniform baseline.
//
// Exit test for L2 (stated here, judged by this driver):
//   * on ≥ 2 declared workloads, an adapted policy reaches the baseline's
//     incumbent for strictly fewer evaluations, or a strictly better incumbent
//     for the same evaluation budget; and
//   * the adapted policy is one no author wrote (it is not UNIFORM).
//   This slice declares one workload (the Appendix B Cartesian payload), so
//   the second condition cannot be met and the driver reports
//   `exit_test_met: false` whatever the numbers say. The comparison is still
//   measured and printed: an honest "we ran it and here is what happened"
//   beats a capability claim with a workload count of one.
//
// Usage: node bench/evolution_operators.mjs [--meta-generations N] [--seed S]
//        [--generations G] [--max-evaluations E] [--population P] [--out FILE] [--quiet]
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { recordDigest } from '../src/promotion.mjs';
import { OPERATORS, UNIFORM_POLICY, runEvolution } from './evolution_loop.mjs';

export const L2_LABEL = 'Evolution loop L2 — operator evolution (finite run)';

export const ADAPTATION = Object.freeze({
  rule: 'credit-proportional',
  alpha: 2,          // weight points per unit of credit share
  spread: 3,         // share → integer weight scale
  minWeight: 1,      // no operator is ever extinguished
  maxWeight: 6,
  maxTotal: 12,
});

export const WORKLOADS = Object.freeze(['orbital-cartesian-rk4', 'orbital-cartesian-eccentric']);

/** Pure adaptation step: (weights, operatorStats) → next weights. */
export function adaptPolicy(weights, operatorStats) {
  if (weights.length !== OPERATORS.length) {
    throw new Error(`policy must have ${OPERATORS.length} weights`);
  }
  const credit = OPERATORS.map((name) => Math.max(0, operatorStats?.[name]?.credit ?? 0));
  const total = credit.reduce((sum, c) => sum + c, 0);
  // No credit anywhere means no signal: the policy does not move. (An
  // adaptation step that "recentred" on no evidence would be drift.)
  if (total === 0) return [...weights];
  const shares = credit.map((c) => c / total);
  const next = shares.map((share, index) => {
    const raw = ADAPTATION.minWeight
      + Math.round(ADAPTATION.alpha * share * ADAPTATION.spread);
    return Math.min(ADAPTATION.maxWeight, Math.max(ADAPTATION.minWeight, raw));
  });
  // Trim the largest weights first until the declared total is respected, so
  // the policy stays comparable to the baseline's total (3) in *shape*, and
  // never below one point per operator.
  const order = next
    .map((weight, index) => ({ weight, index }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  let excess = next.reduce((sum, w) => sum + w, 0) - ADAPTATION.maxTotal;
  for (const entry of order) {
    if (excess <= 0) break;
    const room = next[entry.index] - ADAPTATION.minWeight;
    const take = Math.min(room, excess);
    next[entry.index] -= take;
    excess -= take;
  }
  return next;
}

/** One L1 run under a policy, reduced to the numbers L2 compares. */
async function runUnderPolicy(policy, config, dir, label) {
  const report = await runEvolution({
    journalDir: join(dir, label),
    workload: config.workload,
    generations: config.generations,
    populationSize: config.populationSize,
    offspringPerParent: config.offspringPerParent,
    maxEvaluations: config.maxEvaluations,
    seed: config.seed,
    operatorPolicy: policy,
    verbose: false,
  });
  return {
    policy,
    label,
    evaluations: report.evaluations,
    admissions: report.admissions.length,
    incumbent: report.incumbent,
    fitness: report.incumbent?.genome?.steps ?? null,
    operatorStats: report.operatorStats,
    digest: report.digest,
  };
}

/** Compare an adapted run against the uniform baseline. */
export function compareToBaseline(baseline, adapted) {
  if (!adapted.incumbent) {
    return { status: 'no-incumbent', reaches_baseline: false, strictly_better: false };
  }
  if (!baseline.incumbent) {
    return { status: 'baseline-had-no-incumbent', reaches_baseline: true, strictly_better: true };
  }
  const sameFitness = adapted.fitness === baseline.fitness;
  const betterFitness = adapted.fitness < baseline.fitness;
  const fewerEvaluations = adapted.evaluations < baseline.evaluations;
  return {
    status: betterFitness ? 'better-fitness'
      : sameFitness ? (fewerEvaluations ? 'same-fitness-fewer-evaluations' : 'same-fitness-same-evaluations')
        : 'worse-fitness',
    reaches_baseline: betterFitness || (sameFitness && adapted.evaluations <= baseline.evaluations),
    strictly_better: betterFitness || (sameFitness && fewerEvaluations),
    baselineFitness: baseline.fitness,
    adaptedFitness: adapted.fitness,
    baselineEvaluations: baseline.evaluations,
    adaptedEvaluations: adapted.evaluations,
  };
}

/** Which operator the credit signal actually rewarded, and by how much. */
export function creditProfile(operatorStats) {
  const credit = OPERATORS.map((name) => ({
    operator: name,
    credit: operatorStats?.[name]?.credit ?? 0,
    admissions: operatorStats?.[name]?.admissions ?? 0,
  }));
  const ranked = [...credit].sort((a, b) => b.credit - a.credit || a.operator.localeCompare(b.operator));
  const total = ranked.reduce((sum, entry) => sum + entry.credit, 0);
  return {
    credit,
    // Only operators that earned *admission* credit count: a draw is not a signal.
    dominant: ranked[0].credit > 0 ? ranked[0].operator : null,
    dominant_share: total > 0 ? ranked[0].credit / total : null,
    total_credit: total,
  };
}

/**
 * Two workloads whose credit lands on the same operator in the same direction
 * are one workload measured twice. This is the check that stops a second copy
 * from being counted as generality: it compares *which* operator paid, not just
 * whether the numbers improved.
 */
export function profilesAreDistinct(profiles) {
  const dominant = profiles.map((profile) => profile.dominant);
  if (dominant.some((name) => name === null)) return false;
  return new Set(dominant).size === dominant.length;
}

/** The L2 meta-loop on one workload: uniform baseline, then adapted policies. */
async function runWorkload(workload, config, dir) {
  const runs = [];
  let policy = [...UNIFORM_POLICY];
  for (let meta = 0; meta < config.metaGenerations; meta += 1) {
    const run = await runUnderPolicy(policy, { ...config, workload }, dir, `${workload}-meta-${meta}`);
    run.meta = meta;
    run.uniform = policy.every((w) => w === UNIFORM_POLICY[0]);
    runs.push(run);
    if (meta + 1 < config.metaGenerations) policy = adaptPolicy(policy, run.operatorStats);
  }
  const baseline = runs[0];
  const comparisons = runs.slice(1).map((run) => ({
    meta: run.meta, policy: run.policy, ...compareToBaseline(baseline, run),
  }));
  const best = runs.slice(1)
    .filter((run) => run.incumbent)
    .sort((a, b) => a.fitness - b.fitness || a.evaluations - b.evaluations)[0] ?? null;
  const won = Boolean(best && compareToBaseline(baseline, best).strictly_better);
  const profile = creditProfile(baseline.operatorStats);
  return {
    workload,
    runs: runs.map((run) => ({
      meta: run.meta,
      policy: run.policy,
      uniform: run.uniform,
      evaluations: run.evaluations,
      admissions: run.admissions,
      fitness: run.fitness,
      incumbent: run.incumbent?.genome ? { ...run.incumbent.genome, errorKm: run.incumbent.errorKm } : null,
      operatorStats: run.operatorStats,
      digest: run.digest,
    })),
    comparisons,
    verdict: {
      baseline_fitness: baseline.fitness,
      baseline_evaluations: baseline.evaluations,
      best_adapted: best ? { policy: best.policy, fitness: best.fitness, evaluations: best.evaluations } : null,
      beats_baseline: won,
      adapted_policy_is_not_uniform: Boolean(best),
      credit_profile: profile,
    },
  };
}

/**
 * Run the L2 meta-loop on every declared workload: each gets its own uniform
 * baseline and its own adapted policies, from the same rule and the same seed.
 */
export async function runOperatorEvolution({
  metaGenerations = 3,
  seed = 0xC0FFEE,
  generations = 4,
  populationSize = 6,
  offspringPerParent = 2,
  maxEvaluations = 200,
  workdir = null,
  workloads = WORKLOADS,
} = {}) {
  const ownDir = workdir === null;
  const dir = workdir ?? mkdtempSync(join(tmpdir(), 'es-evolution-l2-'));
  const config = { seed, generations, populationSize, offspringPerParent, maxEvaluations, metaGenerations };
  const perWorkload = [];
  try {
    for (const workload of workloads) perWorkload.push(await runWorkload(workload, config, dir));
  } finally {
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  }

  const profiles = perWorkload.map((entry) => entry.verdict.credit_profile);
  const distinct = profilesAreDistinct(profiles);
  const beatsEverywhere = perWorkload.every((entry) => entry.verdict.beats_baseline);
  const anyAdapted = perWorkload.every((entry) => entry.verdict.adapted_policy_is_not_uniform);
  // Three conditions, and the third is the one a workload count alone cannot
  // satisfy: the workloads must reward *different* operators. Adapting well on
  // two copies of one signal is one measurement, not generality.
  const exitMet = beatsEverywhere && anyAdapted && perWorkload.length >= 2 && distinct;
  const body = {
    label: L2_LABEL,
    finite: true,
    config: {
      ...config,
      adaptation: { ...ADAPTATION },
      operators: [...OPERATORS],
      baselinePolicy: [...UNIFORM_POLICY],
      workloads: [...workloads],
    },
    workloads: perWorkload,
    verdict: {
      workloads_declared: perWorkload.length,
      workloads_required: 2,
      beats_baseline_on_every_workload: beatsEverywhere,
      adapted_policy_is_not_uniform: anyAdapted,
      credit_profiles_distinct: distinct,
      dominant_operators: profiles.map((profile) => profile.dominant),
      // Said out loud so a negative result is readable without the code:
      // `exit_test_met: false` has three possible causes and the driver names
      // the one that applies.
      blocked_by: exitMet ? null
        : !anyAdapted ? 'no_adapted_policy'
          : !beatsEverywhere ? 'adapted_policy_did_not_beat_baseline_on_every_workload'
            : !distinct ? 'workloads_share_one_credit_profile'
              : 'fewer_than_two_workloads',
      exit_test_met: exitMet,
    },
  };
  return { ...body, digest: recordDigest(body) };
}

function optValue(name, fallback) {
  const at = process.argv.indexOf(name);
  if (at < 0 || at + 1 >= process.argv.length) return fallback;
  return process.argv[at + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const workloadArg = optValue('--workload', null);
  const report = await runOperatorEvolution({
    metaGenerations: Number(optValue('--meta-generations', '3')),
    seed: Number(optValue('--seed', '0xC0FFEE')),
    generations: Number(optValue('--generations', '4')),
    populationSize: Number(optValue('--population', '6')),
    maxEvaluations: Number(optValue('--max-evaluations', '200')),
    ...(workloadArg ? { workloads: [workloadArg] } : {}),
  });
  const quiet = process.argv.includes('--quiet');
  const out = optValue('--out', null);
  if (out) {
    const target = resolve(process.cwd(), out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (quiet) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${L2_LABEL} (not a capability claim — see the exit test)`);
    console.log(`declared: ${OPERATORS.join(', ')}; baseline policy ${JSON.stringify(UNIFORM_POLICY)}; `
      + `adaptation ${ADAPTATION.rule} α=${ADAPTATION.alpha} spread=${ADAPTATION.spread} `
      + `weights [${ADAPTATION.minWeight}, ${ADAPTATION.maxWeight}] total ≤ ${ADAPTATION.maxTotal}`);
    for (const entry of report.workloads) {
      console.log(`\n== workload ${entry.workload}`);
      for (const run of entry.runs) {
        console.log(`meta ${run.meta} policy ${JSON.stringify(run.policy)} `
          + `-> incumbent ${run.incumbent ? `${run.incumbent.integrator}@${run.incumbent.steps}` : 'none'} `
          + `fitness ${run.fitness} evaluations ${run.evaluations} admissions ${run.admissions}`);
        for (const name of OPERATORS) {
          const s = run.operatorStats[name];
          console.log(`    ${name}: draws=${s.draws} eval=${s.evaluations} sel=${s.selected} `
            + `adm=${s.admissions} credit=${s.credit.toFixed(3)}`);
        }
      }
      for (const cmp of entry.comparisons) {
        console.log(`meta ${cmp.meta} vs baseline: ${cmp.status} `
          + `(fitness ${cmp.adaptedFitness} vs ${cmp.baselineFitness}, `
          + `evaluations ${cmp.adaptedEvaluations} vs ${cmp.baselineEvaluations})`);
      }
      const v = entry.verdict;
      console.log(`adapted policy ${v.beats_baseline ? 'beat' : 'did not beat'} the uniform baseline `
        + `(credit went to ${v.credit_profile.dominant ?? 'no operator'})`);
    }
    const v = report.verdict;
    console.log(`\nworkloads: ${v.workloads_declared} declared (${v.workloads_required} required); `
      + `dominant operators ${JSON.stringify(v.dominant_operators)}; `
      + `profiles distinct: ${v.credit_profiles_distinct}`);
    console.log(`exit test (L2): ${v.exit_test_met ? 'MET' : 'NOT MET'}`
      + `${v.blocked_by ? ` — blocked by ${v.blocked_by}` : ''}`);
    const failed = v.workloads_declared < 2 || !v.beats_baseline_on_every_workload
      || !v.adapted_policy_is_not_uniform || !v.credit_profiles_distinct;
    process.exitCode = failed ? 1 : 0;
  }
}
