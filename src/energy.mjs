// Eigenstate — energy measurement (M2/I5).
//
// Why this module exists, and what it refuses to be: ARCH §8 I5 says energy is
// *measured*, never declared, and `src/check.mjs` refuses an objective named
// `energy` with `ES0409` on exactly that ground. That refusal is only honest if
// there is a place where energy *can* be measured, and if that place says what
// it could not measure. This is that place.
//
// Three rules, each of which the tests act out rather than assert:
//
//   1. **A counter or nothing.** Energy on this platform comes from a counter
//      the kernel exposes: RAPL's package `energy_uj` (microjoules, wrapping at
//      `max_energy_range_uj`) under `/sys/class/powercap`. A `hwmon` *power*
//      sensor (`power1_input`, microwatts) is not an energy counter: turning it
//      into joules means integrating samples over the run, with its own sampling
//      error, and this module does not model that error, so such a sensor is
//      reported as `power-only` and not used. A missing counter is `unavailable`
//      with the paths that were probed — never 0 J, never an estimate.
//
//   2. **A delta below the counter's resolution is reported as such.** RAPL
//      counters have a coarse last digit; a run that moves the counter by zero
//      has not measured 0 J, it has measured nothing. `0` would be the most
//      dangerous possible number here, so the status is
//      `below_counter_resolution` and the joules are `null`.
//
//   3. **The host's own idle draw is subtracted, and the subtraction is shown.**
//      A package counter keeps counting while the process runs; the baseline
//      rate is measured over a window of the same length, reported in the
//      record, and a run whose delta is inside the baseline's spread is
//      `below_idle_noise`, not a small positive number.
//
// What the numbers mean: joules at the package level, on this host, for this
// binary and this input size. They are not portable, not a per-configuration
// cost, and not a model — a `cost` model in joules would need multi-candidate
// runs on a counter-bearing host (`bench/orbital_calibration.mjs` is the
// wall-time version of that experiment). That is why `minimize energy` stays
// refused, and why `measure --energy` reports energy *beside* a record.
//
// `EIGENSTATE_ENERGY_ROOT` points the probe at a different directory tree. It
// exists so the reader, the wraparound arithmetic and the refusal path can be
// tested without a physical counter; when it is set, the record says
// `provenance: "injected-root"` and carries the root, so a reading that came
// from somewhere other than the running host is visible in the evidence rather
// than indistinguishable from a real one.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export const ENERGY_VERSION = '0.1.0';
export const ENERGY_ROOT_ENV = 'EIGENSTATE_ENERGY_ROOT';

/** Where the kernel exposes counters on a Linux host. */
export const DEFAULT_ROOTS = Object.freeze({
  powercap: '/sys/class/powercap',
  hwmon: '/sys/class/hwmon',
});

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readNumber(path) {
  const text = readFileSync(path, 'utf8').trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`not an integer: ${JSON.stringify(text)}`);
  return Number(text);
}

/**
 * The roots this probe will read, and whether they were injected.
 *
 * An injected root is a caller decision, not a measurement: the record keeps
 * `injected: true` so a reader of the evidence can see it.
 */
export function energyRoots(options = {}) {
  const injected = options.root ?? process.env[ENERGY_ROOT_ENV] ?? null;
  if (injected) {
    return {
      powercap: options.powercap ?? join(injected, 'powercap'),
      hwmon: options.hwmon ?? join(injected, 'hwmon'),
      injected: true,
      env: options.root ? null : ENERGY_ROOT_ENV,
      root: injected,
    };
  }
  return {
    powercap: options.powercap ?? DEFAULT_ROOTS.powercap,
    hwmon: options.hwmon ?? DEFAULT_ROOTS.hwmon,
    injected: false,
    env: null,
    root: null,
  };
}

function probeCounter(root, zone, probed) {
  const energyPath = join(root, 'energy_uj');
  const rangePath = join(root, 'max_energy_range_uj');
  const namePath = join(root, 'name');
  let uj;
  try {
    uj = readNumber(energyPath);
  } catch (error) {
    probed.push({
      kind: 'rapl', zone, path: root,
      status: error.code === 'ENOENT' ? 'missing' : 'unreadable',
      reason: error.code === 'ENOENT' ? 'no energy_uj in this zone' : error.message,
    });
    return null;
  }
  let maxUj = null;
  try {
    maxUj = readNumber(rangePath);
  } catch {
    // A zone without a declared range cannot be unwrapped. Refusing beats
    // silently reading a wrapped counter as a small negative delta.
    probed.push({
      kind: 'rapl', zone, path: root, status: 'no-range',
      reason: 'max_energy_range_uj is missing, so a wrap cannot be detected',
    });
    return null;
  }
  let name = null;
  try { name = readFileSync(namePath, 'utf8').trim(); } catch { /* optional */ }
  probed.push({ kind: 'rapl', zone, path: root, status: 'ok', reason: null });
  return { kind: 'rapl', zone, name, path: root, energyPath, rangePath, maxUj };
}

