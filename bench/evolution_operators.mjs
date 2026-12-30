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

export const WORKLOADS = Object.freeze(['orbital-cartesian-rk4']);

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

/**
 * Run the L2 meta-loop: a uniform baseline, then `metaGenerations - 1` runs
 * whose policy is adapted from the previous run's credit.
 */
export async function runOperatorEvolution({
  metaGenerations = 3,
  seed = 0xC0FFEE,
  generations = 4,
  populationSize = 6,
  offspringPerParent = 2,
  maxEvaluations = 200,
  workdir = null,
} = {}) {
  const ownDir = workdir === null;
  const dir = workdir ?? mkdtempSync(join(tmpdir(), 'es-evolution-l2-'));
  const config = { seed, generations, populationSize, offspringPerParent, maxEvaluations };
  const runs = [];
  try {
    let policy = [...UNIFORM_POLICY];
    for (let meta = 0; meta < metaGenerations; meta += 1) {
      const run = await runUnderPolicy(policy, config, dir, `meta-${meta}`);
      run.meta = meta;
      run.uniform = policy.every((w) => w === UNIFORM_POLICY[0]);
      runs.push(run);
      if (meta + 1 < metaGenerations) policy = adaptPolicy(policy, run.operatorStats);
    }
  } finally {
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  }

  const baseline = runs[0];
  const comparisons = runs.slice(1).map((run) => ({
    meta: run.meta, policy: run.policy, ...compareToBaseline(baseline, run),
  }));
  const best = runs.slice(1)
    .filter((run) => run.incumbent)
    .sort((a, b) => a.fitness - b.fitness || a.evaluations - b.evaluations)[0] ?? null;
  const adaptedPolicyWon = Boolean(best && compareToBaseline(baseline, best).strictly_better);
  const body = {
    label: L2_LABEL,
    finite: true,
    config: {
      ...config, metaGenerations, adaptation: { ...ADAPTATION },
      operators: [...OPERATORS],
      baselinePolicy: [...UNIFORM_POLICY],
      workloads: [...WORKLOADS],
    },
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
      adapted_policy_is_not_uniform: Boolean(best),
      baseline_fitness: baseline.fitness,
      baseline_evaluations: baseline.evaluations,
      best_adapted: best ? { policy: best.policy, fitness: best.fitness, evaluations: best.evaluations } : null,
      beats_baseline_on_this_workload: adaptedPolicyWon,
      workloads_declared: WORKLOADS.length,
      workloads_required: 2,
      // The second condition (two workloads) cannot be met with one declared
      // workload, so the gate stays shut no matter how the numbers look.
      exit_test_met: adaptedPolicyWon && WORKLOADS.length >= 2,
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
  const report = await runOperatorEvolution({
    metaGenerations: Number(optValue('--meta-generations', '3')),
    seed: Number(optValue('--seed', '0xC0FFEE')),
    generations: Number(optValue('--generations', '4')),
    populationSize: Number(optValue('--population', '6')),
    maxEvaluations: Number(optValue('--max-evaluations', '200')),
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
    for (const run of report.runs) {
      const stats = OPERATORS.map((name) => {
        const s = run.operatorStats[name];
        return `${name}: draws=${s.draws} eval=${s.evaluations} sel=${s.selected} adm=${s.admissions} credit=${s.credit.toFixed(3)}`;
      });
      console.log(`meta ${run.meta} policy ${JSON.stringify(run.policy)} `
        + `-> incumbent ${run.incumbent ? `${run.incumbent.integrator}@${run.incumbent.steps}` : 'none'} `
        + `fitness ${run.fitness} evaluations ${run.evaluations} admissions ${run.admissions}`);
      for (const line of stats) console.log(`    ${line}`);
    }
    for (const cmp of report.comparisons) {
      console.log(`meta ${cmp.meta} vs baseline: ${cmp.status} `
        + `(fitness ${cmp.adaptedFitness} vs ${cmp.baselineFitness}, `
        + `evaluations ${cmp.adaptedEvaluations} vs ${cmp.baselineEvaluations})`);
    }
    const v = report.verdict;
    console.log(`adapted policy ${v.beats_baseline_on_this_workload ? 'beat' : 'did not beat'} the uniform baseline `
      + `on ${v.workloads_declared} workload(s); L2's exit test needs ${v.workloads_required}.`);
    console.log(v.exit_test_met
      ? 'EXIT: L2 gate met.'
      : 'EXIT: L2 gate NOT met — operator evolution is implemented and measured, not claimed.');
    console.log(`run digest: ${report.digest}`);
  }
}
