// Structural witnesses, promotable (ARCHITECTURE-v1 §8 I4, M5;
// docs/PROMOTION-v0.1.md "Representation witness").
//
// The M5 gate (tests/structural_gate.test.mjs) judges *search results*: does a
// structural realization beat the hand-written candidates on three workloads?
// That is a statement about a benchmark run. This suite holds the different
// statement the journal needs — that the witness is an artifact a *shipped
// verifier* can recompute, so a structural candidate can be promoted rather
// than merely recorded. `structural-workload` is the second named verifier in
// `REPRESENTATION_VERIFIERS`; before it, only `orbital-elements` existed and a
// structural witness had nowhere to go.
//
// What is held here:
//
//   1. every declared workload builds a schema-valid witness the registry's
//      verifier recomputes to the same numbers;
//   2. the numbers are the recomputation's — tampered samples, differential,
//      bound and domain are all refused by name, not by schema;
//   3. a bound tighter than the truth is refused (the argument must cover it);
//   4. an unsound member is refused at build time rather than witnessed;
//   5. the payload tie-in executes the program and refuses one that returns a
//      different member than the witness claims;
//   6. a structural candidate promotes end to end through the journal — library
//      and CLI — with the named verifier, and is refused without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, serializeEsir } from '../src/esir.mjs';
import { buildLineage } from '../src/lineage.mjs';
import {
  CANDIDATE_FORMAT, recordDigest, sourceDigest, lineageDigest,
  validateWitness, validatePromotion, openPromotion,
} from '../src/promotion.mjs';
import { REPRESENTATION_VERIFIERS, witnessVerifierByName } from '../src/representation.mjs';
import {
  STRUCTURAL_WITNESS_KINDS, STRUCTURAL_WITNESS_SPECS,
  buildStructuralWitness, verifyStructuralWitness,
} from '../src/structural-witness.mjs';
import {
  indexWorkTable, referenceTotal, seriesWorkTable, traverseJs,
} from '../src/structural.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin/eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-structural-witness-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

const sourceOf = (workload) => readFileSync(join(ROOT, STRUCTURAL_WITNESS_SPECS[workload].file), 'utf8');

/** Deep clone so a tamper test cannot leak into another test's witness. */
const clone = (value) => JSON.parse(JSON.stringify(value));

/** The observable each realization must agree on, as one digest. */
function observableDigest(workload) {
  if (workload === 'particle-partition') {
    return recordDigest({ observable: 'pair_sum', total: traverseJs(3).total, reference: referenceTotal() });
  }
  if (workload === 'index-lookup') {
    return recordDigest({ observable: 'per_query_hits', table: indexWorkTable() });
  }
  return recordDigest({ observable: 'series_sum', table: seriesWorkTable() });
}

test('structural-witness: the registry ships two named verifiers, and rejects unknown names', () => {
  assert.deepEqual(Object.keys(REPRESENTATION_VERIFIERS).sort(), ['orbital-elements', 'structural-workload']);
  assert.equal(witnessVerifierByName('structural-workload'), verifyStructuralWitness);
  assert.throws(() => witnessVerifierByName('structural'), /unknown|no verifier|not a/i);
});

test('structural-witness: every workload builds a valid witness the registry verifier recomputes', async () => {
  const expected = {
    'particle-partition': { member: { cells: 3 }, maxError: 3.552713678800501e-15 },
    'index-lookup': { member: { buckets: 32 }, maxError: 0 },
    'series-truncation': { member: { depth: 18 }, maxError: 7.62939453125e-06 },
  };
  assert.deepEqual(STRUCTURAL_WITNESS_KINDS.slice().sort(), Object.keys(expected).sort());
  const verify = witnessVerifierByName('structural-workload');
  for (const workload of STRUCTURAL_WITNESS_KINDS) {
    const witness = buildStructuralWitness({ workload });
    validateWitness(witness);
    const verdict = await verify(witness);
    assert.equal(verdict.status, 'pass', workload);
    assert.equal(verdict.verifier, 'structural-workload');
    assert.equal(verdict.payloadExecuted, false, 'no candidate was supplied, so nothing ran');
    assert.deepEqual(verdict.member, expected[workload].member, workload);
    assert.equal(verdict.maxError, expected[workload].maxError, workload);
    assert.ok(verdict.boundError >= verdict.maxError, `${workload}: the bound must cover the measured differential`);
    assert.ok(verdict.maxError <= witness.tolerance, workload);
    // The digest the journal records is the witness's, not the verdict's.
    assert.equal(verdict.witnessDigest, recordDigest(witness), workload);
  }
});

