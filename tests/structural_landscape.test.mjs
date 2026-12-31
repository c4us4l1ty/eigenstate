// Second L1 landscape — structural index search
// (FRONTIER App. A.1 Innovation V, ROADMAP step 6, M5/M6).
//
// L2's exit test needs workloads that reward *different* operators. The orbital
// landscape cannot supply one: its fitness is the step count and accuracy
// improves monotonically in it, so the cheapest admissible genome is always the
// smallest and only `steps-halve` can earn admission credit (measured in
// `tests/evolution_operators.test.mjs` history; ROADMAP step 6 records it).
//
// `bench/evolution_structural.mjs` is the second landscape, and it is a
// different shape by construction: the M5 hash-bucket index has an **interior**
// optimum (352 counted operations at b32, worse at b24 and b48). What this file
// holds:
//
//   1. the optimum really is interior, and the loop's work table is the model's
//      — a landscape nobody can point at is not a landscape;
//   2. variation is typed: every operator stays inside the declared space, and
//      grows/shrinks from the ends clamp instead of escaping;
//   3. the loop judges *programs*, not formulas: every genome is rendered,
//      executed through the CLI and read back; a program whose printed work
//      disagrees with the model, or whose answers disagree with the reference
//      scan, is inadmissible — both tampers are exercised here, because the
//      first version of this landscape printed the reference scan's answers and
//      passed any index at all;
//   4. the loop reaches the interior optimum from the author's seeds (b8, b16),
//      journals its admissions, and finds a member outside the generator;
//   5. it is deterministic under a seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { indexWorkTable, scanLookupJs } from '../src/structural.mjs';
import {
  BUCKETS, CONTRACT, DEFAULT_SEED, MEMBERS, OPERATORS, ROLES, SEED_GENOMES, UNIFORM_POLICY,
  applyOperator, evaluateStructuralGenome, renderStructuralGenome, roleOf,
  runStructuralEvolution, workOf,
} from '../bench/evolution_structural.mjs';
import { contractDigest } from '../src/meta.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-structural-landscape-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

test('structural landscape: the optimum is interior and the table is the model\u2019s', () => {
  const table = indexWorkTable();
  const byBuckets = Object.fromEntries(table.rows.map((row) => [row.buckets, row.work]));
  assert.deepEqual(MEMBERS.map((name) => BUCKETS[name]), Object.keys(byBuckets).map(Number));

  const best = Math.min(...table.rows.map((row) => row.work));
  const bestRows = table.rows.filter((row) => row.work === best);
  assert.equal(bestRows.length, 1, 'a unique optimum, or "the optimum" is not a thing');
  assert.equal(bestRows[0].buckets, 32);
  // Interior, not a boundary: the ends are strictly worse, which is the whole
  // reason a second operator role can pay here.
  assert.ok(byBuckets[8] > byBuckets[32] && byBuckets[64] > byBuckets[32]);
  assert.ok(byBuckets[24] > byBuckets[32] && byBuckets[48] > byBuckets[32]);
  assert.ok(table.scan.work > best, 'the index must beat the reference scan');

  // The loop's fast table must equal the model, genome by genome.
  for (const member of MEMBERS) {
    const row = table.rows.find((candidate) => candidate.buckets === BUCKETS[member]);
    assert.equal(workOf({ scheme: 'index', member }), row.work, member);
  }
  assert.equal(workOf({ scheme: 'scan', member: 'b32' }), table.scan.work);
});

test('structural landscape: variation is typed and cannot leave the declared space', () => {
  assert.deepEqual([...ROLES], ['shrink', 'grow', 'swap']);
  assert.deepEqual([...OPERATORS], ['buckets-coarser', 'buckets-finer', 'scheme-swap']);
  assert.deepEqual(OPERATORS.map(roleOf), [...ROLES]);

  const coarse = applyOperator({ scheme: 'index', member: 'b24' }, 'buckets-coarser');
  assert.deepEqual(coarse, { scheme: 'index', member: 'b16' });
  const finer = applyOperator({ scheme: 'index', member: 'b24' }, 'buckets-finer');
  assert.deepEqual(finer, { scheme: 'index', member: 'b32' });

  // Clamping, not escaping: the ends are walls.
  assert.deepEqual(applyOperator({ scheme: 'index', member: 'b8' }, 'buckets-coarser'),
    { scheme: 'index', member: 'b8' });
  assert.deepEqual(applyOperator({ scheme: 'index', member: 'b64' }, 'buckets-finer'),
    { scheme: 'index', member: 'b64' });

  const swapped = applyOperator({ scheme: 'index', member: 'b24' }, 'scheme-swap');
  assert.equal(swapped.scheme, 'scan');
  assert.deepEqual(applyOperator(swapped, 'scheme-swap'), { scheme: 'index', member: 'b24' });
  // Growing from a scan genome returns to the index: a scan has no bucket count
  // to grow, and silently inventing one would be untracked variation.
  assert.equal(applyOperator(swapped, 'buckets-finer').scheme, 'index');

  assert.throws(() => applyOperator({ scheme: 'index', member: 'b32' }, 'buckets-double'),
    /unknown structural operator/);
  assert.throws(() => applyOperator({ scheme: 'index', member: 'b17' }, 'buckets-finer'),
    /not in the declared space/);
});

