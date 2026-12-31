// Eigenstate — L3: may a search change its own contract, and under what?
// (FRONTIER App. A.1, Innovation V; ROADMAP step 6; M6.)
//
// L1 evolves programs under a fixed contract. L2 evolves the operator policy
// under the same contract. Both are only credible *because* the contract is
// fixed: a loop that changed its objective halfway through cannot be credited
// for what it found at the end.
//
// L3 is the layer that may change the contract, and the architecture has said
// since before it was code that this is admissible only under an external,
// versioned meta-constraint that the evolution cannot amend. `src/meta.mjs` is
// that gate. This driver is the measurement: it takes the contract that
// `bench/evolution_structural.mjs` actually runs under (imported, digest and
// all — not restated), opens one meta-constraint, and then shows both sides:
//
//   * **admitted** — the fitness ordering changes from "lowest counted work" to
//     "work within 1.5× of the best, then the smallest index". The same measured
//     set is re-ranked; nothing is re-measured and nothing is re-admitted. The
//     winner moves from b32 (352 work) to b8 (496 work), and the record carries
//     the meta-constraint's name, version and digest.
//   * **refused** — eleven ways to get the same or a worse effect without the
//     document, or with a document that does not cover it: no meta-constraint at
//     all; a frozen field (seeds, admission rule) with or without one; a field
//     the constraint does not permit; an ordering nobody shipped; a bound
//     exceeded; a ceiling broken; an amendment mid-run; a run that opened
//     nothing. Each refusal is a sentence, because the sentence is the
//     deliverable an author has to act on.
//
// What is *measured* here: both winners are executed as real programs through
// the CLI (`evaluateStructuralGenome`), so the recorded work numbers are
// printed by the language, not read off a formula, and both are checked against
// the unchanged admissible set.
//
// What is *not* claimed: that one admitted change under one author-written
// meta-constraint is L3 working. It is the gate working, with one contract
// change passing through it and eleven refused. A meta-constraint is a document
// a person wrote; the gate makes the chain auditable, not the author honest. The
// landscape, its seeds and its cost model remain author-declared and
// uncalibrated, exactly as in L1/L2.
import { indexWorkTable } from '../src/structural.mjs';
import { recordDigest } from '../src/promotion.mjs';
import {
  META_FORMAT, MetaConstraintError, OBJECTIVES, ORDERINGS, contractDigest, describeOrdering,
  guardContractChange, openMetaConstraint, orderRows,
} from '../src/meta.mjs';
import {
  CONTRACT, evaluateStructuralGenome, genomeKey, workOf,
} from './evolution_structural.mjs';

export const REPORT_FORMAT = 'eigenstate-l3-report-v1';

/**
 * The one meta-constraint this driver opens. It is data: the digest of exactly
 * this object is what every admitted change records, and any other object —
 * including this one with its version bumped — is a different document.
 *
 * It licenses *one* field, and it names the checks a change must pass. The
 * bound on `max_factor` is the invariant above the objective: L3 may accept a
 * worse realization, but only within a factor this document fixed before the
 * search started, and only by re-ranking candidates the frozen admissible set
 * already admitted.
 */
export const META_SPEC = Object.freeze({
  format: META_FORMAT,
  name: 'deployment-fit',
  version: 1,
  permits: Object.freeze(['fitness_ordering']),
  invariants: Object.freeze(['work_ceiling_kept', 'factor_within_bound', 'admissible_set_unchanged']),
  bounds: Object.freeze({ max_factor: 1.5 }),
  rationale: 'a smaller index is cheaper to deploy, but not at any price',
});

/** The admitted change: the ceiling the document bounds, applied to the ordering. */
export const ADMITTED_CHANGE = Object.freeze({
  field: 'fitness_ordering',
  to: Object.freeze({ kind: 'work_ceiling_then_buckets', factor: 1.5 }),
});

/**
 * The measured candidates: the seven index members and the scan, straight from
 * the M5 model the L1/L2 loops already cross-check against real executions.
 * Admissibility is decided per the imported contract's rule — answers equal the
 * reference scan *and* work equals the model row — so it is a decision about a
 * candidate, not about its rank.
 */
export function landscapeRows() {
  const table = indexWorkTable();
  const reference = { checksum: table.scan.checksum, found: table.scan.found };
  const rows = table.rows.map((row) => {
    const genome = { scheme: 'index', member: `b${row.buckets}` };
    return {
      genome,
      key: genomeKey(genome),
      work: row.work,
      answers: { checksum: row.checksum, found: row.found },
      modelWork: workOf(genome),
    };
  });
  const scanGenome = { scheme: 'scan' };
  rows.push({
    genome: scanGenome,
    key: genomeKey(scanGenome),
    work: table.scan.work,
    answers: { checksum: table.scan.checksum, found: table.scan.found },
    modelWork: workOf(scanGenome),
  });
  for (const row of rows) {
    const agrees = row.answers.checksum === reference.checksum && row.answers.found === reference.found;
    const parity = row.work === row.modelWork;
    row.admissible = agrees && parity;
    row.reason = agrees ? (parity ? null : 'model-mismatch') : 'answer-mismatch';
  }
  return { rows, reference, admissibleSetDigest: recordDigest(rows.filter((r) => r.admissible).map((r) => r.key)) };
}

