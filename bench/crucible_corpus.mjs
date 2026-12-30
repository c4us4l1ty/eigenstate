// Eigenstate Crucible — corpus harness (ROADMAP F1 starter).
//
// For every workload in bench/corpus.json:
//   1. parse + statically check (a checker refusal fails the run);
//   2. run the reference interpreter at the declared resolution;
//   3. compile with the Eigenstate Rust backend under each requested
//      footprint profile (default | strip | lto | abort | small), measure
//      with src/measure.mjs (median wall time incl. process startup, peak
//      RSS where observable, and the four ARCHITECTURE-v1 §12 footprint
//      definitions), and compare the search record field-by-field with
//      the interpreter's (total, admissible, returned configurations and
//      objectives);
//   4. when the manifest names a hand-written Rust counterpart, compile
//      it with the same rustc driver, run it, and compare the fields both
//      sides emit (chosen, work/objective, total, admissible).
//
// Dimensions are reported separately (T, M, B, V, and I where the record
// carries reuse counters); E (energy) is recorded as not measured by this
// driver. No collapsed score, and no speedup claim: timings are local
// observations on the named machine, re-runnable with --out.
//
// Usage:
//   node bench/crucible_corpus.mjs [--runs N] [--profiles default,small]
//                                  [--out results.json] [--only <id>]
// Exit code 0 iff every workload checks and every parity comparison passes.

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import { measureCompiled } from '../src/measure.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function opt(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) { console.error(`crucible: ${name} requires a value`); process.exit(1); }
  return v;
}
const RUNS = Number(opt('--runs', '3'));
const PROFILES = opt('--profiles', 'default,small').split(',').map((s) => s.trim()).filter(Boolean);
const OUT = opt('--out');
const ONLY = opt('--only');
// ARCHITECTURE-v1 §12 evidence-class budget, definition 1 (executable
// only). Recorded per workload below and reported separately from
// parity — budgets are targets, not claims (ROADMAP F1).
const EVIDENCE_BUDGET_BYTES = 128 * 1024;
if (!Number.isInteger(RUNS) || RUNS < 1) { console.error('crucible: --runs must be a positive integer'); process.exit(1); }

function fail(msg) { console.error(`CRUCIBLE FAILED: ${msg}`); process.exit(1); }
function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function jsonLines(stdout) {
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
}

const toolchain = detectRustc();
if (!toolchain) fail('no rustc found: install Rust or run `npm install` for @rustbin');

const manifest = JSON.parse(readFileSync(join(ROOT, 'bench/corpus.json'), 'utf8'));
const workloads = manifest.workloads.filter((w) => !ONLY || w.id === ONLY);
if (workloads.length === 0) fail(`no workload matches --only ${ONLY}`);

const workDir = mkdtempSync(join(tmpdir(), 'es-crucible-corpus-'));
console.log(`== Eigenstate Crucible corpus (${workloads.length} workload(s), profiles: ${PROFILES.join(', ')}) ==`);
console.log(`workspace: ${workDir}\n`);

const results = {
  tool: 'eigenstate-crucible-corpus',
  version: manifest.version,
  machine: {
    platform: platform(), arch: arch(),
    cpu: cpus()[0]?.model ?? null,
    node: process.version,
    rustc: toolchain.version,
    toolchain_via: toolchain.via ?? null,
  },
  runs: RUNS,
  profiles: PROFILES,
  workloads: [],
};

