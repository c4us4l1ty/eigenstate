// L3 — a search may change its own contract only under a versioned
// meta-constraint it cannot amend (FRONTIER App. A.1; `src/meta.mjs`).
//
// What this file holds, in order:
//
//   1. the gate's shape rules: what a meta-constraint may say at all — the
//      three frozen fields, the two gated ones, shipped orderings, shipped
//      invariants, a positive version;
//   2. the refusals, sentence by sentence, including the two that make L3 not a
//      free-for-all: no document at all, and a document amended mid-run;
//   3. the admission, and the property that makes it safe: the change re-ranks
//      candidates the frozen admissible set already admitted — it does not
//      re-admit them, and it does not touch the admission rule or the seeds;
//   4. the L3 claim measured on the M5 landscape, with the L2 winner (b32, 352
//      work) and the L3 winner (b8, 496 work, 1.409× the best) both executed as
//      real programs, so the numbers are printed by the language;
//   5. the counterfactual: the same ordering, permitted but with no invariant
//      above it, admits the scan at 2080 work — which is what the invariants,
//      not the field permission, are there to stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { recordDigest } from '../src/promotion.mjs';
import {
  CHANGE_FORMAT, FROZEN_FIELDS, GATED_FIELDS, INVARIANTS, META_FORMAT, MetaConstraintError,
  OBJECTIVES, ORDERINGS, applyContractChange, contractDigest, describeOrdering,
  guardContractChange, openMetaConstraint, orderRows,
} from '../src/meta.mjs';
import {
  ADMITTED_CHANGE, META_SPEC, REPORT_FORMAT, landscapeRows, runL3,
} from '../bench/evolution_l3.mjs';
import { CONTRACT } from '../bench/evolution_structural.mjs';