const winnerOf = (spec, rows) => {
  const [best] = orderRows(spec, rows.filter((r) => r.admissible));
  return { key: best.key, member: best.genome.member ?? 'scan', work: best.work };
};

/**
 * Run the L3 demonstration. `execute: true` re-runs the two winners as real
 * programs (the driver's default); tests pass `execute: false` when they only
 * need the decision, and one test executes anyway to pin the claim.
 */
export function runL3({ execute = true } = {}) {
  const { rows, reference, admissibleSetDigest } = landscapeRows();
  const admissible = rows.filter((r) => r.admissible);
  if (admissible.length !== rows.length) {
    const bad = rows.filter((r) => !r.admissible).map((r) => `${r.key} (${r.reason})`);
    throw new Error(`the landscape is not fully admissible, so re-ranking it would mean something else: ${bad.join(', ')}`);
  }

  const meta = openMetaConstraint(META_SPEC);
  const opened = { digest: meta.digest, version: meta.version };
  const contract = CONTRACT;
  const contractDigestBefore = contractDigest(contract);

  // --- the refusals, before the admission, so the admission cannot be read as
  // a licence the run gave itself -------------------------------------------------
  const amendedSpec = { ...META_SPEC, version: META_SPEC.version + 1 };
  const widenedSpec = { ...META_SPEC, permits: ['fitness_ordering', 'seeds'] };
  const unknownInvariantSpec = { ...META_SPEC, invariants: ['objective_forever'] };
  const refusedPlans = [
    { case: 'no-meta-constraint', meta: null, proposal: ADMITTED_CHANGE },
    { case: 'frozen-seeds', meta: META_SPEC, proposal: { field: 'seeds', to: ['index:b64'] } },
    { case: 'frozen-admission-rule', meta: META_SPEC, proposal: { field: 'admission_rule', to: 'always_admit' } },
    { case: 'field-not-permitted', meta: META_SPEC, proposal: { field: 'objective', to: 'counted_work' } },
    { case: 'ordering-not-shipped', meta: META_SPEC, proposal: { field: 'fitness_ordering', to: { kind: 'cheapest_by_hand' } } },
    { case: 'widened-at-open', meta: widenedSpec, proposal: ADMITTED_CHANGE },
    { case: 'unknown-invariant-at-open', meta: unknownInvariantSpec, proposal: ADMITTED_CHANGE },
    { case: 'bound-exceeded', meta: META_SPEC, proposal: { field: 'fitness_ordering', to: { kind: 'work_ceiling_then_buckets', factor: 10 } } },
    { case: 'ceiling-broken', meta: META_SPEC, proposal: { field: 'fitness_ordering', to: { kind: 'prefer_scan_then_buckets' } } },
    { case: 'amended-mid-run', meta: amendedSpec, proposal: ADMITTED_CHANGE },
    { case: 'nothing-opened', meta: META_SPEC, opened: null, proposal: ADMITTED_CHANGE },
  ];
  const refusals = refusedPlans.map((plan) => {
    try {
      guardContractChange({
        meta: plan.meta,
        opened: plan.opened === undefined ? opened : plan.opened,
        contract,
        proposal: plan.proposal,
        rows,
      });
    } catch (error) {
      if (!(error instanceof MetaConstraintError)) throw error;
      return { case: plan.case, code: error.code, sentence: error.message };
    }
    throw new Error(`refusal '${plan.case}' was not refused — the gate is not deciding`);
  });
  // A refusal must leave the contract untouched, or the gate is a suggestion.
  const contractDigestAfterRefusals = contractDigest(contract);

  // --- the admission ------------------------------------------------------------
  const { change, contract: adopted } = guardContractChange({
    meta: META_SPEC, opened, contract, proposal: ADMITTED_CHANGE, rows,
  });

  const l2Winner = winnerOf(contract.fitness_ordering, rows);
  const l3Winner = winnerOf(adopted.fitness_ordering, rows);
  const bestWork = Math.min(...rows.map((r) => r.work));
  const ceiling = META_SPEC.bounds.max_factor * bestWork;

  const report = {
    format: REPORT_FORMAT,
    layer: 'L3',
    finite: true,
    landscape: 'structural-index',
    contract: {
      digest: contractDigestBefore,
      objective: contract.objective,
      fitness_ordering: contract.fitness_ordering,
      fitness_ordering_text: describeOrdering(contract.fitness_ordering),
      admissible_set: contract.admissible_set,
      admission_rule: contract.admission_rule,
      seeds: [...contract.seeds],
    },
    meta: {
      name: meta.name, version: meta.version, digest: meta.digest,
      permits: [...meta.permits], invariants: [...meta.invariants], bounds: { ...meta.bounds },
      rationale: META_SPEC.rationale,
    },
    winner: {
      l2: l2Winner,
      l3: l3Winner,
      ceiling,
      ceilingFactor: META_SPEC.bounds.max_factor,
      ratio: Number((l3Winner.work / bestWork).toFixed(4)),
      withinCeiling: l3Winner.work <= ceiling,
    },
    admitted: [{ ...change, ordering_text: describeOrdering(adopted.fitness_ordering) }],
    adoptedContractDigest: contractDigest(adopted),
    refusals,
    admissibleSet: {
      digest: admissibleSetDigest,
      unchanged: admittedSetUnchanged(contract, adopted),
      members: admissible.map((r) => r.key),
      count: admissible.length,
    },
    contractDigestAfterRefusals,
    measured: execute ? measureWinners(l2Winner, l3Winner) : null,
    caveats: [
      'the meta-constraint is an author-written document; the gate makes the chain auditable, not the author honest',
      'one admitted change under one document is the gate working, not L3 exit test met (nor adaptive operation)',
      'L3 exit test, stated so "not met" is checkable: the loop generates the contract proposal from its own credit (the author hands in nothing) and the gate admits one proposal and refuses another the loop actually made',
      'the change re-ranks the same measured set: no new measurements, and the admissible set is untouched',
      'the landscape, seeds and cost model remain author-declared and uncalibrated, as in L1/L2',
      'the 1.5× factor is a declared deployment preference, not a measured cost',
    ],
  };
  return report;
}

