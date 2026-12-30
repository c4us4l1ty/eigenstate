// M2 orbital calibration: statistics, ordinal comparisons, and opt-in native
// timing instrumentation. The measurements are evidence, not a cost assertion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  affinePredict, compareRankings, fitAffine, measuredWinners, predictedWinners, standardDeviation, summarizeSamples,
} from '../src/calibration.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import { parse } from '../src/parser.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-calibration-test-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const PROGRAM = `
  space s { x: int in [1, 3] }
  constraint positive { cfg.x > 0 }
  eigenstate { space s subject to [positive] minimize cfg.x as work strategy grid mode all }
`;

const MEMO_PROGRAM = `
  @derive Memo
  fn twice(x: int) -> int { return x * 2 }
  space s { x: int in [1, 3] }
  eigenstate { space s minimize twice(cfg.x) as work strategy grid mode all }
`;

function nativeRecord(output) {
  const line = output.split('\n').map((value) => value.trim()).find((value) => value.startsWith('{'));
  assert.ok(line, 'native output contains a search record');
  return JSON.parse(line);
}

test('calibration: sample summaries retain spread and do not alias input samples', () => {
  const samples = [4, 1, 3, 100];
  const summary = summarizeSamples(samples);
  assert.equal(summary.median_ms, 4);
  assert.equal(summary.mean_ms, 27);
  assert.equal(summary.standard_deviation_ms, standardDeviation(samples));
  assert.equal(summary.standard_error_ms, summary.standard_deviation_ms / 2);
  assert.equal(summary.median_absolute_deviation_ms, 3);
  assert.deepEqual(summary.samples_ms, samples);
  assert.notEqual(summary.samples_ms, samples);
  assert.throws(() => summarizeSamples([]), /at least one sample/);
});

test('calibration: affine fitting is explicit and prediction uncertainty is retained', () => {
  const model = fitAffine([
    { logical_work: 0, median_ms: 1 },
    { logical_work: 1, median_ms: 3 },
    { logical_work: 2, median_ms: 5 },
    { logical_work: 3, median_ms: 7 },
  ]);
  assert.equal(model.intercept, 1);
  assert.equal(model.slope, 2);
  assert.equal(model.r_squared, 1);
  assert.equal(model.residual_standard_deviation, 0);
  assert.deepEqual(affinePredict(model, 4), { predicted: 9, prediction_uncertainty: 0 });
  assert.throws(() => fitAffine([{ logical_work: 1, median_ms: 1 }]), /at least two/);
  assert.throws(() => fitAffine([
    { logical_work: 1, median_ms: 1 }, { logical_work: 1, median_ms: 2 },
  ]), /distinct predictor/);

  const withPredictionUncertainty = compareRankings([
    { id: 'a', logical_work: 1, median_ms: 1, uncertainty_ms: 0, prediction_uncertainty_ms: 0.1 },
    { id: 'b', logical_work: 2, median_ms: 1.15, uncertainty_ms: 0, prediction_uncertainty_ms: 0.1 },
  ], 'logical_work');
  assert.equal(withPredictionUncertainty.uncertainty_ties, 1);
  assert.equal(withPredictionUncertainty.pairs[0].prediction_uncertainty_ms, 0.2);
});

test('calibration: ordinal comparison keeps agreements, contradictions, and uncertainty ties distinct', () => {
  const candidates = [
    { id: 'a', logical_work: 1, median_ms: 1, uncertainty_ms: 0.1 },
    { id: 'b', logical_work: 2, median_ms: 2, uncertainty_ms: 0.1 },
    { id: 'c', logical_work: 2, median_ms: 2.05, uncertainty_ms: 0.1 },
  ];
  const agreement = compareRankings(candidates);
  assert.equal(agreement.agreements, 2);
  assert.equal(agreement.contradictions, 0);
  assert.equal(agreement.model_ties, 1);
  assert.equal(agreement.matches, true);
  assert.deepEqual(predictedWinners(candidates), ['a']);

  const contradiction = compareRankings([
    { id: 'a', logical_work: 1, median_ms: 5, uncertainty_ms: 0.1 },
    { id: 'b', logical_work: 2, median_ms: 1, uncertainty_ms: 0.1 },
  ]);
  assert.equal(contradiction.contradictions, 1);
  assert.equal(contradiction.matches, false);

  const tie = compareRankings([
    { id: 'a', logical_work: 1, median_ms: 1, uncertainty_ms: 0.1 },
    { id: 'b', logical_work: 2, median_ms: 1.15, uncertainty_ms: 0.1 },
  ]);
  assert.equal(tie.uncertainty_ties, 1);
  assert.equal(tie.contradictions, 0);
  assert.equal(tie.matches, false, 'an all-tie comparison is inconclusive, not a win');
});

