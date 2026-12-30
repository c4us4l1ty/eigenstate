// Evolution loop L1 (ROADMAP step 6, FRONTIER F4; M6 first evidence).
//
// A finite, labelled run — not open-ended evolution (L2+ gated behind
// this exit test). These tests hold the mechanism end to end:
//   1. the run improves its incumbent across generations *offline*:
//      rk4@4000 (seed) -> rk4@2000 -> rk4@1000, each admission recorded
//      in the promotion journal, the last ones outside the author's
//      generator (the F4 exit test, answered by the lineage itself);
//   2. every evaluated candidate carries a logged disposition with a
//      kill reason where rejected (error-over-eps, duplicate-semantics);
//   3. novelty is the declared digest-distance rule, recorded per
//      admission (Candidate != Evidence != Admission stays separate:
//      selection, evidence, and journal admission are distinct records);
//   4. the run is deterministic under its declared seed, and the fixed
//      evaluation budget is enforced with budget-exhausted kills.
//
// Numbers pinned here are the deterministic outputs of the declared
// seed + rule (bench/evolution_loop.mjs measured them first); if the
// rule constants change, update both together.
//
// Placement: full suite only (like native_parity/crucible_corpus) — each
// candidate evaluation is a fresh interpreter subprocess, so the file
// costs tens of seconds; the fast suite stays fast.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { openPromotion } from '../src/promotion.mjs';
import {
  runEvolution, renderGenome, SEED_GENOMES, OPERATORS, DEFAULT_SEED, EPS_KM, WORKLOADS,
} from '../bench/evolution_loop.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-evolution-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

const genomeKey = (g) => `${g.integrator}@${g.steps}`;

test('evolution L1: finite run improves the incumbent through journal admissions', async () => {
  const journalDir = join(work, 'journal-main');
  const report = await runEvolution({ journalDir });

  assert.equal(report.finite, true);
  assert.equal(report.label, 'F4 evolution loop L1 — finite run');
  assert.equal(report.config.seed, DEFAULT_SEED);
  assert.equal(report.config.epsKm, EPS_KM);
  assert.equal(report.evaluations, 18);

  // The admission chain: seed first, then two improvements the author
  // never wrote down (outsideGenerator is the F4 exit question).
  assert.deepEqual(report.admissions.map((a) => genomeKey(a.genome)),
    ['rk4@4000', 'rk4@2000', 'rk4@1000']);
  assert.deepEqual(report.admissions.map((a) => a.operator),
    ['seed', report.admissions[1].operator, report.admissions[2].operator]);
  assert.equal(report.admissions[0].outsideGenerator, false);
  assert.equal(report.admissions[1].outsideGenerator, true);
  assert.equal(report.admissions[2].outsideGenerator, true);
  for (const a of report.admissions.slice(1)) {
    assert.ok(OPERATORS.includes(a.operator), `admission via declared operator ${a.operator}`);
    assert.ok(a.parentGenome, 'admission records its parent genome (lineage)');
  }

  // Novelty under the declared digest-distance rule, per admission.
  assert.equal(report.admissions[0].novelty, null);
  assert.equal(report.admissions[1].novelty, 0.9375);
  assert.equal(report.admissions[2].novelty, 0.875);

  assert.equal(genomeKey(report.incumbent.genome), 'rk4@1000');
  assert.equal(report.incumbent.outsideGenerator, true);
  assert.ok(report.incumbent.errorKm > 0 && report.incumbent.errorKm < 1e-9,
    `incumbent error ${report.incumbent.errorKm} km must be far inside eps ${EPS_KM}`);

  // The journal is the admission record: replay finds the incumbent,
  // and the retained payload is the evolved program (1000 steps).
  const store = openPromotion(journalDir);
  const replay = store.replay();
  assert.equal(replay.records, 3);
  assert.equal(replay.current, report.incumbent.candidate);
  const incumbentText = store.readRealization(report.incumbent.candidate).text;
  assert.deepEqual(checkProgram(parse(incumbentText)).errors, []);
  assert.match(incumbentText, /fn case_steps\(\) -> int \{ return 1000 \}/);

  // Every evaluation is accounted for in the disposition log.
  const kills = {};
  for (const d of report.dispositions) {
    assert.ok(OPERATORS.includes(d.operator) || d.operator === 'seed');
    if (d.disposition === 'killed') kills[d.reason] = (kills[d.reason] || 0) + 1;
  }
  assert.deepEqual(kills, { 'error-over-eps': 5, 'duplicate-semantics': 8 });
  assert.equal(
    report.dispositions.filter((d) => d.disposition === 'admitted').length,
    report.admissions.length,
  );
});