test('structural landscape: the program prints its own realization, and both ways of being wrong are refused', () => {
  const ok = evaluateStructuralGenome({ scheme: 'index', member: 'b32' });
  assert.equal(ok.admissible, true, ok.detail ?? '');
  assert.equal(ok.work, 352);
  assert.deepEqual(ok.answers, { checksum: scanLookupJs().checksum, found: scanLookupJs().found });

  // The rendered program must print the genome's realization. The first version
  // of this landscape printed the *reference scan's* answers on both sides of the
  // comparison, which made every index admissible — including broken ones.
  const source = renderStructuralGenome({ scheme: 'index', member: 'b32' });
  assert.match(source, /print indexed_lookup\(b32\)\.work/);
  assert.match(source, /print indexed_lookup\(b32\)\.checksum/);
  assert.match(source, /print indexed_lookup\(b32\)\.found/);

  // Wrong answers: the index adds up values it should not.
  const wrongAnswers = source.replace('checksum = checksum + value(order[j])',
    'checksum = checksum + value(order[j]) + 1');
  const answers = evaluateStructuralGenome({ scheme: 'index', member: 'b32' }, wrongAnswers);
  assert.equal(answers.admissible, false);
  assert.equal(answers.reason, 'answer-mismatch');

  // Wrong work: the program solves a different genome than the one it claims.
  const wrongMember = source.replace('indexed_lookup(b32)', 'indexed_lookup(b16)');
  const model = evaluateStructuralGenome({ scheme: 'index', member: 'b32' }, wrongMember);
  assert.equal(model.admissible, false);
  assert.equal(model.reason, 'model-mismatch');
  assert.match(model.detail, /printed 384 work, model says 352/);

  // The reference realization is admissible, just expensive.
  const scan = evaluateStructuralGenome({ scheme: 'scan', member: 'b32' });
  assert.equal(scan.admissible, true);
  assert.equal(scan.work, indexWorkTable().scan.work);
});

test('structural landscape: the loop reaches the interior optimum from the author\u2019s seeds', async () => {
  const dir = mkdtempSync(join(work, 'run-'));
  const report = await runStructuralEvolution({ journalDir: dir });
  try {
    assert.deepEqual([...SEED_GENOMES].map((g) => g.member), ['b8', 'b16']);
    // The report carries the contract the loop ran under, and it is the same
    // object (same digest) an L3 run starts from — so L3 extends this loop's
    // contract instead of restating one that could drift from it.
    assert.equal(report.contract.digest, contractDigest(CONTRACT));
    assert.equal(report.contract.fitness_ordering.kind, 'ascending_work');
    assert.equal(report.incumbent.work, 352);
    assert.equal(report.incumbent.genome.member, 'b32');
    // The optimum is not something the author wrote down.
    assert.equal(report.incumbent.outsideGenerator, true);
    assert.ok(report.admissions.some((a) => a.outsideGenerator));
    // Every improving step was the grow role, which is the point: this
    // landscape's winning direction is the opposite of the orbital one's.
    const credited = OPERATORS.filter((name) => report.operatorStats[name].credit > 0);
    assert.deepEqual(credited, ['buckets-finer']);
    assert.ok(report.operatorStats['buckets-finer'].credit > 0);
    assert.equal(report.journalReplay.records, report.admissions.length);
    assert.deepEqual(report.config.operatorPolicy, [...UNIFORM_POLICY]);
    assert.equal(report.config.seed, DEFAULT_SEED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structural landscape: same seed, same run', async () => {
  const a = mkdtempSync(join(work, 'det-a-'));
  const b = mkdtempSync(join(work, 'det-b-'));
  try {
    const first = await runStructuralEvolution({ journalDir: a, generations: 3, maxEvaluations: 20 });
    const second = await runStructuralEvolution({ journalDir: b, generations: 3, maxEvaluations: 20 });
    assert.equal(second.digest, first.digest);
    assert.deepEqual(second.incumbent.genome, first.incumbent.genome);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('structural landscape: an operator policy that starves the grow role cannot reach the optimum', async () => {
  // The counterfactual that makes the credit claim mean something: withhold the
  // operator that pays and the loop stalls short of b32.
  const dir = mkdtempSync(join(work, 'starved-'));
  try {
    const report = await runStructuralEvolution({
      journalDir: dir,
      operatorPolicy: [1, 0, 1], // shrink, no grow, swap
      generations: 4,
    });
    assert.notEqual(report.incumbent?.genome.member, 'b32');
    assert.ok(report.incumbent.work > 352);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
