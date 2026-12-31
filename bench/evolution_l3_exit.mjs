// Eigenstate — L3's exit test: the loop proposes, the gate decides
// (FRONTIER App. A.1, Innovation V; ROADMAP step 6; M6.)
//
// `bench/evolution_l3.mjs` measured the gate on a change the *author* asked for.
// L3's exit test — stated in that slice so that "not met" was checkable — is:
//
//   the loop generates the contract proposal from its own measurements (the
//   author hands the gate nothing), and the gate admits one proposal and
//   refuses another that the loop actually made.
//
// This driver runs that test. Two real L1 runs of the structural loop
// (`bench/evolution_structural.mjs`, executed through the CLI, so every number
// below was printed by the language):
//
//   * **concentrated** — the uniform policy, which earns credit on `buckets-finer`
//     and climbs to b32 (352 work). Its generator
//     (`bench/l3_proposal.mjs`) reads that run's own admission list and asks to
//     keep **b16 (384 work)**, the smallest realization it actually admitted,
//     with a work ceiling of **1.091×** — the ratio between b16 and b32, rounded
//     up. Nobody wrote 1.091; it is what this run's admissions imply.
//   * **starved** — `[1, 0, 1]`, which starves the grow role. Nothing improves on
//     its parent, credit is zero everywhere, and the loop asks for the only thing
//     left to ask: an objective that rewards exploration.
//
// Three judgements, all by the gate, on those two loop-made proposals:
//
//   1. concentrated proposal, document `deployment-fit` (bound 1.5) → **admitted**;
//      the winner moves b32 (352) → b16 (384, 1.091×), and the admissible set is
//      unchanged: re-ranked, not re-admitted.
//   2. the *same* proposal, document `strict-work` (bound 1.0) → **refused**:
//      the factor 1.091 exceeds what that document declared. Same proposer, same
//      proposal, different document, different verdict — the verdict belongs to
//      the document, not to the search.
//   3. starved proposal, documents `deployment-fit` and `objective-open` (the
//      latter even *permits* the objective field) → **refused** both times,
//      `meta-unknown-objective`: no document may license a quantity the gate does
//      not ship.
//
// `met` in the report is computed from the judgements (at least one admitted and
// at least one refused, both on loop-generated proposals), not typed in.
//
// What is *not* claimed: that the generator is a good rule or the only one. Its
// proposal space is one ordering kind plus one deliberately-wrong turn, on one
// landscape, and the rule itself is authored — as the mutation operators are in
// L1 and the credit rule is in L2. Two finite runs that end in a proposal are not
// adaptive contract evolution; they are the exit test's two halves.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordDigest } from '../src/promotion.mjs';
import {
  META_FORMAT, MetaConstraintError, contractDigest,
  describeOrdering, guardContractChange, openMetaConstraint, orderRows,
} from '../src/meta.mjs';
import { CONTRACT, evaluateStructuralGenome, runStructuralEvolution } from './evolution_structural.mjs';
import { GENERATOR, proposeContractChange } from './l3_proposal.mjs';
import { landscapeRows } from './evolution_l3.mjs';

export const REPORT_FORMAT = 'eigenstate-l3-exit-v1';

export const CRITERION = 'the loop generates the contract proposal from its own measurements, and the gate admits one proposal and refuses another that the loop actually made';

/**
 * The documents this driver opens. All three are authored — that is the point of
 * a meta-constraint — and they differ only in what they declare, so the same
 * loop-made proposal gets different verdicts without the proposer changing.
 */
export const DOCUMENTS = Object.freeze({
  'deployment-fit': Object.freeze({
    format: META_FORMAT, name: 'deployment-fit', version: 1,
    permits: Object.freeze(['fitness_ordering']),
    invariants: Object.freeze(['work_ceiling_kept', 'factor_within_bound', 'admissible_set_unchanged']),
    bounds: Object.freeze({ max_factor: 1.5 }),
    rationale: 'the loop may keep a smaller realization, within a factor this document fixed beforehand',
  }),
  'strict-work': Object.freeze({
    format: META_FORMAT, name: 'strict-work', version: 1,
    permits: Object.freeze(['fitness_ordering']),
    invariants: Object.freeze(['work_ceiling_kept', 'factor_within_bound', 'admissible_set_unchanged']),
    bounds: Object.freeze({ max_factor: 1 }),
    rationale: 'this document licenses re-ranking only where the winner is not worse on work',
  }),
  'objective-open': Object.freeze({
    format: META_FORMAT, name: 'objective-open', version: 1,
    permits: Object.freeze(['objective', 'fitness_ordering']),
    invariants: Object.freeze(['work_ceiling_kept', 'factor_within_bound', 'admissible_set_unchanged']),
    bounds: Object.freeze({ max_factor: 1.5 }),
    rationale: 'a permissive document, used to show vocabulary is above permission',
  }),
});