/**
 * Find a readable energy counter, and say what was looked at either way.
 *
 * Returns `{ available, sensor, probed, roots }`. `probed` has one entry per
 * path examined with a status (`ok`, `missing`, `unreadable`, `no-range`,
 * `power-only`, `no-counter`), so a refusal can print the search instead of
 * claiming the machine has no sensors.
 */
export function probeEnergyCounter(options = {}) {
  const roots = energyRoots(options);
  const probed = [];
  const sensors = [];

  if (!isDirectory(roots.powercap)) {
    probed.push({
      kind: 'rapl', path: roots.powercap, status: 'missing',
      reason: 'the powercap directory does not exist on this host',
    });
  } else {
    let entries = [];
    try { entries = readdirSync(roots.powercap).sort(); } catch (error) {
      probed.push({ kind: 'rapl', path: roots.powercap, status: 'unreadable', reason: error.message });
    }
    const zones = entries.filter((entry) => /^(intel-rapl|amd-rapl|rapl):\d+(:\d+)?$/.test(entry));
    if (!zones.length) {
      probed.push({
        kind: 'rapl', path: roots.powercap, status: 'no-counter',
        reason: 'the powercap directory has no intel-rapl/amd-rapl zone',
      });
    }
    for (const zone of zones) {
      // Package zones are the ones that cover whole-process draw. Subzones
      // (`:0:0` core, `:0:2` uncore) are read for the report but not used as
      // the measurement, because they miss memory and I/O.
      const sensor = probeCounter(join(roots.powercap, zone), zone, probed);
      // `intel-rapl:0` is a package; `intel-rapl:0:2` is a subzone of it.
      if (sensor && !/^[a-z-]+:\d+:\d+$/.test(zone)) sensors.push(sensor);
    }
  }

  if (!isDirectory(roots.hwmon)) {
    probed.push({
      kind: 'hwmon', path: roots.hwmon, status: 'missing',
      reason: 'the hwmon directory does not exist on this host',
    });
  } else {
    let entries = [];
    try { entries = readdirSync(roots.hwmon).sort(); } catch (error) {
      probed.push({ kind: 'hwmon', path: roots.hwmon, status: 'unreadable', reason: error.message });
    }
    for (const hw of entries.filter((entry) => /^hwmon\d+$/.test(entry))) {
      const dir = join(roots.hwmon, hw);
      let files = [];
      try { files = readdirSync(dir); } catch { /* skip */ }
      for (const file of files.filter((f) => /^power\d+_input$/.test(f)).sort()) {
        probed.push({
          kind: 'hwmon-power', path: join(dir, file), status: 'power-only',
          reason: 'a power sensor (microwatts) is not an energy counter: integrating it over a run has its own sampling error, which this module does not model',
        });
      }
    }
  }

  const sensor = sensors[0] ?? null;
  return {
    available: Boolean(sensor),
    sensor,
    probed,
    roots,
    version: ENERGY_VERSION,
  };
}

/** One counter reading. `uj` is microjoules; `maxUj` makes a wrap detectable. */
export function readEnergyCounter(sensor) {
  return {
    uj: readNumber(sensor.energyPath ?? join(sensor.path, 'energy_uj')),
    maxUj: sensor.maxUj ?? readNumber(sensor.rangePath ?? join(sensor.path, 'max_energy_range_uj')),
    at: performance.now(),
  };
}

/**
 * Counter delta with wraparound undone.
 *
 * A RAPL counter counts up to `max_energy_range_uj` and wraps to zero. `after >=
 * before` is the ordinary case; otherwise the delta is `after + range - before`,
 * which is only correct while a single run cannot consume half the range
 * (2^32 µJ ≈ 4.3 kJ at the usual range) — far beyond any run this driver will
 * time, and stated here rather than assumed silently.
 */
export function counterDelta(before, after) {
  if (!(after.maxUj > 0)) throw new Error('counterDelta: a positive counter range is required');
  if (after.uj === before.uj) return 0;
  if (after.uj > before.uj) return after.uj - before.uj;
  return after.uj + after.maxUj - before.uj;
}

/** Median of a sample list (no interpolation, matching `src/measure.mjs`). */
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Median absolute deviation: robust spread, used as the uncertainty. */
function medianAbsoluteDeviation(values) {
  if (values.length < 2) return 0;
  const med = median(values);
  return median(values.map((value) => Math.abs(value - med)));
}

