// Eigenstate — orbital ranking calibration (M2).
//
// A benchmark-local affine model calibrates the existing logical work values
// against measured milliseconds on calibration rounds. It does not change the
// canonical objective (logical work); it is the named evidence source for the
// canonical `work_model` calibration claim in `examples/orbital_design.es`,
// whose provenance fields pin a 2026-12-30 run of this driver. It claims no
// energy model and no portability beyond the named machine/backend. An opt-in native
// instrumentation mode times the real full-grid search loop, buffers one sample
// per admissible configuration, and prints the samples only after the loop.
// Repeated process runs provide calibration and held-out measurement rounds.
//
// Usage:
//   node bench/orbital_calibration.mjs --runs 9 --out /tmp/orbital-calibration.json
//   node bench/orbital_calibration.mjs --runs 9 --require-match

import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { indexSpace } from '../src/solver.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative } from '../src/codegen/native.mjs';
import { runMeasured } from '../src/measure.mjs';
import {
  affinePredict, compareRankings, fitAffine, measuredWinners, predictedWinners, summarizeSamples,
} from '../src/calibration.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_PATH = join(ROOT, 'examples', 'orbital_design.es');

function args(argv) {
  const out = {
    runs: 9,
    resolution: 16,
    out: join(ROOT, 'bench', 'orbital-calibration.json'),
    requireMatch: false,
    keepWork: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--runs') out.runs = Number(argv[++i]);
    else if (flag === '--resolution') out.resolution = Number(argv[++i]);
    else if (flag === '--out') {
      const value = argv[++i];
      out.out = value ? resolve(value) : null;
    } else if (flag === '--require-match') out.requireMatch = true;
    else if (flag === '--keep-work') out.keepWork = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error(`unknown calibration argument '${flag}'`);
  }
  if (!Number.isInteger(out.runs) || out.runs < 1) throw new Error('--runs must be a positive integer');
  if (out.runs < 2) throw new Error('--runs must be at least 2 to provide calibration and held-out rounds');
  if (!Number.isInteger(out.resolution) || out.resolution < 1) throw new Error('--resolution must be a positive integer');
  return out;
}

function checkAst(ast, label) {
  const result = checkProgram(ast);
  if (result.errors.length) throw new Error(`calibration: ${label}: ${result.errors.join('; ')}`);
  return ast;
}

function calibrationSource(source) {
  let out = source.replace('mode one', 'mode all');
  out = out.replace(/\n\s*limit 1/, '');
  if (out === source || !out.includes('mode all')) {
    throw new Error('calibration: could not construct the full-grid probe');
  }
  return out;
}

function parseNativeOutput(stdout) {
  const records = [];
  const timings = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{')) records.push(JSON.parse(trimmed));
    if (trimmed.startsWith('EIG_TIMING ')) {
      const fields = trimmed.split(/\s+/);
      if (fields.length !== 4) throw new Error(`calibration: malformed timing record '${trimmed}'`);
      timings.push({ search: Number(fields[1]), config_index: Number(fields[2]), elapsed_ns: Number(fields[3]) });
    }
  }
  const record = records.find((entry) => entry.space === 'orbital');
  if (!record) throw new Error('calibration: native run emitted no orbital search record');
  return { record, timings };
}

function configKey(config) {
  return `${config.solver}:${config.steps}`;
}

function searchSignature(record) {
  return JSON.stringify({
    total: record.total,
    considered: record.considered,
    admissible: record.admissible,
    returned: record.returned,
    eigenstates: record.eigenstates
      .map((entry) => ({
        config: entry.config,
        objective: entry.objective,
        objectives: entry.objectives,
        constraint_results: entry.constraint_results,
        classification: entry.classification,
      }))
      .sort((a, b) => configKey(a.config).localeCompare(configKey(b.config))),
  });
}

function candidateFromRecord(entry) {
  return {
    id: `${entry.config.solver}-${entry.config.steps}`,
    config: entry.config,
    logical_work: entry.objective,
  };
}

