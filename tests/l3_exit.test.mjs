// L3's exit test — the loop proposes, the gate decides (FRONTIER App. A.1).
//
// The previous slice (`tests/meta.test.mjs`) pinned the gate on a change the
// *author* asked for. This file pins the half that makes it L3 rather than a
// mechanism: the proposal comes out of a finished L1 run's own admission list
// and credit, and the gate's verdicts differ because the *documents* differ, not
// because the proposer changed.
//
// What is checked, in order:
//
//   1. the generator is a function of the run: zero credit proposes an objective
//      (the only move left to a loop that cannot tell its directions apart),
//      credit proposes a ceiling derived from the run's own admissions, and a
//      ratio of 1 proposes nothing at all;
//   2. a real structural run, executed through the CLI, produces the proposal the
//      rule says it should — factor 1.091 from b16 (384) and b32 (352), numbers
//      the loop measured, not numbers written here (this test asserts the
//      derivation, and quotes the numbers only as the recorded evidence);
//   3. `deployment-fit` (bound 1.5) admits that proposal and the winner moves
//      b32 → b16; `strict-work` (bound 1.0) refuses the *same* proposal;
//   4. a starved run proposes an objective nobody ships, and is refused by a
//      document that does not permit the field and by one that does: vocabulary
//      sits above permission;
//   5. the exit test's `met` flag is computed from those judgements, not typed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recordDigest } from '../src/promotion.mjs';
import { OBJECTIVES, contractDigest } from '../src/meta.mjs';
import { CONTRACT } from '../bench/evolution_structural.mjs';
import { GENERATOR, EXPLORATION_OBJECTIVE, proposeContractChange, roundUp3 } from '../bench/l3_proposal.mjs';
import { CRITERION, DOCUMENTS, REPORT_FORMAT, runL3Exit } from '../bench/evolution_l3_exit.mjs';
import { landscapeRows } from '../bench/evolution_l3.mjs';

// ---------------------------------------------------------------------------
// 1. The generator is a function of the run
// ---------------------------------------------------------------------------

const run = ({ credit = 0, admissions = [], evaluations = 10, operators = ['buckets-coarser', 'buckets-finer', 'scheme-swap'] }) => ({
  evaluations,
  operatorStats: Object.fromEntries(operators.map((name, i) => [name, {
    draws: 3, admissions: 0, credit: i === 1 ? credit : 0,
  }])),
  admissions,
});

test('generator: zero credit asks for an objective, and says why in the run\u2019s own numbers', () => {
  const proposal = proposeContractChange(run({ credit: 0, admissions: [], evaluations: 22 }));
  assert.equal(proposal.field, 'objective');
  assert.equal(proposal.to, EXPLORATION_OBJECTIVE);
  assert.match(proposal.why, /no admission credit/);
  assert.match(proposal.why, /22 evaluations/);
  assert.equal(proposal.evidence.creditTotal, 0);
  // The objective it asks for is deliberately not shipped — the gate's job is to
  // say so, and this assertion is what keeps the two facts apart.
  assert.equal(Object.hasOwn(OBJECTIVES, EXPLORATION_OBJECTIVE), false);
});

test('generator: credit asks to keep the smallest admitted realization, with the ceiling the admissions imply', () => {
  const admissions = [
    { generation: 0, genome: { scheme: 'index', member: 'b16' }, operator: 'seed', work: 384 },
    { generation: 1, genome: { scheme: 'index', member: 'b24' }, operator: 'buckets-finer', work: 360 },
    { generation: 2, genome: { scheme: 'index', member: 'b32' }, operator: 'buckets-finer', work: 352 },
  ];
  const proposal = proposeContractChange(run({ credit: 0.08, admissions }));
  assert.equal(proposal.field, 'fitness_ordering');
  assert.equal(proposal.to.kind, 'work_ceiling_then_buckets');
  assert.equal(proposal.to.factor, 1.091);
  assert.deepEqual(proposal.evidence.smallestAdmitted, { key: 'index:b16', work: 384 });
  assert.deepEqual(proposal.evidence.bestAdmitted, { key: 'index:b32', work: 352 });
  assert.equal(proposal.evidence.ratio, 384 / 352);
  // Rounding up, and only up: the ceiling must not fall between two measured
  // candidates because a ratio had a fourth decimal.
  assert.equal(roundUp3(384 / 352), 1.091);
  assert.equal(roundUp3(1), 1);
  assert.equal(roundUp3(496 / 352), 1.41);
});

test('generator: a ratio of 1 asks for nothing rather than for a no-op', () => {
  const admissions = [{ generation: 0, genome: { scheme: 'index', member: 'b32' }, operator: 'seed', work: 352 }];
  assert.equal(proposeContractChange(run({ credit: 0.5, admissions })), null);
  // And a run with credit but no index admissions has nothing to say either.
  assert.equal(proposeContractChange(run({ credit: 0.5, admissions: [] })), null);
});

test('generator: the rule is declared, versioned, and the rules it lists are the ones it implements', () => {
  assert.equal(GENERATOR.name, 'credit-directed-contract-proposal');
  assert.equal(GENERATOR.version, 1);
  assert.equal(GENERATOR.rule.length, 3);
  assert.match(GENERATOR.rule[0], /no admission credit/);
  assert.match(GENERATOR.rule[1], /smallest admitted realization/);
  assert.match(GENERATOR.rule[2], /ask for nothing/);
});

// ---------------------------------------------------------------------------
// 2-5. The exit test, on real runs
// ---------------------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'es-l3-exit-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

let cached = null;
const report = async () => {
  if (!cached) cached = await runL3Exit({ journalRoot: join(work, 'runs') });
  return cached;
};