test('evolution L1: same seed, same run (deterministic digest, fresh journal)', async () => {
  // Reduced geometry keeps this test's subprocess evaluations small; the
  // digest still covers config + admissions + dispositions, so equality
  // here is the same determinism claim as at full size.
  const config = { generations: 2, populationSize: 3, offspringPerParent: 2 };
  const first = await runEvolution({ journalDir: join(work, 'journal-det-a'), ...config });
  const second = await runEvolution({ journalDir: join(work, 'journal-det-b'), ...config });
  assert.equal(second.digest, first.digest);
  assert.ok(first.evaluations > 0 && first.admissions.length >= 1);
});

test('evolution L1: the fixed evaluation budget is enforced with logged kills', async () => {
  const report = await runEvolution({
    journalDir: join(work, 'journal-budget'),
    maxEvaluations: 5,
  });
  assert.equal(report.evaluations, 5);
  assert.ok(report.dispositions.some((d) => d.reason === 'budget-exhausted'),
    'unevaluated offspring must be logged as budget-exhausted, not silently dropped');
});

test('evolution L1: seeds are the whole generator (incumbent provenance)', () => {
  assert.deepEqual(SEED_GENOMES.map(genomeKey), ['rk4@4000', 'euler@4000']);
});

test('evolution L1: declared workloads are data, and the default renders byte-identically', () => {
  const genome = { integrator: 'rk4', steps: 4000 };
  const source = renderGenome(genome);
  // The default workload is the one the loop shipped with: its case constants
  // must render exactly as the hard-coded header did, or every recorded digest
  // moves and L1 is no longer reproducible.
  assert.match(source, /fn case_a\(\) -> real<km> \{ return 7200\.0 \}/);
  assert.match(source, /fn case_e\(\) -> real \{ return 0\.2 \}/);
  assert.match(source, /fn case_omega\(\) -> real \{ return 0\.7 \}/);
  assert.match(source, /fn case_m0\(\) -> real \{ return 1\.1 \}/);
  assert.match(source, /fn case_time_s\(\) -> real<s> \{ return 1500\.0 \}/);

  const eccentric = renderGenome(genome, 'orbital-cartesian-eccentric');
  assert.notEqual(eccentric, source);
  assert.match(eccentric, /fn case_a\(\) -> real<km> \{ return 26560\.0 \}/);
  assert.match(eccentric, /fn case_e\(\) -> real \{ return 0\.7 \}/);
  assert.match(eccentric, /fn case_time_s\(\) -> real<s> \{ return 3600\.0 \}/);
  // Everything else is the same program shape: a workload changes the case, not
  // the genome, the operators or the fitness rule.
  const normalize = (text) => text.replace(/fn case_(a|e|omega|m0|time_s)\(\) -> [^\n]*\n/g, 'CASE\n');
  assert.equal(normalize(eccentric), normalize(source));

  assert.deepEqual(Object.keys(WORKLOADS).sort(), ['orbital-cartesian-eccentric', 'orbital-cartesian-rk4']);
  assert.throws(() => renderGenome(genome, 'orbital-hyperbolic'), /unknown workload 'orbital-hyperbolic'/);
});

test('evolution L1: the workload decides admissibility, and the report records which one ran', async () => {
  const dir = mkdtempSync(join(work, 'workload-journal-'));
  const report = await runEvolution({
    journalDir: dir,
    workload: 'orbital-cartesian-eccentric',
    generations: 1,
    maxEvaluations: 2,
  });
  assert.equal(report.config.workload, 'orbital-cartesian-eccentric');
  assert.equal(report.config.epsKm, WORKLOADS['orbital-cartesian-eccentric'].toleranceKm);
  assert.equal(report.config.workloads === undefined, true, 'the L1 report names its one workload');
  await assert.rejects(() => runEvolution({ journalDir: join(dir, 'bad'), workload: 'nope' }),
    /unknown workload 'nope'/);
});
