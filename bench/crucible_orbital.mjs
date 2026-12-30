// Eigenstate Crucible — orbital design-space workload (v0.2 example)
//
// Compares, on identical declared physics (examples/orbital_design.es):
//   1. the reference interpreter (src/program.mjs, resolution 16);
//   2. the Eigenstate-compiled native binary (same source, Rust backend);
//   3. a hand-written optimized Rust counterpart
//      (bench/orbital_rust_counterpart.rs, same rustc + opt-level;
//      kept out of examples/ so Cargo does not autodiscover it as a target).
//
// It also probes the search space the headline result does not show: with
// mode switched to `all`, the smallest RK4 step count that satisfies the
// fidelity bounds. No speedup claim is made against the Rust counterpart —
// both native binaries are rustc output; the comparison that matters is
// result parity. Interpreter-vs-native timing is reported as observed on
// this machine, not as a language claim.
//
// Usage: node bench/crucible_orbital.mjs [--out <results.json>]
// Exit code 0 iff all three engines select the same configuration and
// agree on total/admissible counts.
//
// --out writes the Crucible v2 machine-readable results file
// (docs/ARCHITECTURE-v1.md §13): dimensions T (time), B (binary bytes under
// the named default profile), V (parity obligations) and P (declared
// effort: propagator executions) reported separately, never collapsed into
// a score. M (memory) and E (energy) are recorded as not measured by this
// driver rather than invented — `eigenstate measure` is the RSS driver.

import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative } from '../src/codegen/native.mjs';

const outArg = (() => {
  const i = process.argv.indexOf('--out');
  if (i < 0) return null;
  const value = process.argv[i + 1];
  if (!value || value.startsWith('--')) {
    console.error('crucible: --out requires a results file path');
    process.exit(1);
  }
  return value;
})();

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESOLUTION = 16;
const workDir = mkdtempSync(join(tmpdir(), 'es-crucible-'));

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function jsonLines(stdout) {
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
}

function fail(msg) {
  console.error(`CRUCIBLE FAILED: ${msg}`);
  process.exit(1);
}

console.log('== Eigenstate Crucible: orbital design space ==');
console.log(`workspace: ${workDir}\n`);

const src = readFileSync(join(ROOT, 'examples/orbital_design.es'), 'utf8');

// --- static check -----------------------------------------------------------
const chk = checkProgram(parse(src));
if (chk.errors.length > 0) fail(`checker rejected the flagship example: ${chk.errors.join('; ')}`);
console.log('checker:    examples/orbital_design.es OK (0 errors)');

// --- 1. interpreter ---------------------------------------------------------
console.log('\n[1/3] reference interpreter (resolution 16) ...');
const interpTimes = [];
const interpRunMs = [];
let interpResult = null;
let interpMemo = null;
let interpCalls = null;
for (let run = 0; run < 2; run++) {
  const t0 = performance.now();
  const report = await evaluateProgram(parse(src), { resolution: RESOLUTION });
  interpTimes.push(performance.now() - t0);
  interpRunMs.push(interpTimes[interpTimes.length - 1]);
  if (report.errors.length > 0) fail(`interpreter errors: ${report.errors.join('; ')}`);
  interpResult = report.eigenstates[0];
  interpMemo = report.memo;
  interpCalls = report.function_calls;
}
const interpMs = median(interpTimes);
console.log(`  total=${interpResult.total} admissible=${interpResult.admissible}`);
console.log(`  chosen=${JSON.stringify(interpResult.eigenstates[0].config)} objective=${interpResult.eigenstates[0].objective}`);
console.log(`  time: median of ${interpTimes.length} run(s) = ${interpMs.toFixed(1)} ms`);

// --- 2. Eigenstate native binary -------------------------------------------
console.log('\n[2/3] Eigenstate-compiled native binary (resolution 16) ...');
const rustSrc = compileRust(parse(src), { source: 'examples/orbital_design.es', resolution: RESOLUTION });
let nativeMeta = null;
const native = compileNative(rustSrc, { out: join(workDir, 'orbital_eigenstate') });
nativeMeta = { bytes: native.bytes, rustcVersion: native.rustcVersion, toolchainVia: native.toolchainVia };
let nativeResult = null;
let nativeMemo = null;
let nativeMs = null;
{
  const times = [];
  for (let run = 0; run < 9; run++) {
    const t0 = performance.now();
    const out = execFileSync(native.binary, { encoding: 'utf8' });
    times.push(performance.now() - t0);
    const parsed = jsonLines(out);
    nativeResult = parsed.find((r) => r.space);
    nativeMemo = parsed.find((r) => r.memo);
    if (!nativeResult) fail('native binary emitted no search JSON record');
    if (!nativeMemo) fail('native binary emitted no memo JSON record (flagship is @derive Memo)');
  }
  console.log(`  binary=${native.bytes} bytes (${native.rustcVersion}, via ${native.toolchainVia})`);
  nativeMs = median(times);
  console.log(`  time: median of 9 runs = ${nativeMs.toFixed(2)} ms (includes process startup)`);
}