const winnerOf = (spec, rows) => {
  const [best] = orderRows(spec, rows.filter((r) => r.admissible));
  return { key: best.key, member: best.genome.member ?? 'scan', work: best.work };
};

function judge({ name, document, proposal, rows, label }) {
  if (!proposal) return { case: label, document, proposal: null, verdict: 'no-proposal' };
  const doc = DOCUMENTS[document];
  const opened = openMetaConstraint(doc);
  try {
    const { change, contract } = guardContractChange({
      meta: doc,
      opened: { digest: opened.digest, version: opened.version },
      contract: CONTRACT,
      proposal,
      rows,
    });
    return {
      case: label,
      document,
      documentDigest: opened.digest,
      proposal,
      verdict: 'admitted',
      change,
      adoptedContractDigest: contractDigest(contract),
      orderingText: describeOrdering(contract.fitness_ordering),
      winner: winnerOf(contract.fitness_ordering, rows),
      admissibleSetUnchanged: contract.admissible_set === CONTRACT.admissible_set
        && contract.admission_rule === CONTRACT.admission_rule,
    };
  } catch (error) {
    if (!(error instanceof MetaConstraintError)) throw error;
    return {
      case: label,
      document,
      documentDigest: opened.digest,
      proposal,
      verdict: 'refused',
      code: error.code,
      sentence: error.message,
      contractDigestInForce: contractDigest(CONTRACT),
    };
  }
}

/**
 * Run the exit test. `journalRoot` holds the two L1 journals; `runOptions`
 * narrows the runs (tests use a smaller budget), defaulting to the loops' own.
 */
export async function runL3Exit({ journalRoot, runOptions = {} } = {}) {
  const root = journalRoot ?? mkdtempSync(join(tmpdir(), 'es-l3-exit-'));
  const cleanup = journalRoot === undefined;
  try {
    const concentrated = await runStructuralEvolution({
      journalDir: join(root, 'concentrated'), verbose: false, ...runOptions,
    });
    const starved = await runStructuralEvolution({
      journalDir: join(root, 'starved'), verbose: false, ...runOptions, operatorPolicy: [1, 0, 1],
    });

    const { rows, admissibleSetDigest } = landscapeRows();
    const proposalConcentrated = proposeContractChange(concentrated);
    const proposalStarved = proposeContractChange(starved);

    const winnerBefore = winnerOf(CONTRACT.fitness_ordering, rows);
    const judgements = [
      judge({ label: 'loop-proposal-admitted', document: 'deployment-fit', proposal: proposalConcentrated, rows }),
      judge({ label: 'same-proposal-stricter-document', document: 'strict-work', proposal: proposalConcentrated, rows }),
      judge({ label: 'starved-proposal-refused', document: 'deployment-fit', proposal: proposalStarved, rows }),
      judge({ label: 'starved-proposal-permissive-document', document: 'objective-open', proposal: proposalStarved, rows }),
    ];

    const admitted = judgements.filter((j) => j.verdict === 'admitted');
    const refused = judgements.filter((j) => j.verdict === 'refused');
    // The exit test's two halves, computed from the record rather than asserted:
    // a proposal the loop made was admitted, and another it made was refused.
    const met = admitted.length > 0 && refused.length > 0;

    const l3Winner = admitted[0]?.winner ?? null;
    const measured = l3Winner ? executeWinner(l3Winner) : null;

    const report = {
      format: REPORT_FORMAT,
      layer: 'L3',
      criterion: CRITERION,
      met,
      generator: { name: GENERATOR.name, version: GENERATOR.version, rule: [...GENERATOR.rule] },
      runs: {
        concentrated: summarise(concentrated, proposalConcentrated),
        starved: summarise(starved, proposalStarved),
      },
      judgements,
      winner: {
        before: winnerBefore,
        after: l3Winner,
        ratio: l3Winner ? Number((l3Winner.work / winnerBefore.work).toFixed(4)) : null,
        document: admitted[0]?.document ?? null,
      },
      admissibleSet: { digest: admissibleSetDigest, unchanged: admitted.every((j) => j.admissibleSetUnchanged), count: rows.length },
      measured,
      caveats: [
        'the proposal *rule* is author-declared and versioned, as the mutation operators are in L1 and the credit rule is in L2; every number in the proposal and the choice of which proposal to make come from the run',
        "the generator's proposal space is one ordering kind plus one deliberately-wrong turn (an objective that is not shipped), on one landscape",
        'two finite runs that end in a proposal are the exit test\'s two halves, not adaptive contract evolution',
        'the documents are authored, and the gate makes the chain auditable rather than the author honest',
        'the ceiling factor is derived from the run\'s own admissions but the *ordering kind* it applies is shipped code, so L3 cannot invent a new way to rank',
        'the landscape, its seeds and its count-based cost model remain author-declared and uncalibrated',
      ],
    };
    return { ...report, digest: recordDigest(report) };
  } finally {
    if (cleanup) rmSync(root, { recursive: true, force: true });
  }
}