test('structural-witness: the two realizations agree on the observable at the shipped member', () => {
  for (const workload of STRUCTURAL_WITNESS_KINDS) {
    const witness = buildStructuralWitness({ workload });
    assert.ok(witness.differential.maxError <= witness.tolerance,
      `${workload}: ${witness.differential.maxError} > ${witness.tolerance}`);
    assert.ok(witness.domain.resolution >= 1, workload);
    assert.equal(witness.domain.spec.workload, workload);
    // phi/inverse are declared maps with kinds the verifier is bound to.
    assert.equal(typeof witness.phi.map.kind, 'string', workload);
    assert.equal(typeof witness.inverse.map.kind, 'string', workload);
  }
});

test('structural-witness: a recorded differential that is not the recomputation\u2019s is refused', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  witness.differential.maxError += 1e-3;
  await assert.rejects(() => verifyStructuralWitness(witness), /differential maxError .* does not match/);
});

test('structural-witness: a tampered sample fails recomputation, not schema', async () => {
  const witness = buildStructuralWitness({ workload: 'index-lookup' });
  assert.equal(validateWitness(witness), witness); // still schema-valid
  witness.differential.samples[0].error += 1e-9;
  await assert.rejects(() => verifyStructuralWitness(witness), /recorded differential samples do not match/);
});

test('structural-witness: dropping the skipped-pair probes shrinks the resolution and is refused', async () => {
  // The partition witness's probes *are* the skipped cell pairs: a witness that
  // forgot to record them would claim a smaller domain than the one it covers.
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  assert.equal(witness.domain.resolution, witness.differential.samples.length);
  assert.ok(witness.bound.enclosure.skipped_cell_pairs > 0, 'the winning member must actually skip pairs');
  witness.differential.samples = witness.differential.samples.slice(0, 1);
  await assert.rejects(() => verifyStructuralWitness(witness), /samples do not match|resolution/);
});

test('structural-witness: a bound tighter than the truth is refused by name', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  witness.bound.maxError = 0; // the box argument alone does not cover float re-association
  await assert.rejects(() => verifyStructuralWitness(witness), /bound maxError 0 does not match the analytic bound/);

  const honest = buildStructuralWitness({ workload: 'particle-partition' });
  assert.ok(honest.bound.maxError >= honest.differential.maxError);
  // And a bound *looser* than tolerance is not admissible either.
  honest.bound.maxError = honest.tolerance * 10;
  await assert.rejects(() => verifyStructuralWitness(honest), /bound maxError .* does not match/);
});

test('structural-witness: the domain digest binds the member, so a relabelled witness is refused', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  witness.domain.spec.cells = 4; // cells: 4 is a real member, just not this witness's
  await assert.rejects(() => verifyStructuralWitness(witness), /domain digest does not match/);
});

test('structural-witness: a member outside the declared space is refused before measurement', async () => {
  await assert.rejects(() => verifyStructuralWitness({
    ...buildStructuralWitness({ workload: 'index-lookup' }), domain: { spec: { workload: 'index-lookup', buckets: 7 } },
  }), /buckets = 7 is not a member of the declared space/);
});