// --- 3. hand-written Rust counterpart ---------------------------------------
console.log('\n[3/3] hand-written Rust counterpart ...');
const counterpartSrc = readFileSync(join(ROOT, 'bench/orbital_rust_counterpart.rs'), 'utf8');
const counterpart = compileNative(counterpartSrc, { out: join(workDir, 'orbital_counterpart') });
const counterpartMeta = { bytes: counterpart.bytes, rustcVersion: counterpart.rustcVersion, toolchainVia: counterpart.toolchainVia };
const counterpartRunMs = [];
let counterpartResult = null;
{
  const times = [];
  for (let run = 0; run < 9; run++) {
    const t0 = performance.now();
    const out = execFileSync(counterpart.binary, { encoding: 'utf8' });
    times.push(performance.now() - t0);
    counterpartRunMs.push(times[times.length - 1]);
    counterpartResult = JSON.parse(out.trim());
  }
  console.log(`  binary=${counterpart.bytes} bytes`);
  console.log(`  time: median of 9 runs = ${median(times).toFixed(2)} ms (includes process startup)`);
}

// --- parity -------------------------------------------------------------------
console.log('\n== parity ==');
const eq = (a, b, what) => { if (a !== b) fail(`${what}: ${a} !== ${b}`); };
eq(nativeResult.total, interpResult.total, 'interpreter vs native total');
eq(nativeResult.admissible, interpResult.admissible, 'interpreter vs native admissible');
const ic = interpResult.eigenstates[0].config;
const nc = nativeResult.eigenstates[0].config;
eq(nativeResult.eigenstates[0].objective, interpResult.eigenstates[0].objective, 'interpreter vs native objective');
if (JSON.stringify(ic) !== JSON.stringify(nc)) fail(`interpreter vs native config: ${JSON.stringify(ic)} vs ${JSON.stringify(nc)}`);
eq(counterpartResult.chosen.solver, nc.solver, 'counterpart vs Eigenstate solver');
eq(counterpartResult.chosen.steps, nc.steps, 'counterpart vs Eigenstate steps');
eq(counterpartResult.chosen.work, nativeResult.eigenstates[0].objective, 'counterpart vs Eigenstate work');
eq(counterpartResult.total, nativeResult.total, 'counterpart vs Eigenstate total');
eq(counterpartResult.admissible, nativeResult.admissible, 'counterpart vs Eigenstate admissible');
console.log('RESULT PARITY: interpreter = Eigenstate native = Rust counterpart');
console.log(`  chosen solver=${nc.solver} steps=${nc.steps} work=${nativeResult.eigenstates[0].objective}`);
console.log(`  total=${nativeResult.total} admissible=${nativeResult.admissible} rejected=${nativeResult.total - nativeResult.admissible}`);
console.log(`  Rust counterpart energy_drift_relative=${counterpartResult.energy_drift_relative} position_agreement_km=${counterpartResult.position_agreement_km}`);

// --- search-space probe: RK4 admissibility threshold --------------------------
console.log('\n== probe: admissible RK4 step counts (mode all, resolution 16) ==');
const probeSrc = src.replace('mode one', 'mode all').replace(/\n\s*limit 1/, '');
const probeRust = compileRust(parse(probeSrc), { source: 'probe', resolution: RESOLUTION });
const probe = compileNative(probeRust, { out: join(workDir, 'orbital_probe_all') });
const probeResult = jsonLines(execFileSync(probe.binary, { encoding: 'utf8' }))[0];
const rk4Admissible = probeResult.eigenstates.map((e) => e.config.steps).filter((s, i, arr) => probeResult.eigenstates[i].config.solver === 'rk4');
console.log(`  admissible configs=${probeResult.admissible} (of ${probeResult.total})`);
if (rk4Admissible.length > 0) {
  console.log(`  smallest admissible RK4 steps (sampled grid): ${Math.min(...rk4Admissible)}`);
  console.log(`  admissible RK4 steps: ${rk4Admissible.join(', ')}`);
}

// --- memo parity (interpreter vs native) -------------------------------------
console.log('\n== memo parity: interpreter vs native (@derive Memo stats) ==');
if (JSON.stringify(interpMemo.functions) !== JSON.stringify(nativeMemo.memo)) {
  fail(`memo stats differ:\n  interpreter: ${JSON.stringify(interpMemo.functions)}\n  native:      ${JSON.stringify(nativeMemo.memo)}`);
}
console.log('MEMO PARITY: per-function hits/misses identical across engines');
for (const [name, st] of Object.entries(interpMemo.functions)) {
  console.log(`  ${name}: ${st.hits} hits / ${st.misses} misses`);
}

