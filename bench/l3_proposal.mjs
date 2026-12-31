// Eigenstate — L3's proposal generator: the loop asks for its own contract change
// (FRONTIER App. A.1, Innovation V; ROADMAP step 6; M6.)
//
// `bench/evolution_l3.mjs` changed a contract *the author asked for*. That is the
// gate working, not L3 working: L3's exit test says the loop must generate the
// proposal from its own measurements, and the gate must then admit one proposal
// and refuse another that the loop actually made. This module is the generator
// half — a declared, versioned rule that reads a finished L1 run and returns the
// contract change that run's own evidence implies. The author writes the rule
// (as the author writes the mutation operators in L1 and the credit rule in L2);
// every number and the choice of *which* proposal to make comes from the run.
//
// The rule, version 1, in full:
//
//   * **No admission credit anywhere.** Nothing the loop tried paid, so it cannot
//     tell its own directions apart — the same condition `bench/evolution_operators.mjs`
//     records as "no signal: the policy does not move". A loop in that state has
//     exactly one honest move: ask for an objective that rewards exploration.
//     Whether that is admissible is not the loop's decision; it is the gate's.
//   * **Credit earned.** The loop asks to keep the smallest realization it
//     actually admitted, for as long as work stays within the ratio between that
//     realization's work and the best work it found. Both numbers are read off
//     the run's admission list. The ratio is rounded *up* to three decimals: a
//     proposal is a document a person has to read, and the ceiling must not fall
//     between two measured candidates because of rounding.
//   * **Nothing to ask for.** If the ratio is 1 — the smallest admitted
//     realization is also the best — the rule returns null rather than propose a
//     no-op change.
//
// What is *not* claimed: that this generator is the only rule, or a good one.
// Its proposal space is one ordering kind plus one deliberately-wrong turn (the
// objective), on one landscape. It is enough to make the exit test checkable and
// to produce both verdicts from the loop's own numbers; it is not evidence that a
// search can navigate a contract space.
import { ORDERINGS } from '../src/meta.mjs';

export const GENERATOR_FORMAT = 'eigenstate-l3-proposal-rule-v1';

/** The objective a credit-starved loop asks for. Deliberately not a shipped objective. */
export const EXPLORATION_OBJECTIVE = 'counted_work_with_exploration';

const bucketsOf = (genome) => (genome.scheme === 'index' ? Number(genome.member.slice(1)) : Infinity);
const keyOf = (genome) => `${genome.scheme}:${genome.scheme === 'index' ? genome.member : '-'}`;

/** Round a ratio up to three decimals, without floating-point noise deciding the verdict. */
export function roundUp3(value) {
  return Math.ceil(value * 1000 - 1e-9) / 1000;
}

export const GENERATOR = Object.freeze({
  format: GENERATOR_FORMAT,
  name: 'credit-directed-contract-proposal',
  version: 1,
  rule: [
    'no admission credit anywhere -> ask for an objective that rewards exploration',
    'credit earned -> ask to keep the smallest admitted realization, with a work ceiling of (its work / best work), rounded up to 3 decimals',
    'ceiling ratio 1 -> ask for nothing',
  ],
});

/**
 * The contract change a finished run implies, or null.
 *
 * `run` is a report from `bench/evolution_structural.mjs` (or anything with
 * `operatorStats`, `admissions`, `evaluations`). The returned proposal carries
 * its own `evidence`, so a reader can check every number against the run report
 * instead of trusting this function.
 */
export function proposeContractChange(run) {
  if (!run || typeof run !== 'object') throw new Error('proposeContractChange needs a run report');
  const stats = Object.entries(run.operatorStats ?? {});
  const creditTotal = stats.reduce((sum, [, stat]) => sum + (stat.credit ?? 0), 0);
  const admissions = (run.admissions ?? []).filter((a) => a && a.genome && typeof a.work === 'number');
  const indexAdmissions = admissions.filter((a) => a.genome.scheme === 'index');

  if (!(creditTotal > 0)) {
    const dominant = stats.reduce((best, [name, stat]) => (stat.credit > (best?.credit ?? -1) ? { name, ...stat } : best), null);
    return {
      field: 'objective',
      to: EXPLORATION_OBJECTIVE,
      why: `no admission credit in ${stats.length} operator(s) over ${run.evaluations ?? '?'} evaluations`
        + `${admissions.length === 0 ? ' and no admission at all' : ` (${admissions.length} admission(s), none of them improving on its parent by any credit)`}`
        + `: the loop cannot tell which direction pays, so it asks for an objective that rewards exploration`,
      evidence: {
        creditTotal: 0,
        evaluations: run.evaluations ?? null,
        admissions: admissions.length,
        bestCreditedOperator: dominant ? { operator: dominant.name, credit: dominant.credit } : null,
      },
    };
  }

  if (indexAdmissions.length === 0) return null;
  const smallest = [...indexAdmissions].sort((a, b) => (bucketsOf(a.genome) - bucketsOf(b.genome)) || (a.work - b.work))[0];
  const best = [...indexAdmissions].sort((a, b) => a.work - b.work)[0];
  const factor = roundUp3(smallest.work / best.work);
  if (!(factor > 1)) return null;

  const credited = stats.filter(([, stat]) => stat.credit > 0).map(([name]) => name);
  return {
    field: 'fitness_ordering',
    to: { kind: 'work_ceiling_then_buckets', factor },
    why: `credit ${creditTotal.toFixed(4)} earned by ${credited.join(', ') || 'no operator'};`
      + ` the loop asks to keep ${keyOf(smallest.genome)} (${smallest.work} work), the smallest realization it actually admitted,`
      + ` for as long as work stays within ${factor}× of ${keyOf(best.genome)} (${best.work} work), the best it found`,
    evidence: {
      creditTotal,
      creditedOperators: credited,
      smallestAdmitted: { key: keyOf(smallest.genome), work: smallest.work },
      bestAdmitted: { key: keyOf(best.genome), work: best.work },
      ratio: smallest.work / best.work,
      factor,
      ordering: ORDERINGS.work_ceiling_then_buckets.describe({ factor }),
    },
  };
}