test('calibration: measured winners use combined uncertainty and retain exact ties', () => {
  const candidates = [
    { id: 'best', median_ms: 1, uncertainty_ms: 0.2 },
    { id: 'tie', median_ms: 1, uncertainty_ms: 0 },
    { id: 'within', median_ms: 1.3, uncertainty_ms: 0.2 },
    { id: 'outside', median_ms: 1.5, uncertainty_ms: 0 },
  ];
  assert.deepEqual(measuredWinners(candidates), ['best', 'tie', 'within']);
});

test('calibration: invalid uncertainty is rejected even when predictions tie', () => {
  const candidates = [
    { id: 'a', logical_work: 1, median_ms: 1, uncertainty_ms: -1 },
    { id: 'b', logical_work: 1, median_ms: 1, uncertainty_ms: 1 },
  ];
  assert.throws(() => measuredWinners(candidates), /finite non-negative number/);
  assert.throws(() => compareRankings(candidates), /finite non-negative number/);
  assert.throws(() => measuredWinners([
    { id: 'bad', median_ms: Number.NaN, uncertainty_ms: 0 },
  ]), /non-finite measurement/);
});

test('calibration: per-config timing instrumentation is opt-in and leaves ordinary Rust unchanged', () => {
  const ordinary = compileRust(parse(PROGRAM), { source: 'calibration-test' });
  const disabled = compileRust(parse(PROGRAM), { source: 'calibration-test', measurePerConfig: false });
  assert.equal(disabled, ordinary);
  assert.ok(!ordinary.includes('EIG_TIMING'));
  assert.ok(!ordinary.includes('timing_samples'));
  const instrumented = compileRust(parse(PROGRAM), { source: 'calibration-test', measurePerConfig: true });
  assert.ok(instrumented.includes('EIG_TIMING'));
  assert.ok(instrumented.includes('std::time::Instant::now()'));
});

test('calibration: certified searches refuse per-config instrumentation instead of emitting no samples', () => {
  const certified = `
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }
  `;
  assert.throws(
    () => compileRust(parse(certified), { measurePerConfig: true }),
    /measurePerConfig is available only for grid and subsample/,
  );
});

test('calibration: memo caches are reset only for per-candidate measurement', () => {
  const ordinary = compileRust(parse(MEMO_PROGRAM), { source: 'memo-calibration-test' });
  const instrumented = compileRust(parse(MEMO_PROGRAM), {
    source: 'memo-calibration-test', measurePerConfig: true,
  });
  assert.ok(!ordinary.includes('eig_reset_memo_caches'));
  assert.ok(instrumented.includes('fn eig_reset_memo_caches()'));
  assert.ok(instrumented.includes('eig_reset_memo_caches();'));
  assert.ok(instrumented.includes('c.borrow_mut().clear()'));
});

test('calibration: instrumented memo search preserves ordinary results', () => {
  if (!detectRustc()) return;
  const ordinary = compileNative(compileRust(parse(MEMO_PROGRAM), {
    source: 'memo-calibration-ordinary', resolution: 4,
  }), { out: join(work, 'memo-calibration-ordinary') });
  const instrumented = compileNative(compileRust(parse(MEMO_PROGRAM), {
    source: 'memo-calibration-instrumented', resolution: 4, measurePerConfig: true,
  }), { out: join(work, 'memo-calibration-instrumented') });
  const signature = (output) => {
    const line = output.split('\n').map((value) => value.trim()).find((value) => value.includes('"space"'));
    assert.ok(line);
    return JSON.parse(line).eigenstates
      .map((entry) => ({ config: entry.config, objective: entry.objective }))
      .sort((a, b) => a.config.x - b.config.x);
  };
  const ordinaryOutput = execFileSync(ordinary.binary, { encoding: 'utf8' });
  const instrumentedOutput = execFileSync(instrumented.binary, {
    encoding: 'utf8', env: { ...process.env, EIG_CALIBRATION_ROUND: '1' },
  });
  assert.deepEqual(signature(instrumentedOutput), signature(ordinaryOutput));
  assert.equal(instrumentedOutput.split('\n').filter((line) => line.startsWith('EIG_TIMING ')).length, 3);
});