// --- A/B: propagator executions with vs without memo (interpreter) -----------
console.log('\n== A/B: propagator executions (interpreter, resolution 16) ==');
const srcNoMemo = src.replace(/@derive Memo\n/g, '');
const tNoMemo = performance.now();
const reportNoMemo = await evaluateProgram(parse(srcNoMemo), { resolution: RESOLUTION });
const noMemoMs = performance.now() - tNoMemo;
if (reportNoMemo.errors.length > 0) fail(`no-memo interpreter errors: ${reportNoMemo.errors.join('; ')}`);
const chosenNoMemo = reportNoMemo.eigenstates[0].eigenstates[0];
if (JSON.stringify(chosenNoMemo.config) !== JSON.stringify(ic)) fail('no-memo variant chose a different configuration');
eq(chosenNoMemo.objective, interpResult.eigenstates[0].objective, 'no-memo vs memo objective');
const baselineProps = (reportNoMemo.function_calls.rk4_state || 0) + (reportNoMemo.function_calls.kepler_solve || 0);
const memoProps = interpMemo.functions.rk4_state.misses + interpMemo.functions.kepler_solve.misses;
console.log(`  results identical with and without memo (chosen ${JSON.stringify(ic)})`);
console.log(`  propagator executions (RK4 integrations + Kepler solves):`);
console.log(`    no-memo: ${baselineProps}  (rk4_state calls=${reportNoMemo.function_calls.rk4_state}, kepler_solve calls=${reportNoMemo.function_calls.kepler_solve})`);
console.log(`    memo:    ${memoProps}  (rk4_state misses=${interpMemo.functions.rk4_state.misses}, kepler_solve misses=${interpMemo.functions.kepler_solve.misses})`);
console.log(`  interpreter time: no-memo ${noMemoMs.toFixed(0)} ms vs memo ${interpMs.toFixed(0)} ms (median of 2)`);

if (outArg) {
  const results = {
    tool: 'eigenstate-crucible',
    corpus: 'orbital-design (examples/orbital_design.es)',
    resolution: RESOLUTION,
    machine: {
      platform: platform(), arch: arch(),
      cpu: cpus()[0]?.model ?? null,
      node: process.version,
      rustc: nativeMeta?.rustcVersion ?? null,
      toolchain_via: nativeMeta?.toolchainVia ?? null,
    },
    // §13 dimensions, separately. No collapsed score, by design.
    dimensions: {
      T_ms: {
        interpreter: { median: interpMs, runs: interpRunMs },
        eigenstate_native: { median: nativeMs, note: 'includes process startup' },
        rust_counterpart: { median: median(counterpartRunMs), runs: counterpartRunMs, note: 'includes process startup' },
      },
      M_peak_rss: null,
      E_energy: null,
      B_bytes: {
        definition: 'executable file bytes, default footprint profile (opt-level=2, no strip, no LTO)',
        eigenstate_native: nativeMeta?.bytes ?? null,
        rust_counterpart: counterpartMeta.bytes,
      },
      V_obligations: {
        result_parity: 'pass',
        memo_parity: 'pass',
        checker_errors: 0,
      },
      P_effort: {
        propagator_executions_no_memo: baselineProps,
        propagator_executions_memo: memoProps,
      },
    },
    not_measured: {
      M_peak_rss: 'this driver does not measure RSS; use eigenstate measure',
      E_energy: 'no energy measurement is claimed by this driver',
    },
    parity: {
      chosen: nc,
      objective: nativeResult.eigenstates[0].objective,
      total: nativeResult.total,
      admissible: nativeResult.admissible,
    },
    probe: {
      admissible_configs_mode_all: probeResult.admissible,
      smallest_admissible_rk4_steps: rk4Admissible.length ? Math.min(...rk4Admissible) : null,
    },
    memo: interpMemo?.functions ?? null,
  };
  writeFileSync(outArg, JSON.stringify(results, null, 2) + '\n');
  console.log(`results: ${outArg}`);
}

console.log('\n== summary (this machine only; re-run to reproduce) ==');
console.log(`interpreter:          ${interpMs.toFixed(1)} ms`);
console.log(`Eigenstate native:    ${nativeMs !== null ? nativeMs.toFixed(2) : '?'} ms (process startup included)`);
console.log(`propagator executions: ${baselineProps} no-memo -> ${memoProps} memo (interpreter A/B)`);
console.log('Crucible: PASS');