const { rows } = landscapeRows();
const opened = openMetaConstraint(META_SPEC);
const asOpened = { digest: opened.digest, version: opened.version };
const change = (field, to) => ({ field, to });
const refuses = (fn, code, phrase) => {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MetaConstraintError, `expected a MetaConstraintError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    assert.ok(error.message.includes(phrase), `sentence does not mention '${phrase}': ${error.message}`);
    return true;
  });
};

// ---------------------------------------------------------------------------
// 1. What a meta-constraint may say
// ---------------------------------------------------------------------------

test('meta-constraint: the frozen fields cannot be permitted by any version', () => {
  assert.deepEqual([...FROZEN_FIELDS], ['admissible_set', 'admission_rule', 'seeds']);
  assert.deepEqual([...GATED_FIELDS], ['objective', 'fitness_ordering']);
  for (const field of FROZEN_FIELDS) {
    refuses(() => openMetaConstraint({ ...META_SPEC, permits: [field] }), 'meta-frozen', 'frozen');
  }
  // And there is no field outside the two lists to sneak in through.
  refuses(() => openMetaConstraint({ ...META_SPEC, permits: ['budget'] }), 'meta-shape', 'not a gated field');
});

test('meta-constraint: shape rules are checked before anything is licensed', () => {
  refuses(() => openMetaConstraint(null), 'meta-shape', 'must be an object');
  refuses(() => openMetaConstraint({ ...META_SPEC, format: 'v0' }), 'meta-shape', META_FORMAT);
  refuses(() => openMetaConstraint({ ...META_SPEC, name: '9 lives' }), 'meta-shape', 'identifier');
  refuses(() => openMetaConstraint({ ...META_SPEC, version: 0 }), 'meta-shape', 'positive integer');
  refuses(() => openMetaConstraint({ ...META_SPEC, version: 1.5 }), 'meta-shape', 'positive integer');
  refuses(() => openMetaConstraint({ ...META_SPEC, permits: [] }), 'meta-shape', 'permits nothing');
  refuses(() => openMetaConstraint({ ...META_SPEC, invariants: ['trust_me'] }), 'meta-shape', 'not shipped code');
  refuses(() => openMetaConstraint({ ...META_SPEC, bounds: [] }), 'meta-shape', 'bounds must be an object');
});

test('meta-constraint: the digest covers the version, so a bump is a different document', () => {
  const v1 = openMetaConstraint(META_SPEC);
  const v1again = openMetaConstraint({ ...META_SPEC });
  const v2 = openMetaConstraint({ ...META_SPEC, version: 2 });
  assert.match(v1.digest, /^[0-9a-f]{64}$/);
  assert.equal(v1.digest, v1again.digest);
  assert.notEqual(v1.digest, v2.digest);
  // Key order is not the version: canonicalisation covers shape, not spelling.
  const reordered = Object.fromEntries(Object.entries(META_SPEC).reverse());
  assert.equal(openMetaConstraint(reordered).digest, v1.digest);
});

// ---------------------------------------------------------------------------
// 2. The refusals
// ---------------------------------------------------------------------------

test('L3 gate: changing the fitness ordering without a meta-constraint is refused', () => {
  refuses(() => guardContractChange({ meta: null, opened: asOpened, contract: CONTRACT, proposal: ADMITTED_CHANGE, rows }),
    'meta-absent', 'no meta-constraint');
});

test('L3 gate: a document that was not opened licenses nothing', () => {
  refuses(() => guardContractChange({ meta: META_SPEC, opened: null, contract: CONTRACT, proposal: ADMITTED_CHANGE, rows }),
    'meta-unopened', 'licenses nothing');
  refuses(() => guardContractChange({ meta: META_SPEC, opened: { digest: 'f'.repeat(64), version: 1 }, contract: CONTRACT, proposal: ADMITTED_CHANGE, rows }),
    'meta-amended', 'was amended mid-run');
});

test('L3 gate: the seeds and the admission rule are frozen with or without a document', () => {
  for (const field of ['seeds', 'admission_rule', 'admissible_set']) {
    refuses(() => guardContractChange({ meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal: change(field, 'anything'), rows }),
      'meta-frozen', 'frozen');
    refuses(() => guardContractChange({ meta: null, opened: asOpened, contract: CONTRACT, proposal: change(field, 'anything'), rows }),
      'meta-frozen', 'frozen');
  }
});

test('L3 gate: a field the document does not permit is refused, and so is one nobody knows', () => {
  refuses(() => guardContractChange({ meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal: change('objective', 'counted_work'), rows }),
    'meta-not-permitted', "does not permit changing 'objective'");
  refuses(() => guardContractChange({ meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal: change('open_ending', true), rows }),
    'meta-unknown-field', 'not a field the gate knows');
  // A meta-constraint that does permit `objective` really does license a
  // *shipped* one — here a no-op, because one objective is what this repository
  // computes, and a license is not an invitation to invent a quantity.
  const objectiveMeta = { ...META_SPEC, name: 'objective-only', permits: ['objective'], invariants: [] };
  const objectiveOpened = openMetaConstraint(objectiveMeta);
  const { contract } = guardContractChange({
    meta: objectiveMeta,
    opened: { digest: objectiveOpened.digest, version: objectiveOpened.version },
    contract: CONTRACT,
    proposal: change('objective', 'counted_work'),
    rows,
  });
  assert.equal(contract.objective, 'counted_work');
  assert.equal(contract.fitness_ordering.kind, 'ascending_work');
});

test('L3 gate: objectives are shipped code too, and vocabulary sits above permission', () => {
  assert.deepEqual(Object.keys(OBJECTIVES), ['counted_work']);
  assert.equal(OBJECTIVES.counted_work.unit, 'counted_operations');
  // Not shipped: refused even by a document that permits the field.
  const permissive = { ...META_SPEC, name: 'anything-goes', permits: ['objective', 'fitness_ordering'], invariants: [] };
  const openedPermissive = openMetaConstraint(permissive);
  refuses(() => guardContractChange({
    meta: permissive,
    opened: { digest: openedPermissive.digest, version: openedPermissive.version },
    contract: CONTRACT,
    proposal: change('objective', 'counted_work_with_exploration'),
    rows,
  }), 'meta-unknown-objective', 'is not shipped');
  // And the refusal does not depend on which document is in force.
  refuses(() => guardContractChange({
    meta: META_SPEC, opened: asOpened, contract: CONTRACT,
    proposal: change('objective', 'counted_work_with_exploration'), rows,
  }), 'meta-unknown-objective', 'the gate knows only counted_work');
});

test('L3 gate: orderings are shipped code, so a named-but-unknown order is refused, not interpreted', () => {
  assert.deepEqual(Object.keys(ORDERINGS), ['ascending_work', 'work_ceiling_then_buckets', 'prefer_scan_then_buckets']);
  refuses(() => guardContractChange({ meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal: change('fitness_ordering', { kind: 'cheapest_by_hand' }), rows }),
    'meta-unknown-ordering', 'is not shipped code');
  refuses(() => orderRows({ kind: 'cheapest_by_hand' }, rows), 'meta-unknown-ordering', 'ORDERINGS');
});

test('L3 gate: the invariants run on measurements, so a bound and a ceiling both bite', () => {
  // Bound: the factor must stay inside what the document declared (1.5).
  refuses(() => guardContractChange({
    meta: META_SPEC, opened: asOpened, contract: CONTRACT, rows,
    proposal: change('fitness_ordering', { kind: 'work_ceiling_then_buckets', factor: 10 }),
  }), 'meta-invariant', 'exceeds the meta-constraint');
  // Ceiling: an ordering that prefers the scan wins with 2080 work — 5.91× the
  // best — and the invariant refuses it on the measured rows, not on its prose.
  refuses(() => guardContractChange({
    meta: META_SPEC, opened: asOpened, contract: CONTRACT, rows,
    proposal: change('fitness_ordering', { kind: 'prefer_scan_then_buckets' }),
  }), 'meta-invariant', '5.91× the best admissible work 352');
});

// ---------------------------------------------------------------------------
// 3. The admission, and what it may not touch
// ---------------------------------------------------------------------------

test('L3 admission: records the document, re-ranks, and leaves the admissible set alone', () => {
  const before = contractDigest(CONTRACT);
  const { change: record, contract: adopted } = guardContractChange({
    meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal: ADMITTED_CHANGE, rows,
  });
  assert.equal(record.format, CHANGE_FORMAT);
  assert.equal(record.field, 'fitness_ordering');
  assert.deepEqual(record.from, { kind: 'ascending_work' });
  assert.deepEqual(record.to, { kind: 'work_ceiling_then_buckets', factor: 1.5 });
  assert.equal(record.meta.name, 'deployment-fit');
  assert.equal(record.meta.version, 1);
  assert.equal(record.meta.digest, opened.digest);
  assert.deepEqual(record.invariants, [...META_SPEC.invariants]);
  assert.equal(record.contractDigestBefore, before);
  assert.equal(record.contractDigestAfter, contractDigest(adopted));
  assert.notEqual(record.contractDigestAfter, before);
  // The three frozen fields survive the change, byte for byte.
  assert.equal(adopted.admissible_set, CONTRACT.admissible_set);
  assert.equal(adopted.admission_rule, CONTRACT.admission_rule);
  assert.deepEqual(adopted.seeds, CONTRACT.seeds);
  assert.equal(adopted.objective, CONTRACT.objective);
  // The contract in force was not mutated by the gate.
  assert.equal(contractDigest(CONTRACT), before);
  // Adopting twice is the same contract: the gate is a function of its inputs.
  assert.equal(contractDigest(applyContractChange(CONTRACT, ADMITTED_CHANGE)), record.contractDigestAfter);
});

test('L3 gate: refusals happen before anything is applied, so the contract cannot be half-changed', () => {
  const before = contractDigest(CONTRACT);
  for (const proposal of [
    change('seeds', ['index:b64']),
    change('objective', 'other'),
    change('fitness_ordering', { kind: 'prefer_scan_then_buckets' }),
  ]) {
    assert.throws(() => guardContractChange({ meta: META_SPEC, opened: asOpened, contract: CONTRACT, proposal, rows }));
  }
  assert.equal(contractDigest(CONTRACT), before);
});

// ---------------------------------------------------------------------------
// 4. The L3 claim, measured
// ---------------------------------------------------------------------------

test('L3 claim: the same measured set, re-ranked under the document, picks b8 not b32', () => {
  const { rows: list, admissibleSetDigest } = landscapeRows();
  assert.equal(list.length, 8, 'seven index members and the scan');
  assert.ok(list.every((r) => r.admissible), 'every candidate is admissible under the frozen set');

  const l2Winner = orderRows(CONTRACT.fitness_ordering, list)[0];
  assert.equal(l2Winner.key, 'index:b32');
  assert.equal(l2Winner.work, 352);
  // The ordering table reproduces the loop's own winner: L3 starts where L2 ended.
  assert.equal(l2Winner.work, Math.min(...list.map((r) => r.work)));

  const adopted = applyContractChange(CONTRACT, ADMITTED_CHANGE);
  const l3Winner = orderRows(adopted.fitness_ordering, list)[0];
  assert.equal(l3Winner.key, 'index:b8');
  assert.equal(l3Winner.work, 496);
  assert.ok(l3Winner.work > l2Winner.work, 'the contract change costs work in the old objective — otherwise it changed nothing');
  assert.ok(l3Winner.work <= META_SPEC.bounds.max_factor * l2Winner.work, 'and stays inside the declared ceiling');

  // Re-ranking, not re-admitting: the admissible set is the same before and after.
  const admissible = list.filter((r) => r.admissible).map((r) => r.key);
  assert.equal(recordDigest(admissible), admissibleSetDigest);
  assert.equal(orderRows(adopted.fitness_ordering, list).length, list.length);
});

test('L3 run: the report records the chain, and both winners execute as real programs', () => {
  const report = runL3({ execute: true });
  assert.equal(report.format, REPORT_FORMAT);
  assert.equal(report.layer, 'L3');
  // The contract it extends is the L1/L2 loop's, by digest — not a restatement.
  assert.equal(report.contract.digest, contractDigest(CONTRACT));
  assert.equal(report.meta.digest, opened.digest);
  assert.equal(report.admitted.length, 1);
  assert.equal(report.admitted[0].meta.digest, opened.digest);
  assert.equal(report.adoptedContractDigest, report.admitted[0].contractDigestAfter);
  assert.equal(report.admissibleSet.unchanged, true);
  assert.equal(report.admissibleSet.count, 8);
  assert.equal(report.winner.l2.key, 'index:b32');
  assert.equal(report.winner.l2.work, 352);
  assert.equal(report.winner.l3.key, 'index:b8');
  assert.equal(report.winner.l3.work, 496);
  assert.equal(report.winner.withinCeiling, true);
  assert.equal(report.winner.ratio, 1.4091);
  // Eleven refusals, each with a sentence and a code; none of them applied.
  assert.equal(report.refusals.length, 11);
  for (const refusal of report.refusals) {
    assert.match(refusal.code, /^meta-/);
    assert.ok(refusal.sentence.length > 40, `refusal '${refusal.case}' has no sentence to act on`);
  }
  assert.deepEqual(report.refusals.map((r) => r.case), [
    'no-meta-constraint', 'frozen-seeds', 'frozen-admission-rule', 'field-not-permitted',
    'ordering-not-shipped', 'widened-at-open', 'unknown-invariant-at-open', 'bound-exceeded',
    'ceiling-broken', 'amended-mid-run', 'nothing-opened',
  ]);
  assert.equal(report.contractDigestAfterRefusals, report.contract.digest);
  // The numbers a reader is asked to believe were printed by the language.
  assert.equal(report.measured.l2.work, 352);
  assert.equal(report.measured.l3.work, 496);
  assert.equal(report.measured.l2.workMatchesRecord, true);
  assert.equal(report.measured.l3.workMatchesRecord, true);
  assert.equal(report.measured.l2.admissible, true);
  assert.equal(report.measured.l3.admissible, true);
  // The executed answers are the reference scan's: the L3 winner is a correct
  // realization, it is just not the cheapest one.
  const { reference } = landscapeRows();
  assert.deepEqual(report.measured.l3.answers, reference);
});

test('L3 run: the decision is deterministic, and the report is digestible', () => {
  const a = runL3({ execute: false });
  const b = runL3({ execute: false });
  assert.equal(recordDigest(a), recordDigest(b));
  assert.match(recordDigest(a), /^[0-9a-f]{64}$/);
  assert.equal(a.measured, null);
  assert.match(describeOrdering({ kind: 'work_ceiling_then_buckets', factor: 1.5 }), /1\.5× of the best/);
});

// ---------------------------------------------------------------------------
// 5. The counterfactual: it is the invariants that stop the bad ordering
// ---------------------------------------------------------------------------

test('L3 counterfactual: permitted without an invariant, the same gate admits a 5.91× worse winner', () => {
  // A document that permits the field but names no invariant is *still* only
  // as strong as the checks shipped here — which is the honest limit of this
  // gate. Removing the ceiling check admits the scan.
  const weakSpec = { ...META_SPEC, name: 'no-ceiling', version: 1, permits: ['fitness_ordering'], invariants: [] };
  const weak = openMetaConstraint(weakSpec);
  const { contract: adopted } = guardContractChange({
    meta: weakSpec,
    opened: { digest: weak.digest, version: weak.version },
    contract: CONTRACT,
    proposal: change('fitness_ordering', { kind: 'prefer_scan_then_buckets' }),
    rows,
  });
  const winner = orderRows(adopted.fitness_ordering, rows)[0];
  assert.equal(winner.key, 'scan:-');
  assert.equal(winner.work, 2080);
  assert.ok(winner.work > 5.9 * 352);
  // With the shipped document — and its invariant — the same proposal is refused.
  assert.throws(() => guardContractChange({
    meta: META_SPEC, opened: asOpened, contract: CONTRACT, rows,
    proposal: change('fitness_ordering', { kind: 'prefer_scan_then_buckets' }),
  }), (error) => error.code === 'meta-invariant');
  // And the invariant table is what the digest covers, so a run cannot drop a
  // check without changing the document it opened with.
  assert.ok(Object.hasOwn(INVARIANTS, 'work_ceiling_kept'));
});