test('exit test: the concentrated run\u2019s own admissions imply the proposal it makes', async () => {
  const r = await report();
  assert.equal(r.format, REPORT_FORMAT);
  assert.equal(r.criterion, CRITERION);
  const concentrated = r.runs.concentrated;
  // The run climbed to b32 by finer buckets, and the proposal is derived from
  // exactly the admissions listed beside it.
  assert.ok(concentrated.creditTotal > 0);
  assert.deepEqual(concentrated.admissions.map((a) => `${a.genome.member}=${a.work}`), ['b16=384', 'b24=360', 'b32=352']);
  assert.deepEqual(concentrated.incumbent, { genome: { scheme: 'index', member: 'b32' }, work: 352 });
  assert.equal(concentrated.proposal.field, 'fitness_ordering');
  assert.equal(concentrated.proposal.to.factor, 1.091);
  assert.deepEqual(concentrated.proposal.evidence.smallestAdmitted, { key: 'index:b16', work: 384 });
  assert.deepEqual(concentrated.proposal.evidence.bestAdmitted, { key: 'index:b32', work: 352 });
  // The generator read the run, not a constant: the factor is the run's ratio.
  assert.equal(concentrated.proposal.to.factor, roundUp3(384 / 352));
});

test('exit test: deployment-fit admits the loop\u2019s proposal and the winner moves b32 \u2192 b16', async () => {
  const r = await report();
  const admitted = r.judgements.find((j) => j.verdict === 'admitted');
  assert.equal(admitted.case, 'loop-proposal-admitted');
  assert.equal(admitted.document, 'deployment-fit');
  assert.equal(admitted.proposal.field, 'fitness_ordering');
  assert.equal(admitted.winner.key, 'index:b16');
  assert.equal(admitted.winner.work, 384);
  assert.match(admitted.orderingText, /1\.091× of the best/);
  // The change is recorded against the document that licensed it, and the
  // contract it produces is a real, different contract.
  assert.equal(admitted.change.meta.name, 'deployment-fit');
  assert.notEqual(admitted.adoptedContractDigest, contractDigest(CONTRACT));
  assert.equal(admitted.change.contractDigestBefore, contractDigest(CONTRACT));
  // Re-ranked, not re-admitted: the frozen fields are byte-identical.
  assert.equal(admitted.admissibleSetUnchanged, true);
  // And the winner's recorded work was printed by the language, twice: once by
  // the loop when it admitted b16, once by the re-execution here.
  assert.equal(r.measured.work, 384);
  assert.equal(r.measured.admissible, true);
  assert.equal(r.measured.workMatchesRecord, true);
  assert.deepEqual(r.measured.answers, landscapeRows().reference);
  // The move costs work in the old objective — otherwise nothing changed.
  assert.equal(r.winner.before.key, 'index:b32');
  assert.equal(r.winner.before.work, 352);
  assert.equal(r.winner.after.key, 'index:b16');
  assert.equal(r.winner.ratio, 1.0909);
  assert.equal(r.admissibleSet.unchanged, true);
});

test('exit test: the same proposal is refused by a stricter document', async () => {
  const r = await report();
  const refused = r.judgements.find((j) => j.case === 'same-proposal-stricter-document');
  assert.equal(refused.verdict, 'refused');
  assert.equal(refused.code, 'meta-invariant');
  assert.match(refused.sentence, /factor 1\.091 exceeds the meta-constraint's declared bound 1/);
  // Same proposer, same proposal, different document, different verdict.
  const admitted = r.judgements.find((j) => j.verdict === 'admitted');
  assert.deepEqual(refused.proposal, admitted.proposal);
  assert.equal(refused.document, 'strict-work');
  assert.equal(DOCUMENTS['strict-work'].bounds.max_factor, 1);
});

test('exit test: the starved run asks for an objective nobody ships, and no document may grant it', async () => {
  const r = await report();
  const starved = r.runs.starved;
  assert.equal(starved.creditTotal, 0);
  assert.deepEqual(starved.admissions.map((a) => `${a.genome.member}=${a.work}`), ['b16=384']);
  assert.equal(starved.proposal.field, 'objective');
  assert.equal(starved.proposal.to, EXPLORATION_OBJECTIVE);
  const both = r.judgements.filter((j) => j.case.startsWith('starved-proposal'));
  assert.equal(both.length, 2);
  for (const judgement of both) {
    assert.equal(judgement.verdict, 'refused');
    assert.equal(judgement.code, 'meta-unknown-objective');
    assert.match(judgement.sentence, /is not shipped/);
  }
  // One of those documents *permits* the objective field: the refusal is the
  // gate's vocabulary, which no meta-constraint can widen.
  assert.equal(DOCUMENTS['objective-open'].permits.includes('objective'), true);
  assert.notEqual(both[0].document, both[1].document);
});

test('exit test: met is computed from the judgements, and the report says what it does not claim', async () => {
  const r = await report();
  const admitted = r.judgements.filter((j) => j.verdict === 'admitted');
  const refused = r.judgements.filter((j) => j.verdict === 'refused');
  assert.equal(r.judgements.length, 4);
  assert.equal(admitted.length, 1);
  assert.equal(refused.length, 3);
  assert.equal(r.met, admitted.length > 0 && refused.length > 0);
  assert.equal(r.met, true);
  // Every judgement was made on a proposal the generator produced from a run.
  for (const judgement of r.judgements) {
    assert.ok(judgement.proposal, `${judgement.case} judged no proposal`);
    assert.equal(typeof judgement.proposal.evidence, 'object');
  }
  // The caveats travel with the claim.
  assert.ok(r.caveats.length >= 5);
  assert.ok(r.caveats.some((c) => /author-declared/.test(c)));
  assert.ok(r.caveats.some((c) => /not adaptive contract evolution/.test(c)));
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(r.digest, recordDigest(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'digest'))));
});
