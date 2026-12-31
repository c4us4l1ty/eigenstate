// Energy measurement: a counter or a refusal, never an estimate.
//
// `minimize energy` has been refused since 2026-12-30 (`ES0409`), and the
// refusal's logic was "energy is measured, not declared". A refusal that names a
// measurement is only honest if the measurement exists, so this suite is about
// the measurement *and* about the three ways it could lie:
//
//   1. a `hwmon` power sensor is microwatts, not joules — integrating it has an
//      error this module does not model, so it is reported as `power-only` and
//      not used;
//   2. a run that does not move the counter has measured *nothing*, not 0 J —
//      the status is `below_counter_resolution` and the joules are `null`;
//   3. the package counter keeps running while our process does — the idle
//      baseline is measured over a window of the same length, subtracted, and
//      reported, and a run inside the baseline's spread is `below_idle_noise`.
//
// The arithmetic tests drive `measureEnergy` with an injected counter and an
// injected clock; the CLI tests drive the real driver against a fixture counter
// tree (`EIGENSTATE_ENERGY_ROOT`), whose record says `provenance:
// "injected-root"` so a reading from somewhere other than the running host can
// never be mistaken for one from it. No test asserts a joule figure for a
// program: this sandbox has no energy counter, and pretending otherwise is the
// failure mode this module exists to prevent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  counterDelta, measureEnergy, probeEnergyCounter, energyRoots,
  ENERGY_ROOT_ENV, ENERGY_VERSION,
} from '../src/energy.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const work = mkdtempSync(join(tmpdir(), 'es-energy-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

/** A fixture counter tree shaped like /sys/class/powercap. */
function raplFixture({
  zone = 'intel-rapl:0', name = 'package-0', uj = 1000, maxUj = 262143328850,
} = {}) {
  const root = mkdtempSync(join(work, 'root-'));
  const dir = join(root, 'powercap', zone);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'energy_uj'), `${uj}\n`);
  if (maxUj !== null) writeFileSync(join(dir, 'max_energy_range_uj'), `${maxUj}\n`);
  if (name !== null) writeFileSync(join(dir, 'name'), `${name}\n`);
  return { root, dir, set: (value) => writeFileSync(join(dir, 'energy_uj'), `${value}\n`) };
}

test('energy: the probe finds a RAPL package zone and reports what it read', () => {
  const fixture = raplFixture();
  const probed = probeEnergyCounter({ root: fixture.root });
  assert.equal(probed.available, true);
  assert.equal(probed.sensor.kind, 'rapl');
  assert.equal(probed.sensor.zone, 'intel-rapl:0');
  assert.equal(probed.sensor.name, 'package-0');
  assert.equal(probed.sensor.maxUj, 262143328850);
  assert.equal(probed.version, ENERGY_VERSION);
  assert.equal(probed.roots.injected, true);
  assert.equal(probed.roots.root, fixture.root);
  // An explicitly supplied root is not the environment seam: `env` names the
  // variable only when that variable is what pointed the probe somewhere.
  assert.equal(probed.roots.env, null);
  // The search is part of the evidence: every path examined has a status.
  assert.ok(probed.probed.some((entry) => entry.status === 'ok' && entry.path === fixture.dir));
  assert.ok(probed.probed.some((entry) => entry.kind === 'rapl' && entry.status === 'ok'));
});

test('energy: a subzone is reported but never used as the measurement', () => {
  const root = mkdtempSync(join(work, 'root-'));
  const parent = join(root, 'powercap', 'intel-rapl:0');
  const sub = join(root, 'powercap', 'intel-rapl:0:0');
  mkdirSync(parent, { recursive: true });
  mkdirSync(sub, { recursive: true });
  for (const [dir, name] of [[parent, 'package-0'], [sub, 'core']]) {
    writeFileSync(join(dir, 'energy_uj'), '500\n');
    writeFileSync(join(dir, 'max_energy_range_uj'), '1000\n');
    writeFileSync(join(dir, 'name'), `${name}\n`);
  }
  const probed = probeEnergyCounter({ root });
  assert.equal(probed.available, true);
  assert.equal(probed.sensor.zone, 'intel-rapl:0', 'the package zone measures a whole process; a core subzone does not');
  assert.ok(probed.probed.some((entry) => entry.zone === 'intel-rapl:0:0' && entry.status === 'ok'),
    'the subzone is still listed as examined rather than silently ignored');
});

test('energy: a zone without max_energy_range_uj is refused, not read as a signed delta', () => {
  const fixture = raplFixture({ maxUj: null });
  const probed = probeEnergyCounter({ root: fixture.root });
  assert.equal(probed.available, false, 'without a range a wrap cannot be detected');
  assert.ok(probed.probed.some((entry) => entry.status === 'no-range'));
});