test('structural-witness: an unknown or undeclared workload is refused by name', async () => {
  await assert.rejects(() => verifyStructuralWitness({
    ...buildStructuralWitness({ workload: 'particle-partition' }),
    domain: { spec: { workload: 'suffix-automaton', depth: 3 } },
  }), /declared structural workload|unknown structural workload/);
  assert.throws(() => buildStructuralWitness({ workload: 'suffix-automaton' }),
    /unknown structural workload 'suffix-automaton'/);
});

test('structural-witness: a member whose differential exceeds tolerance is refused at build time', () => {
  // depth 16 truncates a 1e-5-tolerance series at ~3e-5: measuring it would
  // produce a witness the verifier must reject, so the builder refuses first.
  assert.throws(() => buildStructuralWitness({ workload: 'series-truncation', member: { depth: 16 } }),
    /not sound|unsound|exceeds/);
  // And the same claim built honestly still passes, so the refusal is the
  // member's, not the workload's.
  assert.equal(buildStructuralWitness({ workload: 'series-truncation' }).differential.maxError, 7.62939453125e-06);
});

test('structural-witness: the payload must return the member the witness claims', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  const text = sourceOf('index-lookup'); // runs, but returns {buckets: 32}
  const payload = { kind: 'eigenstate-source', text, digest: recordDigest(text) };
  await assert.rejects(() => verifyStructuralWitness(witness, { payload }),
    /payload returns cells = 32, but the witness claims 3/);
});

test('structural-witness: a payload whose search space excludes the member is refused', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  const narrowed = sourceOf('particle-partition').replace('cells: int in [1, 6]', 'cells: int in [4, 6]');
  assert.notEqual(narrowed, sourceOf('particle-partition'), 'the search declaration must be present to narrow');
  const payload = { kind: 'eigenstate-source', text: narrowed, digest: recordDigest(narrowed) };
  await assert.rejects(() => verifyStructuralWitness(witness, { payload }),
    /payload returns cells = 4, but the witness claims 3/);
});

test('structural-witness: a payload of the right member passes and is recorded as executed', async () => {
  const witness = buildStructuralWitness({ workload: 'particle-partition' });
  const text = sourceOf('particle-partition');
  const payload = { kind: 'eigenstate-source', text, digest: recordDigest(text) };
  const verdict = await verifyStructuralWitness(witness, { payload });
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.payloadExecuted, true);
});

// ---------------------------------------------------------------------------
// The journal
// ---------------------------------------------------------------------------

function candidateFor(workload) {
  const text = sourceOf(workload);
  const ast = parse(text);
  assert.deepEqual(checkProgram(ast).errors, []);
  const witness = buildStructuralWitness({ workload });
  const payload = { kind: 'eigenstate-source', text, digest: recordDigest(text) };
  // A structural change is journaled as `representation`: the retained program's
  // map from inputs to observables changed (same answers, different algorithm),
  // and the witness is what says the observable did not.
  const observable = observableDigest(workload);
  return {
    format: CANDIDATE_FORMAT,
    ir: recordDigest(serializeEsir(buildEsir(ast, { checked: true, source: STRUCTURAL_WITNESS_SPECS[workload].file }))),
    realization: payload.digest,
    payload,
    semantics: observable,
    previousSemantics: observable,
    change: 'representation',
    origin: {
      source: STRUCTURAL_WITNESS_SPECS[workload].file,
      sourceDigest: sourceDigest(text),
      lineage: lineageDigest(buildLineage(ast)),
    },
    evidence: {
      obligations: [
        { name: 'witness-differential', status: 'statically_checked', required: 'statically_checked' },
        { name: 'units', status: 'statically_checked', required: 'statically_checked' },
      ],
      tests: [
        { name: 'structural witness recomputation (tests/structural_witness.test.mjs)', status: 'pass', digest: recordDigest('structural-witness-tests') },
        { name: 'structural gate (bench/structural_gate.mjs)', status: 'pass', digest: recordDigest('structural-gate') },
      ],
      crucible: { corpus: 'structural', status: 'pass', noRegression: true, digest: recordDigest('crucible-structural') },
      witnessDigest: recordDigest(witness),
      phiDigest: witness.phi.digest,
    },
    measurements: {
      differential_samples: witness.differential.samples.length,
      differential_max_error: witness.differential.maxError,
      bound_max_error: witness.bound.maxError,
      tolerance: witness.tolerance,
    },
    witness,
    admission: { decision: 'promote', by: 'structural-witness-test', reason: 'M5 structural witness' },
  };
}

