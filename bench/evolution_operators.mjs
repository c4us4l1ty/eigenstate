// Evolution loop L2 — operator evolution (FRONTIER App. A.1 Innovation V,
// ROADMAP step 6, M6). L1 evolved *genomes* under a fixed operator set. L2
// evolves the *operator policy itself*: which of those typed mutations to reach
// for, and how often.
//
// Two landscapes, one policy (2026-12-30). The first L1
// (`bench/evolution_loop.mjs`, orbital propagation) has a boundary optimum: cost
// is the step count and accuracy improves monotonically in it, so the cheapest
// admissible genome is always the smallest and only `steps-halve` can ever earn
// admission credit. The second (`bench/evolution_structural.mjs`, the M5
// hash-bucket index) has an **interior** optimum — 352 counted operations at
// b32, worse at b24 and at b48 — so the improving direction depends on where the
// incumbent sits, and its author's generator (b8, b16) makes `buckets-finer` the
// winner.
//
// The policy is therefore declared over three **roles**, not over literal
// operator ids, and each landscape binds those roles to its own typed operators:
//
//   role      orbital landscape        structural landscape
//   shrink    steps-halve              buckets-coarser
//   grow      steps-double             buckets-finer
//   swap      integrator-swap          scheme-swap
//
// This is what makes the exit test falsifiable. A rule that learned "shrink is
// what works" on the orbital landscape is wrong on the structural one, where the
// winning direction is grow. Before this slice, the driver could only compare
// two workloads on one landscape, both of which reward shrink — and it said so
// (`blocked_by: workloads_share_one_credit_profile`, PR #52).
//
// Layer discipline (FRONTIER App. A.1): L2 may change how variation is chosen.
// It may not touch the objective, the admissible set, the fitness ordering, the
// admission rule or the seeds — those are L3's territory and L3 is gated behind
// externally specified, versioned meta-constraints. Every constant below is part
// of this run's declared contract and is printed.
//
// Declared rule (deterministic, no new syntax):
//   * A policy is one integer weight per role (positive total). L1's
//     author-written policy is UNIFORM = [1, 1, 1]; offspring draw an operator
//     from the seeded PRNG in proportion to those weights.
//   * Credit: an admission credits the *role* of the operator that produced it
//     with the relative fitness improvement over its parent,
//     (parent − child) / parent — dimensionless, so one shrink and one grow
//     count the same when they buy the same fraction. Credit is the only signal
//     L2 reads; it never sees the incumbent's identity.
//   * Adaptation (ADAPTATION below, all integers, no floating-point drift in
//     the policy): share_r = credit_r / Σ credit (uniform when Σ credit = 0),
//     weight_r = clamp(1 + round(α · share_r · SPREAD), MIN_WEIGHT, MAX_WEIGHT),
//     then the largest weights are trimmed until the total is ≤ MAX_TOTAL. No
//     role is ever extinguished (MIN_WEIGHT = 1): a policy that can delete a
//     role can lock itself out of the only mutation that would have helped, and
//     this loop has no mechanism to notice.
//   * Meta-generations: each meta-generation is one complete L1 run with the
//     same seed, budget, workload and admission rule, differing only in the
//     policy. Meta-generation 0 is the uniform baseline.
//
// Exit test for L2 (stated here, judged by this driver):
//   * on ≥ 2 declared workloads, an adapted policy reaches the baseline's
//     incumbent for strictly fewer evaluations, or a strictly better incumbent
//     for the same evaluation budget;
//   * the adapted policy is one no author wrote (it is not UNIFORM); and
//   * the declared workloads reward **different roles**. Two copies of one
//     signal are one measurement however many workloads are declared, and the
//     driver names that as the blocker rather than counting workloads.
//
// Usage: node bench/evolution_operators.mjs [--meta-generations N] [--seed S]
//        [--generations G] [--max-evaluations E] [--population P]
//        [--workload ID] [--out FILE] [--quiet]
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { recordDigest } from '../src/promotion.mjs';
import {
  OPERATORS as ORBITAL_OPERATORS, ROLES as ORBITAL_ROLES, UNIFORM_POLICY as ORBITAL_UNIFORM,
  DEFAULT_WORKLOAD as ORBITAL_DEFAULT_WORKLOAD, WORKLOADS as ORBITAL_WORKLOADS,
  runEvolution as runOrbitalEvolution, renderGenome,
} from './evolution_loop.mjs';
import {
  OPERATORS as STRUCTURAL_OPERATORS, ROLES as STRUCTURAL_ROLES, UNIFORM_POLICY as STRUCTURAL_UNIFORM,
  SEED_GENOMES as STRUCTURAL_SEEDS, MEMBERS as STRUCTURAL_MEMBERS,
  runStructuralEvolution, renderStructuralGenome,
} from './evolution_structural.mjs';