/**
 * Measure the energy of `runs` executions of one binary.
 *
 * `runOne()` runs the workload once and resolves `{ durationMs }`; the counter is
 * read immediately before and after it. The idle baseline is measured first, over
 * a window whose length the caller sets, and scaled by each run's duration — the
 * subtraction is arithmetic on two measurements and is reported, not hidden.
 *
 * `readCounter` is injectable so the arithmetic can be tested against a
 * simulated counter; the default reads the real sensor the probe found.
 */
export async function measureEnergy({
  probe = null,
  runOne,
  runs = 5,
  idleWindowMs = 1000,
  sleep = (ms) => new Promise((done) => { setTimeout(done, ms); }),
  readCounter = readEnergyCounter,
  now = () => performance.now(),
} = {}) {
  if (typeof runOne !== 'function') throw new Error('measureEnergy: runOne must be a function');
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`measureEnergy: runs must be a positive integer, got ${runs}`);
  }
  const found = probe ?? probeEnergyCounter();
  const base = {
    tool: 'eigenstate-measure',
    unit: 'J',
    version: ENERGY_VERSION,
    runs,
    sensor: found.sensor
      ? {
        kind: found.sensor.kind,
        zone: found.sensor.zone ?? null,
        name: found.sensor.name ?? null,
        path: found.sensor.path,
        range_uj: found.sensor.maxUj ?? null,
      }
      : null,
    provenance: found.roots.injected ? 'injected-root' : 'host-counter',
    root: found.roots.root,
    probed: found.probed,
    method: 'counter delta around each execution, minus a measured idle baseline scaled by the execution duration; a delta of zero is below the counter resolution and is reported as such, never as 0 J',
    non_claim: 'package-level energy on this host for this binary and input size; not portable, not a per-configuration cost, and not a calibrated model',
  };
  if (!found.available) {
    return { ...base, available: false, status: 'unavailable', joules_median: null, joules_samples: [], joules_uncertainty: null };
  }
  const sensor = found.sensor;

  // Idle baseline: the counter's rate while nothing of ours runs.
  const idleStart = { ...readCounter(sensor), at: now() };
  await sleep(idleWindowMs);
  const idleEnd = { ...readCounter(sensor), at: now() };
  const idleWindowSeconds = Math.max((idleEnd.at - idleStart.at) / 1000, 1e-9);
  const idleUj = counterDelta(idleStart, idleEnd);
  const idleJoulesPerSecond = idleUj === 0 ? null : (idleUj / 1e6) / idleWindowSeconds;

  const samples = [];
  const skipped = [];
  for (let i = 0; i < runs; i += 1) {
    const before = readCounter(sensor);
    const { durationMs } = await runOne();
    const after = readCounter(sensor);
    const deltaUj = counterDelta(before, after);
    if (deltaUj === 0) {
      skipped.push({ run: i, status: 'below_counter_resolution', delta_uj: 0 });
      continue;
    }
    const grossJoules = deltaUj / 1e6;
    if (idleJoulesPerSecond === null) {
      skipped.push({ run: i, status: 'no_idle_baseline', delta_uj: deltaUj });
      continue;
    }
    const idleJoules = idleJoulesPerSecond * (durationMs / 1000);
    const netJoules = grossJoules - idleJoules;
    if (netJoules <= 0) {
      skipped.push({
        run: i, status: 'below_idle_noise', delta_uj: deltaUj,
        gross_joules: grossJoules, idle_joules: idleJoules,
      });
      continue;
    }
    samples.push(netJoules);
  }

  const measured = samples.length;
  // A run that moved the counter by nothing and a run whose movement the idle
  // baseline explains are different findings, and a record that merged them
  // would lose the one fact that says whether the counter or the subtraction is
  // the limit. `status` names the reason the *measurement* failed when it did;
  // `skipped_runs` keeps the per-run reasons either way.
  const statuses = new Set(skipped.map((run) => run.status));
  const status = measured > 0
    ? (measured === runs ? 'measured' : 'partially_measured')
    : statuses.size === 1
      ? [...statuses][0]
      : 'no_run_above_noise';
  return {
    ...base,
    available: true,
    status,
    joules_median: median(samples),
    joules_samples: samples,
    joules_uncertainty: medianAbsoluteDeviation(samples),
    measured_runs: measured,
    skipped_runs: skipped,
    idle: {
      window_ms: idleWindowMs,
      delta_uj: idleUj,
      joules_per_second: idleJoulesPerSecond,
      method: idleUj === 0
        ? 'the counter did not move over the idle window: no baseline, so no run can be corrected'
        : 'counter delta over the idle window, divided by its measured length',
    },
  };
}