test('energy: a hwmon power sensor is reported as power-only, not converted to joules', () => {
  const root = mkdtempSync(join(work, 'root-'));
  const dir = join(root, 'hwmon', 'hwmon3');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'power1_input'), '12500000\n');
  const probed = probeEnergyCounter({ root });
  assert.equal(probed.available, false);
  const entry = probed.probed.find((e) => e.kind === 'hwmon-power');
  assert.ok(entry, JSON.stringify(probed.probed));
  assert.equal(entry.status, 'power-only');
  assert.match(entry.reason, /not an energy counter/);
  assert.match(entry.reason, /sampling error/, 'the reason must say what would be unmodelled, not just "unsupported"');
});

test('energy: an empty tree is unavailable, and the probe lists every path it tried', () => {
  const root = mkdtempSync(join(work, 'root-'));
  const probed = probeEnergyCounter({ root });
  assert.equal(probed.available, false);
  assert.equal(probed.sensor, null);
  assert.deepEqual(
    probed.probed.map((entry) => entry.status),
    ['missing', 'missing'],
    'both roots are named: "no counter" is a claim about specific paths',
  );
  assert.ok(probed.probed.every((entry) => entry.path.startsWith(root)));
});

test('energy: counter wraparound is undone with the declared range', () => {
  const before = { uj: 262143328000, maxUj: 262143328850 };
  const after = { uj: 400, maxUj: 262143328850 };
  assert.equal(counterDelta(before, after), 400 + 262143328850 - 262143328000);
  assert.equal(counterDelta({ uj: 10, maxUj: 100 }, { uj: 60, maxUj: 100 }), 50);
  assert.equal(counterDelta({ uj: 10, maxUj: 100 }, { uj: 10, maxUj: 100 }), 0);
  assert.throws(() => counterDelta({ uj: 1, maxUj: 0 }, { uj: 2, maxUj: 0 }), /positive counter range/);
});

/**
 * A counter and a clock the test drives. `idleUjPerSecond` and `grossUj` are
 * what the "sensor" sees; `runMs` is what one execution takes. The module reads
 * the counter and the clock, so both are advanced here in the order a real run
 * would advance them.
 */
function simulated({ idleUjPerSecond = 1000, grossUj = 5000, runMs = 100, maxUj = 1e12 } = {}) {
  let uj = 0;
  let clock = 0;
  return {
    readCounter: () => ({ uj, maxUj, at: clock }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; uj += idleUjPerSecond * (ms / 1000); },
    runOne: async () => {
      clock += runMs;
      uj += grossUj + idleUjPerSecond * (runMs / 1000);
      return { durationMs: runMs };
    },
    probe: { available: true, sensor: { kind: 'rapl', zone: 'intel-rapl:0', name: 'package-0', path: '/fixture', maxUj }, probed: [], roots: { injected: true, root: '/fixture', env: ENERGY_ROOT_ENV } },
  };
}

test('energy: idle draw is subtracted, and the subtraction is in the record', async () => {
  const sim = simulated();
  const energy = await measureEnergy({
    probe: sim.probe, runOne: sim.runOne, runs: 3,
    idleWindowMs: 1000, sleep: sim.sleep, readCounter: sim.readCounter, now: sim.now,
  });
  assert.equal(energy.available, true);
  assert.equal(energy.status, 'measured');
  assert.equal(energy.provenance, 'injected-root');
  // The counter moves 5100 uJ per run: 5000 uJ of work plus 100 uJ the package
  // drew while the run took its 0.1 s. The idle baseline is 1000 uJ/s, so the
  // subtraction removes exactly those 100 uJ and leaves 0.005 J of work.
  assert.equal(energy.joules_median, 0.005);
  assert.equal(energy.joules_uncertainty, 0);
  assert.equal(energy.measured_runs, 3);
  assert.equal(energy.idle.joules_per_second, 0.001);
  assert.match(energy.idle.method, /idle window/);
  assert.equal(energy.sensor.zone, 'intel-rapl:0');
  assert.match(energy.non_claim, /not a calibrated model/);
});

test('energy: a counter that does not move is below resolution — null joules, never 0 J', async () => {
  const sim = simulated({ grossUj: 0, idleUjPerSecond: 0, runMs: 10 });
  const energy = await measureEnergy({
    probe: sim.probe, runOne: sim.runOne, runs: 3,
    idleWindowMs: 50, sleep: sim.sleep, readCounter: sim.readCounter, now: sim.now,
  });
  assert.equal(energy.status, 'below_counter_resolution');
  assert.equal(energy.joules_median, null, 'zero joules would be a measurement this run did not make');
  assert.equal(energy.measured_runs, 0);
  assert.equal(energy.skipped_runs.length, 3);
  assert.ok(energy.skipped_runs.every((run) => run.status === 'below_counter_resolution'));
});