export const L2_LABEL = 'Evolution loop L2 — operator evolution (finite run)';

export const ADAPTATION = Object.freeze({
  rule: 'credit-proportional',
  alpha: 2,          // weight points per unit of credit share
  spread: 3,         // share → integer weight scale
  minWeight: 1,      // no role is ever extinguished
  maxWeight: 6,
  maxTotal: 12,
});

/** The three operator roles every declared landscape binds. */
export const ROLES = Object.freeze(['shrink', 'grow', 'swap']);

function roleMap(operators, roles) {
  if (operators.length !== roles.length) {
    throw new Error(`landscape declares ${operators.length} operators for ${roles.length} roles`);
  }
  return Object.fromEntries(operators.map((name, index) => [name, roles[index]]));
}

/**
 * The declared landscapes. Each entry says how to run one L1 meta-generation,
 * how to read its incumbent's fitness, and which role each typed operator plays.
 */
export const LOOPS = Object.freeze({
  orbital: Object.freeze({
    id: 'orbital',
    operators: ORBITAL_OPERATORS,
    roles: ORBITAL_ROLES,
    uniformPolicy: ORBITAL_UNIFORM,
    roleOfOperator: Object.freeze(roleMap(ORBITAL_OPERATORS, ORBITAL_ROLES)),
    fitnessOf: (report) => report.incumbent?.genome?.steps ?? null,
    describe: (genome) => `${genome.integrator}@${genome.steps}`,
    unit: 'steps',
    run: (config) => runOrbitalEvolution({
      journalDir: config.journalDir,
      workload: config.workload,
      generations: config.generations,
      populationSize: config.populationSize,
      offspringPerParent: config.offspringPerParent,
      maxEvaluations: config.maxEvaluations,
      seed: config.seed,
      operatorPolicy: config.policy,
      verbose: false,
    }),
    render: (genome) => renderGenome(genome, ORBITAL_DEFAULT_WORKLOAD),
  }),
  structural: Object.freeze({
    id: 'structural',
    operators: STRUCTURAL_OPERATORS,
    roles: STRUCTURAL_ROLES,
    uniformPolicy: STRUCTURAL_UNIFORM,
    roleOfOperator: Object.freeze(roleMap(STRUCTURAL_OPERATORS, STRUCTURAL_ROLES)),
    fitnessOf: (report) => report.incumbent?.work ?? null,
    describe: (genome) => `${genome.scheme}:${genome.scheme === 'index' ? genome.member : 'table'}`,
    unit: 'counted operations',
    run: (config) => runStructuralEvolution({
      journalDir: config.journalDir,
      generations: config.generations,
      populationSize: config.populationSize,
      offspringPerParent: config.offspringPerParent,
      maxEvaluations: config.maxEvaluations,
      seed: config.seed,
      operatorPolicy: config.policy,
      verbose: false,
    }),
    render: (genome) => renderStructuralGenome(genome),
  }),
});

/**
 * Declared workloads. A workload names the landscape it lives on and, where the
 * landscape takes one, the case it is judged on.
 */
export const WORKLOAD_SPECS = Object.freeze([
  Object.freeze({ id: ORBITAL_DEFAULT_WORKLOAD, loop: 'orbital', workload: ORBITAL_DEFAULT_WORKLOAD }),
  Object.freeze({ id: 'structural-index', loop: 'structural', workload: null }),
]);

export const WORKLOADS = Object.freeze(WORKLOAD_SPECS.map((spec) => spec.id));