test('structural-witness: a structural candidate promotes through the journal and rolls back', async () => {
  const dir = join(work, 'journal');
  const store = openPromotion(dir);
  // A first realization is needed for the rollback below to have somewhere to
  // land: the journal restores a retained candidate, it does not empty itself.
  const first = await store.promote(candidateFor('series-truncation'),
    { verifyWitness: witnessVerifierByName('structural-workload') });
  assert.equal(first.status, 'promoted');
  const candidate = candidateFor('index-lookup');
  validatePromotion(candidate, { verifyWitness: witnessVerifierByName('structural-workload') });
  // Without the named verifier the gate refuses before anything else runs: the
  // witness is a hypothesis until a shipped implementation recomputes it.
  await assert.rejects(() => store.promote(candidate),
    /executable witness verifier; record it as a hypothesis/);

  const promoted = await store.promote(candidate, { verifyWitness: witnessVerifierByName('structural-workload') });
  assert.equal(promoted.status, 'promoted');
  assert.equal(promoted.entry.verification.status, 'pass');
  assert.equal(promoted.entry.verification.verifier, 'structural-workload');
  assert.equal(promoted.entry.verification.payloadExecuted, true);
  assert.equal(promoted.entry.verification.maxError, 0);
  assert.equal(promoted.entry.verification.member.buckets, 32);
  assert.equal(store.current(), promoted.candidate);
  assert.equal(store.readRealization(promoted.candidate).text, sourceOf('index-lookup'));

  const replayed = store.replay();
  assert.equal(replayed.current, promoted.candidate);
  assert.equal(replayed.records, 2);
  assert.equal(replayed.entries.length, 2);

  const rolled = await store.rollback(first.candidate, {
    admission: { decision: 'rollback', by: 'structural-witness-test', reason: 'restore truncation realization' },
  });
  assert.equal(rolled.status, 'rolled_back');
  assert.equal(store.current(), first.candidate);
  assert.equal(store.readRealization(first.candidate).text, sourceOf('series-truncation'));
  assert.equal(store.replay().records, 3);
});

test('structural-witness: the CLI promotes with --witness-verifier structural-workload and refuses without it', () => {
  const candidate = candidateFor('series-truncation');
  const file = join(work, 'truncation-candidate.json');
  writeFileSync(file, JSON.stringify(candidate, null, 2), 'utf8');

  const refused = spawnSync(process.execPath, [CLI, 'promote', file, '--promotion', join(work, 'cli-refused'),
    '--by', 'structural-witness-test', '--reason', 'no verifier'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr + refused.stdout, /verifier|hypothesis/i);

  const accepted = spawnSync(process.execPath, [CLI, 'promote', file, '--promotion', join(work, 'cli-accepted'),
    '--by', 'structural-witness-test', '--reason', 'M5 structural witness',
    '--witness-verifier', 'structural-workload', '--json'], { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  const result = JSON.parse(accepted.stdout);
  assert.equal(result.status, 'promoted');
  assert.equal(result.entry.verification.verifier, 'structural-workload');
  assert.equal(result.entry.verification.payloadExecuted, true);

  const unknown = spawnSync(process.execPath, [CLI, 'promote', file, '--promotion', join(work, 'cli-unknown'),
    '--by', 'structural-witness-test', '--reason', 'typo', '--witness-verifier', 'structural'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr + unknown.stdout, /unknown witness verifier 'structural'/);
});