test('energy: a run that cannot be separated from idle draw is named, and the rest still count', async () => {
  // The first execution moves the counter by less than the idle baseline for its
  // own duration; the second is a real measurement. One run is reported as a
  // skip with its reason and the other as joules — the record keeps both.
  const sim = simulated({ grossUj: 5000, idleUjPerSecond: 1000, runMs: 100 });
  let call = 0;
  const runOne = async () => {
    call += 1;
    if (call === 1) {
      // 50 uJ moved where idle alone accounts for 100 uJ: inside the noise.
      const before = sim.readCounter();
      const after = { ...before, uj: before.uj + 50 };
      sim.now();
      return { durationMs: 100, _after: after };
    }
    return sim.runOne();
  };
  const readCounter = () => (call === 1 && lastAfter ? lastAfter : sim.readCounter());
  let lastAfter = null;
  const energy = await measureEnergy({
    probe: sim.probe,
    runOne: async () => {
      const result = await runOne();
      if (result._after) lastAfter = result._after;
      return result;
    },
    runs: 2, idleWindowMs: 1000, sleep: sim.sleep, readCounter, now: sim.now,
  });
  assert.equal(energy.status, 'partially_measured');
  assert.equal(energy.measured_runs, 1);
  assert.equal(energy.skipped_runs.length, 1);
  assert.equal(energy.skipped_runs[0].status, 'below_idle_noise');
  assert.ok(energy.skipped_runs[0].idle_joules > energy.skipped_runs[0].gross_joules,
    'the run is skipped because idle draw exceeds what the counter saw, and both numbers are in the record');
});

test('energy: an unavailable counter is a refusal with the probed paths, not a null measurement', async () => {
  const probe = probeEnergyCounter({ root: join(work, 'nothing-here') });
  const energy = await measureEnergy({
    probe, runs: 1, runOne: async () => { throw new Error('must not run: nothing can be measured'); },
  });
  assert.equal(energy.available, false);
  assert.equal(energy.status, 'unavailable');
  assert.equal(energy.joules_median, null);
  assert.equal(energy.sensor, null);
  assert.equal(energy.probed.length, 2);
});

test('energy: roots come from the environment only when asked', () => {
  const previous = process.env[ENERGY_ROOT_ENV];
  delete process.env[ENERGY_ROOT_ENV];
  try {
    assert.equal(energyRoots().injected, false);
    assert.equal(energyRoots().powercap, '/sys/class/powercap');
    process.env[ENERGY_ROOT_ENV] = '/tmp/some-root';
    const roots = energyRoots();
    assert.equal(roots.injected, true);
    assert.equal(roots.powercap, '/tmp/some-root/powercap');
    assert.equal(roots.env, ENERGY_ROOT_ENV);
  } finally {
    if (previous === undefined) delete process.env[ENERGY_ROOT_ENV];
    else process.env[ENERGY_ROOT_ENV] = previous;
  }
});

// ---- the CLI: the same rules, end to end -----------------------------------

function measure(args, env = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), 'measure', ...args], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
}

test('energy CLI: a fixture counter that never moves reports no joules, and exits 0', () => {
  const fixture = raplFixture({ uj: 1000 });
  const result = measure(['examples/portable_search.es', '--backend', 'c', '--runs', '2', '--energy', '--idle-ms', '10', '--json'],
    { [ENERGY_ROOT_ENV]: fixture.root });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.energy.available, true);
  assert.equal(record.energy.status, 'below_counter_resolution');
  assert.equal(record.energy.joules_median, null);
  assert.equal(record.energy.provenance, 'injected-root');
  assert.equal(record.energy.root, fixture.root, 'the injected root is in the record, so the reading is auditable');
  assert.match(record.energy.non_claim, /package-level energy/);
});

test('energy CLI: no counter on the host is a refusal that prints what it probed', () => {
  const hostProbe = probeEnergyCounter();
  if (hostProbe.available) {
    // A host that really has a counter: the refusal path cannot be exercised
    // here, and pretending it can would be the thing this test exists to stop.
    return;
  }
  const result = measure(['examples/portable_search.es', '--backend', 'c', '--runs', '1', '--energy'],
    { [ENERGY_ROOT_ENV]: '' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENERGY UNMEASURABLE/);
  assert.match(result.stderr, /no joules are reported/);
  assert.match(result.stderr, new RegExp(ENERGY_ROOT_ENV));
  // Every path the probe reports is named in the refusal. The expectations come
  // from the probe itself rather than from a hardcoded list: a CI runner may have
  // an `hwmon` tree (or not), and the claim under test is "the refusal shows the
  // search", not "this host looks like the sandbox this was written on".
  for (const entry of hostProbe.probed) {
    assert.ok(result.stderr.includes(`${entry.path}: ${entry.status}`),
      `the refusal must name ${entry.path} with its status ${entry.status}:\n${result.stderr}`);
  }
});

test('energy CLI: without --energy nothing about energy is claimed', () => {
  const result = measure(['examples/portable_search.es', '--backend', 'c', '--runs', '1', '--json'],
    { [ENERGY_ROOT_ENV]: '' });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.energy, undefined, 'a timing measurement is not an energy measurement');
  assert.match(record.non_claim, /or an energy measurement/);
});