/** Pure adaptation step: (weights, roleStats) → next weights. */
export function adaptPolicy(weights, operatorStats, loop = LOOPS.orbital) {
  if (weights.length !== ROLES.length) throw new Error(`policy must have ${ROLES.length} weights`);
  const creditByRole = ROLES.map((role) => {
    let credit = 0;
    for (const operator of loop.operators) {
      if (loop.roleOfOperator[operator] !== role) continue;
      credit += Math.max(0, operatorStats?.[operator]?.credit ?? 0);
    }
    return credit;
  });
  const total = creditByRole.reduce((sum, c) => sum + c, 0);
  // No credit anywhere means no signal: the policy does not move. (An
  // adaptation step that "recentred" on no evidence would be drift.)
  if (total === 0) return [...weights];
  const shares = creditByRole.map((c) => c / total);
  const next = shares.map((share) => {
    const raw = ADAPTATION.minWeight + Math.round(ADAPTATION.alpha * share * ADAPTATION.spread);
    return Math.min(ADAPTATION.maxWeight, Math.max(ADAPTATION.minWeight, raw));
  });
  // Trim the largest weights first until the declared total is respected, so
  // the policy stays comparable to the baseline's total (3) in *shape*, and
  // never below one point per role.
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
async function runUnderPolicy(policy, config, dir, label, loop) {
  const report = await loop.run({
    journalDir: join(dir, label),
    workload: config.workload,
    generations: config.generations,
    populationSize: config.populationSize,
    offspringPerParent: config.offspringPerParent,
    maxEvaluations: config.maxEvaluations,
    seed: config.seed,
    policy,
  });
  const fitness = loop.fitnessOf(report);
  return {
    policy,
    label,
    evaluations: report.evaluations,
    admissions: report.admissions.length,
    incumbent: report.incumbent ?? null,
    fitness,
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
 * Which role the credit actually rewarded, and by how much. Draws and
 * selections are not credit: only an admission is.
 */
export function creditProfile(operatorStats, loop = LOOPS.orbital) {
  const byRole = ROLES.map((role) => {
    const credit = [];
    let admissions = 0;
    let total = 0;
    for (const operator of loop.operators) {
      if (loop.roleOfOperator[operator] !== role) continue;
      const stats = operatorStats?.[operator];
      credit.push({ operator, credit: stats?.credit ?? 0, admissions: stats?.admissions ?? 0 });
      admissions += stats?.admissions ?? 0;
      total += stats?.credit ?? 0;
    }
    return { role, credit: total, admissions, operators: credit };
  });
  const ranked = [...byRole].sort((a, b) => b.credit - a.credit || ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
  const totalCredit = ranked.reduce((sum, entry) => sum + entry.credit, 0);
  return {
    by_role: byRole,
    dominant: ranked[0].credit > 0 ? ranked[0].role : null,
    dominant_share: totalCredit > 0 ? ranked[0].credit / totalCredit : null,
    total_credit: totalCredit,
  };
}

/**
 * Two workloads whose credit lands on the same role are one workload measured
 * twice. This is the check that stops a workload count from being mistaken for
 * generality.
 */
export function profilesAreDistinct(profiles) {
  const dominant = profiles.map((profile) => profile.dominant);
  if (dominant.some((name) => name === null)) return false;
  return new Set(dominant).size === dominant.length;
}

/** The L2 meta-loop on one workload: uniform baseline, then adapted policies. */
async function runWorkload(spec, config, dir) {
  const loop = LOOPS[spec.loop];
  if (!loop) throw new Error(`unknown landscape '${spec.loop}' for workload '${spec.id}'`);
  const runs = [];
  let policy = [...loop.uniformPolicy];
  for (let meta = 0; meta < config.metaGenerations; meta += 1) {
    const run = await runUnderPolicy(policy, { ...config, workload: spec.workload }, dir,
      `${spec.id}-meta-${meta}`, loop);
    run.meta = meta;
    run.uniform = policy.every((w) => w === policy[0]);
    runs.push(run);
    if (meta + 1 < config.metaGenerations) policy = adaptPolicy(policy, run.operatorStats, loop);
  }
  const baseline = runs[0];
  const comparisons = runs.slice(1).map((run) => ({
    meta: run.meta, policy: run.policy, ...compareToBaseline(baseline, run),
  }));
  const best = runs.slice(1)
    .filter((run) => run.incumbent)
    .sort((a, b) => a.fitness - b.fitness || a.evaluations - b.evaluations)[0] ?? null;
  const won = Boolean(best && compareToBaseline(baseline, best).strictly_better);
  const profile = creditProfile(baseline.operatorStats, loop);
  return {
    workload: spec.id,
    loop: spec.loop,
    unit: loop.unit,
    roles: [...loop.roles],
    operators: [...loop.operators],
    runs: runs.map((run) => ({
      meta: run.meta,
      policy: run.policy,
      uniform: run.uniform,
      evaluations: run.evaluations,
      admissions: run.admissions,
      fitness: run.fitness,
      incumbent: run.incumbent,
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
  workloads = WORKLOAD_SPECS,
} = {}) {
  const specs = workloads.map((entry) => (typeof entry === 'string'
    ? WORKLOAD_SPECS.find((spec) => spec.id === entry) ?? { id: entry, loop: 'orbital', workload: entry }
    : entry));
  const ownDir = workdir === null;
  const dir = workdir ?? mkdtempSync(join(tmpdir(), 'es-evolution-l2-'));
  const config = { seed, generations, populationSize, offspringPerParent, maxEvaluations, metaGenerations };
  const perWorkload = [];
  try {
    for (const spec of specs) perWorkload.push(await runWorkload(spec, config, dir));
  } finally {
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  }

  const profiles = perWorkload.map((entry) => entry.verdict.credit_profile);
  const distinct = profilesAreDistinct(profiles);
  const beatsEverywhere = perWorkload.every((entry) => entry.verdict.beats_baseline);
  const anyAdapted = perWorkload.every((entry) => entry.verdict.adapted_policy_is_not_uniform);
  // Three conditions, and the third is the one a workload count alone cannot
  // satisfy: the workloads must reward *different* roles. Adapting well on two
  // copies of one signal is one measurement, not generality.
  const exitMet = beatsEverywhere && anyAdapted && perWorkload.length >= 2 && distinct;
  const body = {
    label: L2_LABEL,
    finite: true,
    config: {
      ...config,
      adaptation: { ...ADAPTATION },
      roles: [...ROLES],
      landscapes: Object.fromEntries(Object.values(LOOPS).map((loop) => [loop.id, {
        operators: [...loop.operators],
        roles: [...loop.roles],
        unit: loop.unit,
      }])),
      baselinePolicy: perWorkload.length > 0 ? [...LOOPS[perWorkload[0].loop].uniformPolicy] : null,
      workloads: perWorkload.map((entry) => entry.workload),
    },
    workloads: perWorkload,
    verdict: {
      workloads_declared: perWorkload.length,
      workloads_required: 2,
      beats_baseline_on_every_workload: beatsEverywhere,
      adapted_policy_is_not_uniform: anyAdapted,
      credit_profiles_distinct: distinct,
      dominant_roles: profiles.map((profile) => profile.dominant),
      // Said out loud so a negative result is readable without the code:
      // `exit_test_met: false` has several possible causes and the driver names
      // the first one that applies.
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
    console.log(`roles: ${ROLES.join(', ')}; baseline policy ${JSON.stringify(ADAPTATION && [1, 1, 1])}; `
      + `adaptation ${ADAPTATION.rule} α=${ADAPTATION.alpha} spread=${ADAPTATION.spread} `
      + `weights [${ADAPTATION.minWeight}, ${ADAPTATION.maxWeight}] total ≤ ${ADAPTATION.maxTotal}`);
    for (const loop of Object.values(LOOPS)) {
      console.log(`landscape ${loop.id}: ${loop.operators.map((name) => `${name}(${loop.roleOfOperator[name]})`).join(', ')}`);
    }
    for (const entry of report.workloads) {
      console.log(`\n== workload ${entry.workload} (${entry.loop}, fitness in ${entry.unit})`);
      for (const run of entry.runs) {
        console.log(`meta ${run.meta} policy ${JSON.stringify(run.policy)} `
          + `-> incumbent ${run.incumbent ? LOOPS[entry.loop].describe(run.incumbent.genome) : 'none'} `
          + `fitness ${run.fitness} evaluations ${run.evaluations} admissions ${run.admissions}`);
        for (const operator of entry.operators) {
          const s = run.operatorStats[operator];
          console.log(`    ${operator}(${LOOPS[entry.loop].roleOfOperator[operator]}): draws=${s.draws} `
            + `eval=${s.evaluations} sel=${s.selected} adm=${s.admissions} credit=${s.credit.toFixed(3)}`);
        }
      }
      for (const cmp of entry.comparisons) {
        console.log(`meta ${cmp.meta} vs baseline: ${cmp.status} `
          + `(fitness ${cmp.adaptedFitness} vs ${cmp.baselineFitness}, `
          + `evaluations ${cmp.adaptedEvaluations} vs ${cmp.baselineEvaluations})`);
      }
      const v = entry.verdict;
      console.log(`adapted policy ${v.beats_baseline ? 'beat' : 'did not beat'} the uniform baseline `
        + `(credit went to ${v.credit_profile.dominant ?? 'no role'})`);
    }
    const v = report.verdict;
    console.log(`\nworkloads: ${v.workloads_declared} declared (${v.workloads_required} required); `
      + `dominant roles ${JSON.stringify(v.dominant_roles)}; `
      + `profiles distinct: ${v.credit_profiles_distinct}`);
    console.log(`exit test (L2): ${v.exit_test_met ? 'MET' : 'NOT MET'}`
      + `${v.blocked_by ? ` — blocked by ${v.blocked_by}` : ''}`);
    process.exitCode = v.exit_test_met ? 0 : 1;
  }
}