function candidateHoldoutSplit(candidates) {
  // Select by declaration order within each solver family, never by measured
  // time. Every third step count is held out; the remaining candidates fit the
  // affine model. This keeps both solver families and the step range represented.
  const heldOutIds = new Set();
  const solvers = [...new Set(candidates.map((candidate) => candidate.config.solver))].sort();
  for (const solver of solvers) {
    const family = candidates
      .filter((candidate) => candidate.config.solver === solver)
      .sort((a, b) => a.config.steps - b.config.steps || a.id.localeCompare(b.id));
    family.forEach((candidate, index) => {
      if (index % 3 === 2) heldOutIds.add(candidate.id);
    });
  }
  return {
    calibration: candidates.filter((candidate) => !heldOutIds.has(candidate.id)),
    heldOut: candidates.filter((candidate) => heldOutIds.has(candidate.id)),
    heldOutIds: [...heldOutIds].sort(),
  };
}

function rankingView(candidates, samplesKey) {
  return candidates.map((candidate) => {
    const summary = summarizeSamples(candidate[samplesKey]);
    return {
      ...candidate,
      ...summary,
      // MAD is robust to one cold or scheduled-outlier round; retain the
      // standard error alongside it rather than letting that outlier create a
      // large spurious tie.
      uncertainty_ms: summary.median_absolute_deviation_ms ?? summary.standard_error_ms ?? 0,
    };
  });
}

function rankingReport(candidates, samplesKey, rounds, predictedKey = 'logical_work') {
  const view = rankingView(candidates, samplesKey);
  const comparison = compareRankings(view, predictedKey);
  const { pairs, ...summary } = comparison;
  return {
    rounds,
    candidates: view.map((candidate) => ({
      id: candidate.id,
      config: candidate.config,
      logical_work: candidate.logical_work,
      predicted_ms: candidate[predictedKey],
      prediction_uncertainty_ms: candidate.prediction_uncertainty_ms ?? null,
      median_ms: candidate.median_ms,
      mean_ms: candidate.mean_ms,
      standard_deviation_ms: candidate.standard_deviation_ms,
      standard_error_ms: candidate.standard_error_ms,
      median_absolute_deviation_ms: candidate.median_absolute_deviation_ms,
      uncertainty_ms: candidate.uncertainty_ms,
      min_ms: candidate.min_ms,
      max_ms: candidate.max_ms,
      samples_ms: candidate[samplesKey],
    })),
    ranking: summary,
    contradictory_pairs: pairs.filter((pair) => pair.disposition === 'contradiction'),
    predicted_winners: predictedWinners(view, predictedKey),
    measured_winners: measuredWinners(view),
  };
}

const options = args(process.argv.slice(2));
if (options.help) {
  console.log('Usage: node bench/orbital_calibration.mjs [--runs N] [--resolution N] [--out PATH] [--require-match] [--keep-work]');
  process.exit(0);
}

