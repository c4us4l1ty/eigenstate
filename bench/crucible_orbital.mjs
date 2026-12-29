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
// Usage: node bench/crucible_orbital.mjs
// Exit code 0 iff all three engines select the same configuration and
// agree on total/admissible counts.

import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative } from '../src/codegen/native.mjs';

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
let interpResult = null;
for (let run = 0; run < 2; run++) {
  const t0 = performance.now();
  const report = await evaluateProgram(parse(src), { resolution: RESOLUTION });
  interpTimes.push(performance.now() - t0);
  if (report.errors.length > 0) fail(`interpreter errors: ${report.errors.join('; ')}`);
  interpResult = report.eigenstates[0];
}
const interpMs = median(interpTimes);
console.log(`  total=${interpResult.total} admissible=${interpResult.admissible}`);
console.log(`  chosen=${JSON.stringify(interpResult.eigenstates[0].config)} objective=${interpResult.eigenstates[0].objective}`);
console.log(`  time: median of ${interpTimes.length} run(s) = ${interpMs.toFixed(1)} ms`);

// --- 2. Eigenstate native binary -------------------------------------------
console.log('\n[2/3] Eigenstate-compiled native binary (resolution 16) ...');
const rustSrc = compileRust(parse(src), { source: 'examples/orbital_design.es', resolution: RESOLUTION });
const native = compileNative(rustSrc, { out: join(workDir, 'orbital_eigenstate') });
let nativeResult = null;
let nativeMs = null;
{
  const times = [];
  for (let run = 0; run < 9; run++) {
    const t0 = performance.now();
    const out = execFileSync(native.binary, { encoding: 'utf8' });
    times.push(performance.now() - t0);
    const parsed = jsonLines(out);
    if (parsed.length !== 1) fail(`native binary emitted ${parsed.length} JSON records, expected 1`);
    nativeResult = parsed[0];
  }
  console.log(`  binary=${native.bytes} bytes (${native.rustcVersion}, via ${native.toolchainVia})`);
  nativeMs = median(times);
  console.log(`  time: median of 9 runs = ${nativeMs.toFixed(2)} ms (includes process startup)`);
}

// --- 3. hand-written Rust counterpart ---------------------------------------
console.log('\n[3/3] hand-written Rust counterpart ...');
const counterpartSrc = readFileSync(join(ROOT, 'bench/orbital_rust_counterpart.rs'), 'utf8');
const counterpart = compileNative(counterpartSrc, { out: join(workDir, 'orbital_counterpart') });
let counterpartResult = null;
{
  const times = [];
  for (let run = 0; run < 9; run++) {
    const t0 = performance.now();
    const out = execFileSync(counterpart.binary, { encoding: 'utf8' });
    times.push(performance.now() - t0);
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

console.log('\n== summary (this machine only; re-run to reproduce) ==');
console.log(`interpreter:          ${interpMs.toFixed(1)} ms`);
console.log(`Eigenstate native:    ${nativeMs !== null ? nativeMs.toFixed(2) : '?'} ms (process startup included)`);
console.log('Crucible: PASS');