for (const w of workloads) {
  console.log(`-- ${w.id} (${w.source})`);
  const src = readFileSync(join(ROOT, w.source), 'utf8');
  const chk = checkProgram(parse(src));
  if (chk.errors.length > 0) fail(`${w.id}: checker rejected the workload: ${chk.errors.join('; ')}`);

  const t0 = performance.now();
  const report = await evaluateProgram(parse(src), { resolution: w.resolution ?? 16 });
  const interpMs = performance.now() - t0;
  if (report.errors.length > 0) fail(`${w.id}: interpreter errors: ${report.errors.join('; ')}`);
  const interp = report.eigenstates[0];
  if (!interp) fail(`${w.id}: interpreter produced no search record`);
  const interpSummary = {
    total: interp.total,
    admissible: interp.admissible,
    returned: (interp.eigenstates ?? []).map((e) => ({ config: e.config, objective: e.objective })),
  };
  console.log(`   interpreter: total=${interp.total} admissible=${interp.admissible} (${interpMs.toFixed(1)} ms, single run)`);

  const rustSrc = compileRust(parse(src), { source: w.source, resolution: w.resolution ?? 16 });
  const entry = {
    id: w.id,
    source: w.source,
    resolution: w.resolution ?? 16,
    interpreter: { ms_single_run: interpMs, ...interpSummary },
    backends: {},
    counterpart: null,
    reuse: interp.reuse ?? null,
    parity: {},
  };

  for (const profile of PROFILES) {
    const dir = join(workDir, w.id, profile);
    mkdirSync(dir, { recursive: true });
    const measured = await measureCompiled({
      rustSrc, backend: 'rust', profile, workDir: dir, runs: RUNS, captureOutput: true,
    });
    const native = jsonLines(measured.output?.stdout ?? '').find((r) => r.space);
    if (!native) fail(`${w.id}/${profile}: native binary emitted no search JSON record`);
    const nativeSummary = {
      total: native.total,
      admissible: native.admissible,
      returned: (native.eigenstates ?? []).map((e) => ({ config: e.config, objective: e.objective })),
    };
    const equal = JSON.stringify(nativeSummary) === JSON.stringify(interpSummary);
    const def1 = measured.footprint?.definitions?.find((d) => d.definition === 'executable_only')?.bytes
      ?? measured.build?.bytes ?? null;
    entry.backends[profile] = {
      parity_with_interpreter: equal ? 'pass' : 'FAIL',
      definition1_bytes: def1,
      evidence_budget: profile === 'small'
        ? { class: 'evidence', limit_bytes: EVIDENCE_BUDGET_BYTES, within: def1 !== null && def1 <= EVIDENCE_BUDGET_BYTES }
        : null,
      time_ms_median: measured.time?.median ?? null,
      time_ms_samples: measured.time?.samples ?? null,
      peak_rss_bytes: measured.memory?.peak_rss_bytes ?? null,
      build_bytes: measured.build?.bytes ?? null,
      footprint: measured.footprint ?? null,
      rustc: measured.build?.rustcVersion ?? null,
    };
    entry.parity[`rust-${profile}`] = equal ? 'pass' : 'FAIL';
    console.log(`   rust/${profile}: parity=${equal ? 'pass' : 'FAIL'} median=${measured.time?.median?.toFixed(2)} ms build=${measured.build?.bytes} bytes def1=${def1}${profile === 'small' ? ` budget=${def1 !== null && def1 <= EVIDENCE_BUDGET_BYTES ? 'within' : 'OVER'}` : ''}`);
    if (!equal) fail(`${w.id}/${profile}: native record differs from interpreter\n  interp: ${JSON.stringify(interpSummary)}\n  native: ${JSON.stringify(nativeSummary)}`);
  }

  if (w.counterpart) {
    const counterSrc = readFileSync(join(ROOT, w.counterpart), 'utf8');
    const built = compileNative(counterSrc, { out: join(workDir, w.id, 'counterpart') });
    const times = [];
    let counter = null;
    for (let run = 0; run < RUNS; run += 1) {
      const s = performance.now();
      const out = execFileSync(built.binary, { encoding: 'utf8' });
      times.push(performance.now() - s);
      counter = JSON.parse(out.trim());
    }
    const checks = [];
    if (counter.chosen && interpSummary.returned[0]) {
      // Subset comparison: counterparts may carry extra fields inside
      // `chosen` (the orbital counterpart embeds its work value there);
      // every field of the Eigenstate config must match.
      const cfg = interpSummary.returned[0].config;
      checks.push(['chosen', Object.entries(cfg).every(([k, v]) => counter.chosen[k] === v)]);
    }
    const counterWork = counter.work ?? counter.objective;
    if (counterWork !== undefined && interpSummary.returned[0]) {
      checks.push(['work', counterWork === interpSummary.returned[0].objective]);
    }
    checks.push(['total', counter.total === interp.total]);
    checks.push(['admissible', counter.admissible === interp.admissible]);
    const ok = checks.every(([, pass]) => pass);
    entry.counterpart = {
      source: w.counterpart,
      parity: ok ? 'pass' : 'FAIL',
      checks: Object.fromEntries(checks.map(([k, pass]) => [k, pass ? 'pass' : 'FAIL'])),
      time_ms_median: median(times),
      build_bytes: built.bytes,
      result: counter,
    };
    entry.parity.counterpart = ok ? 'pass' : 'FAIL';
    console.log(`   counterpart: parity=${ok ? 'pass' : 'FAIL'} median=${median(times).toFixed(2)} ms build=${built.bytes} bytes`);
    if (!ok) fail(`${w.id}: counterpart parity failed: ${JSON.stringify(entry.counterpart.checks)}`);
  }

  results.workloads.push(entry);
}

results.not_measured = {
  E_energy: 'no energy measurement is claimed by this driver (I5 calibration is separate work)',
};
results.parity_all = results.workloads.every((w) => Object.values(w.parity).every((v) => v === 'pass'));

if (OUT) {
  writeFileSync(OUT, JSON.stringify(results, null, 2) + '\n');
  console.log(`\nresults: ${OUT}`);
}
const smallBudgets = results.workloads.map((w) => w.backends.small?.evidence_budget).filter(Boolean);
results.footprint_summary = {
  class: 'evidence',
  definition: 1,
  limit_bytes: EVIDENCE_BUDGET_BYTES,
  within_budget: smallBudgets.filter((b) => b.within).length,
  over_budget: smallBudgets.filter((b) => !b.within).length,
  note: 'reported separately from parity; budgets are targets, not claims (ROADMAP F1)',
};
console.log(`footprint (evidence class, definition 1, limit ${EVIDENCE_BUDGET_BYTES} B): within=${results.footprint_summary.within_budget} over=${results.footprint_summary.over_budget} (rust/small; see bench/footprint.mjs for the C backend)`);
console.log(`\nCORPUS: ${results.parity_all ? 'PASS' : 'FAIL'} (${workloads.length} workload(s), workspace ${workDir})`);
process.exit(results.parity_all ? 0 : 1);
