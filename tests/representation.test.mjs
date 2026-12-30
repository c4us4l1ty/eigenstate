// Representation Evolution with an executable witness (ARCHITECTURE-v1 §8
// I4, Appendix B; M5 slices a–c).
//
// The journal already recorded witnesses and refused representation
// promotion without an executable verifier; what was missing was a verifier
// that exists. `src/representation.mjs` is it, for the one fully specified
// representation change: Cartesian RK4 state <-> orbital elements advanced
// by Kepler's equation. These tests hold the whole chain:
//
//   1. the two retained programs print the same observable at the canonical
//      case, in both engines (interpreter here; native lowering is pinned
//      by tests/examples.test.mjs);
//   2. the witness builder measures a differential over the declared domain
//      and the verifier recomputes it — tampered numbers fail;
//   3. the payload tie-in executes the retained elements program and holds
//      its printed position to the model within ε;
//   4. the candidate promotes through the journal with the named verifier
//      (library and CLI) and rolls back to the Cartesian realization
//      byte-identically.
//
// The M5 *gate* (a structural realization beating hand-written candidates on
// three workloads) is deliberately not claimed here: this closes the witness
// schema's executable verifier and the first Appendix B candidate, with its
// measurements recorded. See docs/PROMOTION-v0.1.md.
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
import {
  MU_EARTH_KM3_S2, ORBITAL_CASE, ORBITAL_DOMAIN_SPEC, ORBITAL_TOLERANCE_KM,
  buildOrbitalElementsWitness, verifyOrbitalElementsWitness,
  elementsToCartesian, cartesianToElements, elementsPropagate, rk4Propagate,
  witnessVerifierByName,
} from '../src/representation.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin/eigenstate.mjs');
const CARTESIAN = readFileSync(join(ROOT, 'examples/representation_cartesian.es'), 'utf8');
const ELEMENTS = readFileSync(join(ROOT, 'examples/representation_elements.es'), 'utf8');
const work = mkdtempSync(join(tmpdir(), 'es-representation-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

function runFile(source, name) {
  const file = join(work, name);
  writeFileSync(file, source);
  const r = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').map((l) => Number(l.trim()));
}

test('representation: both retained programs print the same observable at the canonical case', () => {
  const [cx, cy] = runFile(CARTESIAN, 'cartesian.es');
  const [ex, ey] = runFile(ELEMENTS, 'elements.es');
  const diff = Math.hypot(cx - ex, cy - ey);
  assert.ok(diff <= ORBITAL_TOLERANCE_KM, `final positions differ by ${diff} km`);
  // And both match the verifier's model, not just each other.
  const model = elementsPropagate(
    { a_km: ORBITAL_CASE.a_km, e: ORBITAL_CASE.e, omega_rad: ORBITAL_CASE.omega_rad, m0_rad: ORBITAL_CASE.m0_rad },
    ORBITAL_CASE.t_s);
  assert.ok(Math.hypot(ex - model.x, ey - model.y) <= ORBITAL_TOLERANCE_KM);
});

test('representation: phi round-trips Cartesian -> elements -> Cartesian over the domain', () => {
  for (const a_km of ORBITAL_DOMAIN_SPEC.a_km) {
    for (const e of ORBITAL_DOMAIN_SPEC.e) {
      const s0 = elementsToCartesian(a_km, e, 0.9, 2.0);
      const el = cartesianToElements(s0);
      assert.ok(Math.abs(el.a_km - a_km) < 1e-6, `a: ${el.a_km} vs ${a_km}`);
      assert.ok(Math.abs(el.e - e) < 1e-9, `e: ${el.e} vs ${e}`);
      const back = elementsToCartesian(el.a_km, el.e, el.omega_rad, el.m0_rad);
      assert.ok(Math.hypot(back.x - s0.x, back.y - s0.y) < 1e-6);
    }
  }
});

test('representation: the built witness measures within tolerance and verifies executably', async () => {
  const witness = buildOrbitalElementsWitness({});
  assert.equal(validateWitness(witness), witness);
  assert.equal(witness.differential.samples.length, 144);
  assert.ok(witness.differential.maxError < 1e-6,
    `measured max error ${witness.differential.maxError} km should be far inside eps`);
  assert.ok(witness.bound.maxError <= witness.tolerance);
  const payload = { kind: 'eigenstate-source', text: ELEMENTS, digest: recordDigest(ELEMENTS) };
  const result = await verifyOrbitalElementsWitness(witness, { payload });
  assert.equal(result.status, 'pass');
  assert.equal(result.payloadExecuted, true);
  assert.equal(result.maxError, witness.differential.maxError);
});

test('representation: tampered witness numbers fail recomputation, not just schema', async () => {
  const witness = buildOrbitalElementsWitness({});
  const tamperedSample = structuredClone(witness);
  tamperedSample.differential.samples[3].error = 1e-12;
  // Re-digest so schema validation passes; only recomputation can catch this.
  const { digest: _d1, ...diffBody } = tamperedSample.differential;
  tamperedSample.differential = { ...diffBody, digest: recordDigest(diffBody) };
  await assert.rejects(() => verifyOrbitalElementsWitness(tamperedSample, null),
    /do not match recomputation/);

  const tamperedBound = structuredClone(witness);
  tamperedBound.bound.maxError = 1e-12;
  const { digest: _d2, ...boundBody } = tamperedBound.bound;
  tamperedBound.bound = { ...boundBody, digest: recordDigest(boundBody) };
  await assert.rejects(() => verifyOrbitalElementsWitness(tamperedBound, null),
    /bound maxError .* does not match recomputation/);

  const wrongPair = structuredClone(witness);
  wrongPair.from = 'elements';
  wrongPair.to = 'cartesian';
  await assert.rejects(() => verifyOrbitalElementsWitness(wrongPair, null),
    /bound to cartesian -> elements/);

  assert.throws(() => witnessVerifierByName('candidate-supplied'),
    /unknown witness verifier 'candidate-supplied'; available verifiers: orbital-elements/);

  // A non-finite tolerance would make every `error > tolerance` comparison
  // false — the verifier refuses it itself, not only via promotion's schema.
  const nanTolerance = structuredClone(witness);
  nanTolerance.tolerance = Number.NaN;
  await assert.rejects(() => verifyOrbitalElementsWitness(nanTolerance, null),
    /tolerance must be a finite non-negative number/);
});

test('representation: a payload that prints the wrong orbit fails the tie-in', async () => {
  const witness = buildOrbitalElementsWitness({});
  const wrong = { kind: 'eigenstate-source', text: 'fn main { print 0.0 print 0.0 }', digest: recordDigest('fn main { print 0.0 print 0.0 }') };
  await assert.rejects(() => verifyOrbitalElementsWitness(witness, { payload: wrong }),
    /payload final position disagrees/);
});

test('representation: F3 box enclosures are recorded per cell and contain the point maps', () => {
  const witness = buildOrbitalElementsWitness({});
  const cells = witness.bound.enclosure.boxEnclosures;
  // Cells between consecutive spec values: (3-1)(4-1)(3-1)(4-1).
  assert.equal(cells.length, 36);
  // The bound is the worst cell total, and each cell's analytic term is
  // enclosed at the cell's own a_hi, not the global a_max.
  const worst = Math.max(...cells.map((c) => c.halvingMaxKm + c.newtonBoundKm));
  assert.equal(witness.bound.maxError, worst);
  for (const cell of cells) {
    assert.equal(cell.newtonBoundKm, cell.box.a_km[1] * ORBITAL_DOMAIN_SPEC.newton_tolerance_rad);
    assert.ok(cell.conversion.x[0] <= cell.conversion.x[1] && cell.advance.y[0] <= cell.advance.y[1]);
    // The recorded enclosures contain the point maps at every cell vertex.
    for (const a_km of cell.box.a_km) for (const e of cell.box.e) {
      for (const omega_rad of cell.box.omega_rad) for (const m0_rad of cell.box.m0_rad) {
        const s0 = elementsToCartesian(a_km, e, omega_rad, m0_rad);
        assert.ok(s0.x >= cell.conversion.x[0] && s0.x <= cell.conversion.x[1]
          && s0.y >= cell.conversion.y[0] && s0.y <= cell.conversion.y[1],
        `conversion enclosure misses vertex a=${a_km} e=${e} omega=${omega_rad} M0=${m0_rad}`);
        const tt = ORBITAL_DOMAIN_SPEC.t_fraction_of_period * 2 * Math.PI * Math.sqrt(a_km ** 3 / MU_EARTH_KM3_S2);
        const adv = elementsPropagate({ a_km, e, omega_rad, m0_rad }, tt);
        assert.ok(adv.x >= cell.advance.x[0] && adv.x <= cell.advance.x[1]
          && adv.y >= cell.advance.y[0] && adv.y <= cell.advance.y[1],
        `advance enclosure misses vertex a=${a_km} e=${e} omega=${omega_rad} M0=${m0_rad}`);
      }
    }
  }
});

test('representation: tampered box enclosures fail recomputation (F3)', async () => {
  const witness = buildOrbitalElementsWitness({});
  const tampered = structuredClone(witness);
  tampered.bound.enclosure.boxEnclosures[0].advance.x[1] *= 1.5;
  const { digest: _d, ...boundBody } = tampered.bound;
  tampered.bound = { ...boundBody, digest: recordDigest(boundBody) };
  await assert.rejects(() => verifyOrbitalElementsWitness(tampered, null),
    /box enclosures do not match recomputation/);
});

test('representation: an epsilon below the measured bound is refused by name (F3 exit)', async () => {
  const measured = buildOrbitalElementsWitness({});
  const tooStrict = buildOrbitalElementsWitness({ tolerance: measured.bound.maxError / 4 });
  await assert.rejects(() => verifyOrbitalElementsWitness(tooStrict, null), /exceeds tolerance/);
  // The CLI refuses the same promotion before any verifier runs: the schema
  // layer names the tolerance relation, and the exit is non-zero.
  const dir = join(work, 'eps-journal');
  const candidate = candidateFor(ELEMENTS, 'representation_elements.es', 'representation', tooStrict);
  const file = join(work, 'eps-candidate.json');
  writeFileSync(file, JSON.stringify(candidate, null, 2));
  const r = spawnSync(process.execPath, [CLI, 'promote', file, '--promotion', dir, '--by', 'eps-test',
    '--reason', 'epsilon below measured bound', '--witness-verifier', 'orbital-elements'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /tolerance/);
});

/** Observable digests: what each side actually prints over the domain. */
function observableDigest(propagate) {
  const positions = [];
  const mu = MU_EARTH_KM3_S2;
  for (const a_km of ORBITAL_DOMAIN_SPEC.a_km) {
    for (const e of ORBITAL_DOMAIN_SPEC.e) {
      for (const omega_rad of ORBITAL_DOMAIN_SPEC.omega_rad) {
        for (const m0_rad of ORBITAL_DOMAIN_SPEC.m0_rad) {
          const el = { a_km, e, omega_rad, m0_rad };
          const t = ORBITAL_DOMAIN_SPEC.t_fraction_of_period * 2 * Math.PI * Math.sqrt(a_km ** 3 / mu);
          const p = propagate(el, t);
          positions.push([p.x, p.y]);
        }
      }
    }
  }
  return recordDigest({ observable: 'position_km_after_t', domain: ORBITAL_DOMAIN_SPEC, positions });
}

function candidateFor(source, name, change, witness) {
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  const payload = { kind: 'eigenstate-source', text: source, digest: recordDigest(source) };
  const cartesianDigest = observableDigest((el, t) => rk4Propagate(
    elementsToCartesian(el.a_km, el.e, el.omega_rad, el.m0_rad), t, ORBITAL_DOMAIN_SPEC.rk4_steps));
  const elementsDigest = observableDigest((el, t) => elementsPropagate(el, t));
  const evidence = {
    obligations: [
      { name: 'witness-differential', status: 'statically_checked', required: 'statically_checked' },
      { name: 'units', status: 'statically_checked', required: 'statically_checked' },
    ],
    tests: [
      { name: 'representation differential + native lowering (tests/representation.test.mjs)', status: 'pass', digest: recordDigest('representation-tests') },
      { name: 'examples contract (tests/examples.test.mjs)', status: 'pass', digest: recordDigest('examples-contract') },
    ],
    crucible: { corpus: 'orbital', status: 'pass', noRegression: true, digest: recordDigest('crucible-orbital') },
  };
  if (witness) {
    evidence.witnessDigest = recordDigest(witness);
    evidence.phiDigest = witness.phi.digest;
  }
  return {
    format: CANDIDATE_FORMAT,
    ir: recordDigest(serializeEsir(buildEsir(ast, { checked: true, source: name }))),
    realization: payload.digest,
    payload,
    semantics: change === 'representation' ? elementsDigest : cartesianDigest,
    previousSemantics: change === 'representation' ? cartesianDigest : cartesianDigest,
    change,
    origin: {
      source: `examples/${name}`,
      sourceDigest: sourceDigest(source),
      lineage: lineageDigest(buildLineage(ast)),
    },
    evidence,
    measurements: witness
      ? {
        differential_samples: witness.differential.samples.length,
        differential_max_error_km: witness.differential.maxError,
        bound_max_error_km: witness.bound.maxError,
        tolerance_km: witness.tolerance,
        rk4_evaluations_per_propagate: ORBITAL_DOMAIN_SPEC.rk4_steps,
      }
      : { rk4_evaluations_per_propagate: ORBITAL_CASE.rk4_steps },
    witness: witness ?? null,
    admission: { decision: 'promote', by: 'representation-test', reason: 'Appendix B witness' },
  };
}

test('representation: promote Cartesian, promote elements with verifier, roll back byte-identical', async () => {
  const dir = join(work, 'journal');
  const store = openPromotion(dir);
  const witness = buildOrbitalElementsWitness({});
  const cartesianCandidate = candidateFor(CARTESIAN, 'representation_cartesian.es', 'realization', null);
  const first = await store.promote(cartesianCandidate);
  assert.equal(first.status, 'promoted');

  const elementsCandidate = candidateFor(ELEMENTS, 'representation_elements.es', 'representation', witness);
  // Without the executable verifier the gate refuses, however good the JSON looks.
  await assert.rejects(() => store.promote(elementsCandidate),
    /executable witness verifier; record it as a hypothesis/);
  const second = await store.promote(elementsCandidate, { verifyWitness: verifyOrbitalElementsWitness });
  assert.equal(second.status, 'promoted');
  assert.equal(second.entry.verification.status, 'pass');
  assert.equal(second.entry.verification.payloadExecuted, true);
  assert.equal(store.current(), second.candidate);
  assert.equal(store.readRealization(second.candidate).text, ELEMENTS);

  const rolled = await store.rollback(first.candidate, {
    admission: { decision: 'rollback', by: 'representation-test', reason: 'restore Cartesian realization' },
  });
  assert.equal(rolled.status, 'rolled_back');
  assert.equal(store.current(), first.candidate);
  assert.equal(store.readRealization(first.candidate).text, CARTESIAN);
  const replayed = store.replay();
  assert.equal(replayed.current, first.candidate);
  assert.equal(replayed.records, 3);
});

test('representation: the CLI promotes with --witness-verifier and refuses without it', () => {
  const dir = join(work, 'cli-journal');
  const witness = buildOrbitalElementsWitness({});
  const candidate = candidateFor(ELEMENTS, 'representation_elements.es', 'representation', witness);
  const file = join(work, 'elements-candidate.json');
  writeFileSync(file, JSON.stringify(candidate, null, 2));
  const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

  const refused = runCli(['promote', file, '--promotion', dir, '--by', 'cli-test', '--reason', 'try']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr + refused.stdout, /executable witness verifier/);

  const unknown = runCli(['promote', file, '--promotion', dir, '--by', 'cli-test', '--reason', 'try',
    '--witness-verifier', 'nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr + unknown.stdout, /unknown witness verifier 'nope'/);

  const ok = runCli(['promote', file, '--promotion', dir, '--by', 'cli-test',
    '--reason', 'Appendix B witness verified', '--witness-verifier', 'orbital-elements', '--json']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const doc = JSON.parse(ok.stdout);
  assert.equal(doc.status, 'promoted');
  assert.equal(doc.entry.verification.status, 'pass');

  const verify = runCli(['verify', dir, '--json']);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).current, doc.candidate);
});