test('calibration: native timing records cover each admissible configuration', () => {
  if (!detectRustc()) return;
  const built = compileNative(compileRust(parse(PROGRAM), {
    source: 'calibration-test', resolution: 4, measurePerConfig: true,
  }), { out: join(work, 'calibration-program') });
  const output = execFileSync(built.binary, { encoding: 'utf8' });
  const timings = output.split('\n').filter((line) => line.startsWith('EIG_TIMING '));
  assert.equal(timings.length, 3);
  const parsed = timings.map((line) => {
    const fields = line.split(/\s+/);
    assert.equal(fields.length, 4);
    assert.ok(Number(fields[3]) >= 0);
    return [Number(fields[1]), Number(fields[2])];
  });
  assert.deepEqual(parsed, [[0, 0], [0, 1], [0, 2]]);
  const record = output.split('\n').map((line) => line.trim()).find((line) => line.startsWith('{'));
  assert.ok(record);
  assert.equal(JSON.parse(record).returned, 3);

  const rotated = execFileSync(built.binary, {
    encoding: 'utf8',
    env: { ...process.env, EIG_CALIBRATION_ROUND: '1' },
  });
  const rotatedIndices = rotated.split('\n')
    .filter((line) => line.startsWith('EIG_TIMING '))
    .map((line) => Number(line.split(/\s+/)[2]));
  assert.deepEqual(rotatedIndices, [1, 2, 0], 'calibration rounds rotate the evaluation order');
});

test('calibration: rotated timing preserves stable tie winners', () => {
  if (!detectRustc()) return;
  const tied = `
    space s { x: int in [1, 3] }
    eigenstate { space s minimize 0 as zero strategy grid mode one }
  `;
  const ordinary = compileNative(compileRust(parse(tied), { resolution: 2 }), {
    out: join(work, 'tie-ordinary'),
  });
  const instrumented = compileNative(compileRust(parse(tied), {
    resolution: 2, measurePerConfig: true,
  }), { out: join(work, 'tie-instrumented') });
  const expected = nativeRecord(execFileSync(ordinary.binary, { encoding: 'utf8' }))
    .eigenstates.map((entry) => entry.config);
  for (const round of [0, 1, 2]) {
    const output = execFileSync(instrumented.binary, {
      encoding: 'utf8', env: { ...process.env, EIG_CALIBRATION_ROUND: String(round) },
    });
    assert.deepEqual(nativeRecord(output).eigenstates.map((entry) => entry.config), expected,
      `round ${round} must not change the first enumeration-order tie`);
  }
});

test('calibration: rotation does not reorder observable search effects', () => {
  if (!detectRustc()) return;
  const effectful = `
    fn mark(x: int) -> int { print x return x }
    space s { x: int in [0, 2] }
    eigenstate { space s minimize mark(cfg.x) as y strategy grid mode all }
  `;
  const ordinary = compileNative(compileRust(parse(effectful), {
    resolution: 2, source: 'effect-rotation',
  }), { out: join(work, 'effect-ordinary') });
  const instrumented = compileNative(compileRust(parse(effectful), {
    resolution: 2, source: 'effect-rotation', measurePerConfig: true,
  }), { out: join(work, 'effect-instrumented') });
  const expected = execFileSync(ordinary.binary, { encoding: 'utf8' });
  for (const round of [0, 1, 2]) {
    const output = execFileSync(instrumented.binary, {
      encoding: 'utf8', env: { ...process.env, EIG_CALIBRATION_ROUND: String(round) },
    });
    const withoutTimings = output.split('\n')
      .filter((line) => !line.startsWith('EIG_TIMING ')).join('\n');
    assert.equal(withoutTimings, expected, `round ${round} changed observable evaluation order`);
  }
});

test('calibration: subsample rotation stays in range and preserves sampled order', () => {
  if (!detectRustc()) return;
  const sampled = `
    space s { x: int in [0, 5] }
    eigenstate { space s minimize cfg.x as work strategy subsample 3 mode all }
  `;
  const ordinary = compileNative(compileRust(parse(sampled), { resolution: 6 }), {
    out: join(work, 'subsample-ordinary'),
  });
  const instrumented = compileNative(compileRust(parse(sampled), {
    resolution: 6, measurePerConfig: true,
  }), { out: join(work, 'subsample-instrumented') });
  const expected = nativeRecord(execFileSync(ordinary.binary, { encoding: 'utf8' }));
  for (const round of [0, 1, 4, 7]) {
    const output = execFileSync(instrumented.binary, {
      encoding: 'utf8', env: { ...process.env, EIG_CALIBRATION_ROUND: String(round) },
    });
    const actual = nativeRecord(output);
    assert.deepEqual({
      total: actual.total,
      considered: actual.considered,
      admissible: actual.admissible,
      returned: actual.returned,
      eigenstates: actual.eigenstates.map((entry) => ({ config: entry.config, objective: entry.objective })),
    }, {
      total: expected.total,
      considered: expected.considered,
      admissible: expected.admissible,
      returned: expected.returned,
      eigenstates: expected.eigenstates.map((entry) => ({ config: entry.config, objective: entry.objective })),
    }, `round ${round} must preserve the ordinary sampled result`);
    assert.equal(output.split('\n').filter((line) => line.startsWith('EIG_TIMING ')).length, 3);
  }
});