const source = readFileSync(SOURCE_PATH, 'utf8');
checkAst(parse(source), 'orbital_design.es');
const fullGridAst = checkAst(parse(calibrationSource(source)), 'full-grid orbital calibration');
const spaceDecl = fullGridAst.decls.find((decl) => decl.kind === 'Space' && decl.name === 'orbital');
if (!spaceDecl) throw new Error('calibration: orbital space declaration is missing');
const grid = indexSpace(spaceDecl, options.resolution);
const workDir = mkdtempSync(join(tmpdir(), 'es-orbital-calibration-'));
let native;
try {
  const rust = compileRust(fullGridAst, {
    resolution: options.resolution,
    source: 'examples/orbital_design.es',
    measurePerConfig: true,
    // Rotation changes which evaluation is first; constraint reuse evidence is
    // intentionally outside this timing probe's parity contract.
    constraintReuse: false,
  });
  native = compileNative(rust, { out: join(workDir, 'orbital-calibration') });
  const ordinaryNative = compileNative(compileRust(fullGridAst, {
    resolution: options.resolution,
    source: 'examples/orbital_design.es',
    constraintReuse: false,
  }), { out: join(workDir, 'orbital-ordinary') });

  // One warm-up process excludes cold-start and first-call effects. Every later
  // process executes the same complete search and emits one sample per
  // admissible candidate; no candidate is compiled as a separate binary.
  const warm = await runMeasured(native.binary, {
    env: { ...process.env, EIG_CALIBRATION_ROUND: '0' },
  });
  if (warm.status !== 0) throw new Error(`calibration: warm-up failed: ${warm.stderr}`);
  const warmOutput = parseNativeOutput(warm.stdout);
  const { record } = warmOutput;
  const ordinaryRun = await runMeasured(ordinaryNative.binary, {
    env: { ...process.env, EIG_CALIBRATION_ROUND: '0' },
  });
  if (ordinaryRun.status !== 0) throw new Error(`calibration: ordinary parity run failed: ${ordinaryRun.stderr}`);
  const ordinaryRecord = parseNativeOutput(ordinaryRun.stdout).record;
  if (searchSignature(ordinaryRecord) !== searchSignature(record)) {
    throw new Error('calibration: instrumented search results differ from the ordinary native search');
  }
  if (record.mode !== 'all' || record.returned !== record.admissible) {
    throw new Error(`calibration: expected an untruncated full-grid record, got ${JSON.stringify({ mode: record.mode, returned: record.returned, admissible: record.admissible })}`);
  }
  const candidates = record.eigenstates.map(candidateFromRecord);
  if (candidates.length < 2 || candidates.length !== record.admissible) {
    throw new Error(`calibration: expected at least two admissible candidates, got ${candidates.length}`);
  }
  if (warmOutput.timings.length !== candidates.length) {
    throw new Error(`calibration: expected ${candidates.length} timing samples, got ${warmOutput.timings.length}`);
  }
  const byConfig = new Map(candidates.map((candidate) => [configKey(candidate.config), candidate]));
  const seen = new Set();
  for (const timing of warmOutput.timings) {
    if (timing.search !== 0 || !Number.isSafeInteger(timing.config_index)) {
      throw new Error(`calibration: invalid timing record ${JSON.stringify(timing)}`);
    }
    const config = grid.configAt(timing.config_index);
    const candidate = byConfig.get(configKey(config));
    if (!candidate) throw new Error(`calibration: timing index ${timing.config_index} is not an admissible orbital candidate`);
    if (seen.has(candidate.id)) throw new Error(`calibration: duplicate timing for ${candidate.id}`);
    seen.add(candidate.id);
    candidate.grid_index = timing.config_index;
  }
  if (seen.size !== candidates.length || candidates.some((candidate) => candidate.grid_index === undefined)) {
    throw new Error('calibration: timing records did not cover every candidate exactly once');
  }

  const processSamples = [];
  const rssSamples = [];
  for (let round = 0; round < options.runs; round += 1) {
    const result = await runMeasured(native.binary, {
      env: { ...process.env, EIG_CALIBRATION_ROUND: String(round % candidates.length) },
    });
    if (result.status !== 0) throw new Error(`calibration: round ${round + 1} failed: ${result.stderr}`);
    const output = parseNativeOutput(result.stdout);
    if (searchSignature(output.record) !== searchSignature(record) || output.timings.length !== candidates.length) {
      throw new Error(`calibration: round ${round + 1} changed the candidate population or objectives`);
    }
    const roundSeen = new Set();
    for (const timing of output.timings) {
      const config = grid.configAt(timing.config_index);
      const candidate = byConfig.get(configKey(config));
      if (!candidate || candidate.grid_index !== timing.config_index || roundSeen.has(candidate.id)) {
        throw new Error(`calibration: round ${round + 1} has an inconsistent timing index ${timing.config_index}`);
      }
      if (!Number.isFinite(timing.elapsed_ns) || timing.elapsed_ns < 0) {
        throw new Error(`calibration: round ${round + 1} has an invalid elapsed time`);
      }
      candidate.samples_ms ||= [];
      candidate.samples_ms.push(timing.elapsed_ns / 1e6);
      roundSeen.add(candidate.id);
    }
    processSamples.push(result.durationMs);
    if (result.peakRssBytes !== null) rssSamples.push(result.peakRssBytes);
    console.error(`calibration: completed round ${round + 1}/${options.runs}`);
  }

  // Fit only on non-held-out candidates and the first half of the rounds.
  // Disjoint candidates and later rounds are untouched held-out evidence for
  // the predicted-versus-measured ranking check. The canonical logical-work
  // objective is not modified by this fit.
  const calibrationRounds = Math.floor(options.runs / 2);
  const heldOutRounds = options.runs - calibrationRounds;
  for (const candidate of candidates) {
    candidate.calibration_samples_ms = candidate.samples_ms.slice(0, calibrationRounds);
    candidate.held_out_samples_ms = candidate.samples_ms.slice(calibrationRounds);
  }
  const split = candidateHoldoutSplit(candidates);
  if (split.calibration.length < 2 || split.heldOut.length < 2) {
    throw new Error('calibration: both calibration and held-out candidate sets need at least two candidates');
  }
  const allCalibrationView = rankingView(candidates, 'calibration_samples_ms');
  const allHeldOutView = rankingView(candidates, 'held_out_samples_ms');
  const calibrationIds = new Set(split.calibration.map((candidate) => candidate.id));
  const calibrationView = allCalibrationView.filter((candidate) => calibrationIds.has(candidate.id));
  const model = fitAffine(calibrationView);
  const calibratedCandidates = candidates.map((candidate) => {
    const prediction = affinePredict(model, candidate.logical_work);
    return {
      ...candidate,
      calibrated_predicted_ms: prediction.predicted,
      prediction_uncertainty_ms: prediction.prediction_uncertainty,
    };
  });
  const calibratedById = new Map(calibratedCandidates.map((candidate) => [candidate.id, candidate]));
  const calibrationCandidates = split.calibration.map((candidate) => calibratedById.get(candidate.id));
  const heldOutCandidates = split.heldOut.map((candidate) => calibratedById.get(candidate.id));
  const calibration = rankingReport(
    calibrationCandidates, 'calibration_samples_ms', calibrationRounds, 'calibrated_predicted_ms',
  );
  const declaredCalibration = rankingReport(split.calibration, 'calibration_samples_ms', calibrationRounds);
  const heldOut = rankingReport(
    heldOutCandidates, 'held_out_samples_ms', heldOutRounds, 'calibrated_predicted_ms',
  );
  const declaredHeldOut = rankingReport(split.heldOut, 'held_out_samples_ms', heldOutRounds);
  const status = options.runs < 4 ? 'insufficient_samples'
    : heldOut.ranking.matches ? 'calibrated_ranking_consistent_on_held_out'
      : heldOut.ranking.agreements === 0 && heldOut.ranking.contradictions === 0
        ? 'inconclusive_on_held_out'
        : 'calibrated_ranking_falsified_on_held_out';
  const calibrationSummaryById = new Map(allCalibrationView.map((candidate) => [candidate.id, candidate]));
  const heldOutSummaryById = new Map(allHeldOutView.map((candidate) => [candidate.id, candidate]));
  const report = {
    tool: 'eigenstate-orbital-calibration',
    version: '0.1.0',
    status,
    source: 'examples/orbital_design.es',
    resolution: options.resolution,
    runs: options.runs,
    parity: {
      ordinary_vs_instrumented: 'matched',
      compared: 'grid counts and every admissible configuration, objective, constraint result, and classification',
      memo_statistics: 'not compared; cold-cache calibration intentionally changes hit/miss counts',
    },
    probe: {
      transform: 'mode one -> mode all and removal of limit 1 for an untruncated candidate population',
      canonical_source_unchanged: true,
    },
    measured_on: {
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? null,
      node: process.version,
      rustc: { version: native.rustcVersion, via: native.toolchainVia, optLevel: native.optLevel, flags: native.flags },
    },
    calibration_model: {
      kind: 'benchmark_local_ordinary_least_squares_affine',
      predictor: 'logical_work',
      response: 'median_ms',
      intercept_ms: model.intercept,
      slope_ms_per_logical_work: model.slope,
      residual_standard_deviation_ms: model.residual_standard_deviation,
      r_squared: model.r_squared,
      calibration_candidates: model.n,
      held_out_candidates: split.heldOut.length,
      held_out_candidate_ids: split.heldOutIds,
      candidate_selection: 'within each solver family, every third step count (zero-based index 2) is held out; selection uses declarations, not measurements',
      candidate_independence: 'analytic steps are enumeration duplicates; declaration holdout is not an independent-physics-case claim, and later rounds provide repeated measurements',
      mean_logical_work: model.mean_x,
      sxx: model.sxx,
      prediction_uncertainty: 'residual standard deviation * sqrt(1/n + (x-mean_x)^2/sxx)',
      canonical_objective_unchanged: true,
      feeds_canonical_declaration: 'examples/orbital_design.es work_model (calibration "affine-held-out"); the declaration pins the 2026-12-30 run of this driver (tests/cost_calibration.test.mjs)',
    },
    method: {
      kind: 'benchmark_local_affine_ordinal_calibration',
      predicted: 'affine(logical_work), fitted only on calibration rounds; the canonical logical_work objective is unchanged',
      measured: 'per-configuration nanosecond wall time inside the native full-grid search, converted to ms',
      isolation: 'one instrumented native binary; cold memo caches at each candidate boundary; evaluation order rotates by round to balance warm-up effects; process startup excluded from candidate samples',
      uncertainty: 'measured median absolute deviation plus affine prediction uncertainty for pairwise ties; standard deviation and standard error are also retained per candidate',
      uncertainty_note: 'these are explicit pairwise tie thresholds, not a joint confidence interval or a proof of ranking correctness',
      split: 'fit on the non-held-out solver/step candidates and first floor(runs/2) rounds; validate on disjoint held-out candidates and remaining rounds; neither split is used for fitting',
      no_canonical_time_prediction: true,
      no_energy_prediction: true,
    },
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      config: candidate.config,
      grid_index: candidate.grid_index,
      logical_work: candidate.logical_work,
      samples_ms: candidate.samples_ms,
      calibration_samples_ms: candidate.calibration_samples_ms,
      held_out_samples_ms: candidate.held_out_samples_ms,
      calibration_median_ms: calibrationSummaryById.get(candidate.id).median_ms,
      calibration_uncertainty_ms: calibrationSummaryById.get(candidate.id).uncertainty_ms,
      calibration_standard_error_ms: calibrationSummaryById.get(candidate.id).standard_error_ms,
      held_out_median_ms: heldOutSummaryById.get(candidate.id).median_ms,
      held_out_uncertainty_ms: heldOutSummaryById.get(candidate.id).uncertainty_ms,
      held_out_standard_error_ms: heldOutSummaryById.get(candidate.id).standard_error_ms,
    })),
    calibration: {
      ...calibration,
      declared_logical_work_ranking: declaredCalibration.ranking,
      declared_logical_work_contradictory_pairs: declaredCalibration.contradictory_pairs,
    },
    held_out: {
      ...heldOut,
      declared_logical_work_ranking: declaredHeldOut.ranking,
      declared_logical_work_contradictory_pairs: declaredHeldOut.contradictory_pairs,
      declared_logical_work_predicted_winners: declaredHeldOut.predicted_winners,
      declared_logical_work_measured_winners: declaredHeldOut.measured_winners,
    },
    process_observations: {
      note: 'whole-process wall time and peak RSS are retained as context, not used as per-candidate ranking measurements',
      wall_time_ms: processSamples,
      peak_rss_bytes: rssSamples.length ? Math.max(...rssSamples) : null,
    },
    non_claim: 'benchmark-local timing calibration only; the fit does not alter the canonical objective (logical work), operation counts are not wall-clock times, and no energy or portability claim is made. The canonical work_model declaration in examples/orbital_design.es cites a 2026-12-30 run of this driver as its calibration provenance (tests/cost_calibration.test.mjs).',
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, serialized);
    console.error(`calibration: wrote ${options.out}`);
  } else {
    process.stdout.write(serialized);
  }
  console.error(`calibration: ${status}; held-out agreements=${heldOut.ranking.agreements}, contradictions=${heldOut.ranking.contradictions}, uncertainty_ties=${heldOut.ranking.uncertainty_ties}`);
  if (options.requireMatch && (options.runs < 4 || !heldOut.ranking.matches)) process.exitCode = 1;
} finally {
  if (!options.keepWork) rmSync(workDir, { recursive: true, force: true });
  else console.error(`calibration: workspace ${workDir}`);
}