function summarise(run, proposal) {
  const stats = run.operatorStats ?? {};
  const creditTotal = Object.values(stats).reduce((sum, stat) => sum + (stat.credit ?? 0), 0);
  return {
    policy: [...(run.config?.operatorPolicy ?? [])],
    evaluations: run.evaluations,
    operators: Object.fromEntries(Object.entries(stats).map(([name, stat]) => [name, { draws: stat.draws, admissions: stat.admissions, credit: stat.credit }])),
    creditTotal,
    admissions: (run.admissions ?? []).map((a) => ({
      generation: a.generation,
      genome: a.genome,
      operator: a.operator,
      work: a.work,
    })),
    incumbent: run.incumbent ? { genome: run.incumbent.genome, work: run.incumbent.work } : null,
    proposal,
  };
}

/** Execute the L3 winner again, so a reader can see the recorded work printed by the language. */
function executeWinner(winner) {
  const genome = winner.member === 'scan' ? { scheme: 'scan' } : { scheme: 'index', member: winner.member };
  const run = evaluateStructuralGenome(genome);
  return {
    key: winner.key,
    genome,
    admissible: run.admissible,
    reason: run.reason ?? null,
    work: run.work ?? null,
    answers: run.answers ?? null,
    workMatchesRecord: run.work === winner.work,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const json = process.argv.includes('--json');
  const report = await runL3Exit();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`L3 exit test — ${report.criterion}\n`);
    console.log(`generator: ${report.generator.name} v${report.generator.version}`);
    for (const rule of report.generator.rule) console.log(`  • ${rule}`);
    for (const [name, run] of Object.entries(report.runs)) {
      console.log(`\nrun ${name}: policy ${JSON.stringify(run.policy)}, ${run.evaluations} evaluations, credit ${run.creditTotal.toFixed(4)}`);
      console.log(`  admissions: ${run.admissions.map((a) => `${a.genome.scheme === 'index' ? a.genome.member : 'scan'}=${a.work}`).join(', ') || 'none'}`);
      if (run.proposal) {
        console.log(`  proposal: ${run.proposal.field} -> ${JSON.stringify(run.proposal.to)}`);
        console.log(`    why: ${run.proposal.why}`);
      } else {
        console.log('  proposal: none');
      }
    }
    console.log('\njudgements:');
    for (const j of report.judgements) {
      console.log(`  [${j.verdict}] ${j.case} under '${j.document}'`);
      if (j.verdict === 'refused') console.log(`    ${j.code}: ${j.sentence}`);
      else console.log(`    winner ${j.winner.key} (${j.winner.work} work) — ${j.orderingText}`);
    }
    if (report.winner.after) {
      console.log(`\nwinner: ${report.winner.before.key} (${report.winner.before.work}) → ${report.winner.after.key} (${report.winner.after.work}), ${report.winner.ratio}×`);
    }
    if (report.measured) {
      console.log(`executed ${report.measured.key}: work ${report.measured.work}, admissible=${report.measured.admissible}, matches record=${report.measured.workMatchesRecord}`);
    }
    console.log(`admissible set unchanged: ${report.admissibleSet.unchanged} (${report.admissibleSet.count} candidates)`);
    console.log(`\nEXIT TEST ${report.met ? 'MET' : 'NOT MET'} — ${report.judgements.filter((j) => j.verdict === 'admitted').length} admitted, ${report.judgements.filter((j) => j.verdict === 'refused').length} refused, all on loop-generated proposals`);
    console.log(`report ${report.digest.slice(0, 12)}…`);
  }
}
