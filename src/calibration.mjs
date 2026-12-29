// Eigenstate — calibration evidence helpers (M2).
//
// Calibration helpers are benchmark-local. They can check an ordinal logical
// work ranking or an explicitly fitted affine timing model without turning a
// logical operation count into a canonical wall-clock claim. The helpers retain
// pairwise disagreements and uncertainty-aware ties instead of hiding them
// behind one aggregate score.

import { median } from './measure.mjs';

export function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function standardDeviation(values) {
  if (values.length < 2) return null;
  const avg = mean(values);
  const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Robust location and spread for one candidate's repeated timings. */
export function summarizeSamples(samples) {
  if (!samples.length) throw new Error('summarizeSamples: at least one sample is required');
  const med = median(samples);
  const deviations = samples.map((value) => Math.abs(value - med));
  const sd = standardDeviation(samples);
  return {
    median_ms: med,
    mean_ms: mean(samples),
    standard_deviation_ms: sd,
    standard_error_ms: sd === null ? null : sd / Math.sqrt(samples.length),
    median_absolute_deviation_ms: median(deviations),
    min_ms: Math.min(...samples),
    max_ms: Math.max(...samples),
    samples_ms: [...samples],
  };
}

/**
 * Fit the benchmark-local affine calibration y = intercept + slope*x.
 * This is deliberately separate from the language's logical-work objective:
 * the fit is evidence about measurements, not a new canonical cost model.
 */
export function fitAffine(candidates, xKey = 'logical_work', yKey = 'median_ms') {
  if (candidates.length < 2) throw new Error('fitAffine: at least two candidates are required');
  const xs = candidates.map((candidate) => candidate[xKey]);
  const ys = candidates.map((candidate) => candidate[yKey]);
  if (xs.some((value) => !Number.isFinite(value)) || ys.some((value) => !Number.isFinite(value))) {
    throw new Error('fitAffine: samples and predictors must be finite numbers');
  }
  const n = candidates.length;
  const meanX = xs.reduce((sum, value) => sum + value, 0) / n;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / n;
  const sxx = xs.reduce((sum, value) => sum + (value - meanX) ** 2, 0);
  if (sxx === 0) throw new Error('fitAffine: at least two distinct predictor values are required');
  const sxy = xs.reduce((sum, value, index) => sum + (value - meanX) * (ys[index] - meanY), 0);
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const residuals = ys.map((value, index) => value - (intercept + slope * xs[index]));
  const residualSumSquares = residuals.reduce((sum, value) => sum + value * value, 0);
  const residualStandardDeviation = n > 2 ? Math.sqrt(residualSumSquares / (n - 2)) : null;
  const totalSumSquares = ys.reduce((sum, value) => sum + (value - meanY) ** 2, 0);
  return {
    intercept,
    slope,
    residual_standard_deviation: residualStandardDeviation,
    r_squared: totalSumSquares === 0 ? null : 1 - residualSumSquares / totalSumSquares,
    n,
    mean_x: meanX,
    sxx,
  };
}

/** Predict a calibrated value and its calibration uncertainty at one x. */
export function affinePredict(model, x) {
  if (!Number.isFinite(x)) throw new Error('affinePredict: x must be finite');
  const predictionUncertainty = model.residual_standard_deviation === null ? null
    : model.residual_standard_deviation
      * Math.sqrt(1 / model.n + (x - model.mean_x) ** 2 / model.sxx);
  return {
    predicted: model.intercept + model.slope * x,
    prediction_uncertainty: predictionUncertainty,
  };
}

function compareValues(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function uncertaintyOf(value, label) {
  if (value === undefined || value === null) return 0;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite non-negative number`);
  }
  return value;
}

/**
 * Compare an ordinal model's predicted values with measured times.
 *
 * Pairs whose predicted values are equal are model ties and are not forced
 * into an arbitrary order. For other pairs, a measured difference no larger
 * than the combined reported uncertainties is an uncertainty-aware tie, not a
 * contradiction. The caller supplies robust measured uncertainty (the benchmark
 * uses median absolute deviation), plus optional affine prediction uncertainty;
 * standard error remains available in each summary.
 * `matches` requires at least one decisive agreement and no decisive
 * contradiction; all inconclusive pairs remain visible in the report.
 */
export function compareRankings(candidates, predictedKey = 'logical_work', measuredKey = 'median_ms') {
  const result = {
    agreements: 0,
    contradictions: 0,
    uncertainty_ties: 0,
    model_ties: 0,
    pairs: [],
  };
  const uncertainties = candidates.map((candidate) => {
    if (!Number.isFinite(candidate[predictedKey]) || !Number.isFinite(candidate[measuredKey])) {
      throw new Error(`compareRankings: candidate '${candidate.id}' has a non-finite prediction or measurement`);
    }
    return {
      measured: uncertaintyOf(candidate.uncertainty_ms, `uncertainty_ms for '${candidate.id}'`),
      prediction: uncertaintyOf(candidate.prediction_uncertainty_ms, `prediction_uncertainty_ms for '${candidate.id}'`),
    };
  });
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      const predicted = compareValues(a[predictedKey], b[predictedKey]);
      if (predicted === 0) {
        result.model_ties += 1;
        continue;
      }
      const measured = compareValues(a[measuredKey], b[measuredKey]);
      const aMeasuredUncertainty = uncertainties[i].measured;
      const bMeasuredUncertainty = uncertainties[j].measured;
      const aPredictionUncertainty = uncertainties[i].prediction;
      const bPredictionUncertainty = uncertainties[j].prediction;
      const uncertainty = aMeasuredUncertainty + bMeasuredUncertainty
        + aPredictionUncertainty + bPredictionUncertainty;
      const difference = Math.abs(a[measuredKey] - b[measuredKey]);
      const pair = {
        a: a.id,
        b: b.id,
        predicted_order: predicted,
        measured_order: measured,
        measured_difference_ms: a[measuredKey] - b[measuredKey],
        measured_uncertainty_ms: aMeasuredUncertainty + bMeasuredUncertainty,
        prediction_uncertainty_ms: aPredictionUncertainty + bPredictionUncertainty,
        combined_uncertainty_ms: uncertainty,
      };
      if (difference <= uncertainty) {
        result.uncertainty_ties += 1;
        pair.disposition = 'uncertainty_tie';
      } else if (predicted === measured) {
        result.agreements += 1;
        pair.disposition = 'agreement';
      } else {
        result.contradictions += 1;
        pair.disposition = 'contradiction';
      }
      result.pairs.push(pair);
    }
  }
  result.matches = result.contradictions === 0 && result.agreements > 0;
  result.method = 'pairwise ordinal comparison; equal predictions are model ties; differences within combined reported uncertainties are uncertainty ties';
  return result;
}

/** The best predicted candidate set, retaining all exact ties. */
export function predictedWinners(candidates, predictedKey = 'logical_work') {
  if (!candidates.length) return [];
  const best = Math.min(...candidates.map((candidate) => candidate[predictedKey]));
  return candidates.filter((candidate) => candidate[predictedKey] === best).map((candidate) => candidate.id);
}

/** The measured best candidate set within the combined reported uncertainty. */
export function measuredWinners(candidates, measuredKey = 'median_ms', uncertaintyKey = 'uncertainty_ms') {
  if (!candidates.length) return [];
  const values = candidates.map((candidate) => {
    if (!Number.isFinite(candidate[measuredKey])) {
      throw new Error(`measuredWinners: candidate '${candidate.id}' has a non-finite measurement`);
    }
    return {
      id: candidate.id,
      measured: candidate[measuredKey],
      uncertainty: uncertaintyOf(candidate[uncertaintyKey], `${uncertaintyKey} for '${candidate.id}'`),
    };
  });
  const bestValue = Math.min(...values.map((candidate) => candidate.measured));
  const bestCandidates = values.filter((candidate) => candidate.measured === bestValue);
  // Exact ties can carry different uncertainty. Use the largest best-set
  // uncertainty so the result does not depend on candidate iteration order.
  const bestUncertainty = Math.max(...bestCandidates.map((candidate) => candidate.uncertainty));
  return values
    .filter((candidate) => candidate.measured === bestValue
      || candidate.measured - bestValue <= candidate.uncertainty + bestUncertainty)
    .map((candidate) => candidate.id);
}