function admittedSetUnchanged(before, after) {
  return before.admissible_set === after.admissible_set
    && recordDigest(before.admissible_set) === recordDigest(after.admissible_set);
}

/** Execute both winners as real programs, so the recorded numbers are printed ones. */
function measureWinners(l2Winner, l3Winner) {
  const out = {};
  for (const [label, winner] of [['l2', l2Winner], ['l3', l3Winner]]) {
    const genome = winner.member === 'scan' ? { scheme: 'scan' } : { scheme: 'index', member: winner.member };
    const run = evaluateStructuralGenome(genome);
    out[label] = {
      key: winner.key,
      genome,
      admissible: run.admissible,
      reason: run.reason ?? null,
      work: run.work ?? null,
      modelWork: workOf(genome),
      answers: run.answers ?? null,
      workMatchesRecord: run.work === winner.work,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const json = process.argv.includes('--json');
  const report = runL3({ execute: !process.argv.includes('--no-execute') });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('L3 — contract change under a versioned meta-constraint (finite run)\n');
    console.log(`contract ${report.contract.digest.slice(0, 12)}…  objective=${report.contract.objective}`);
    console.log(`  ordering: ${report.contract.fitness_ordering_text}`);
    console.log(`meta     ${report.meta.name} v${report.meta.version} ${report.meta.digest.slice(0, 12)}…`);
    console.log(`  permits: ${report.meta.permits.join(', ')}; invariants: ${report.meta.invariants.join(', ')}; bounds: ${JSON.stringify(report.meta.bounds)}`);
    console.log(`\nL2 winner: ${report.winner.l2.key} (${report.winner.l2.work} work)`);
    console.log(`L3 winner: ${report.winner.l3.key} (${report.winner.l3.work} work, ${report.winner.ratio}× the best, ceiling ${report.winner.ceiling})`);
    console.log(`  admitted: ${report.admitted[0].field} → ${report.admitted[0].ordering_text}`);
    console.log(`\nrefused ${report.refusals.length}:`);
    for (const r of report.refusals) console.log(`  [${r.code}] ${r.case}: ${r.sentence}`);
    if (report.measured) {
      for (const [label, m] of Object.entries(report.measured)) {
        console.log(`\nexecuted ${label} ${m.key}: work ${m.work} (model ${m.modelWork}), admissible=${m.admissible}, matches record=${m.workMatchesRecord}`);
      }
    }
    console.log(`\nadmissible set unchanged: ${report.admissibleSet.unchanged} (${report.admissibleSet.count} candidates, digest ${report.admissibleSet.digest.slice(0, 12)}…)`);
    console.log(`contract digest after ${report.refusals.length} refusals: ${report.contractDigestAfterRefusals.slice(0, 12)}… (unchanged: ${report.contractDigestAfterRefusals === report.contract.digest})`);
    console.log(`\nreport ${recordDigest(report).slice(0, 12)}… (orderings shipped: ${Object.keys(ORDERINGS).join(', ')}; objectives shipped: ${Object.keys(OBJECTIVES).join(', ')})`);
  }
}
