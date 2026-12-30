// Eigenstate footprint budgets — per-class measurement (ROADMAP F1,
// ARCHITECTURE-v1 §12; the M2 footprint clause).
//
// For every evidence-class case (the bench/corpus.json workloads plus
// examples/portable_search.es, the C-subset exemplar), compile with
// the `small` footprint profile on each available backend (Rust, C),
// measure with src/measure.mjs, and report definition-1 (executable
// only, stripped) bytes against the §12 budget for the class — with
// the median wall time alongside, per the §12 non-negotiable: a
// smaller binary that is slower on the same workload is a
// regression, not a win, so every size ships with its timing.
//
// Budgets are targets, not claims (ROADMAP F1), and are reported
// separately from parity: this driver exits 0 when measurement
// completes, whatever the verdicts; `within`/`over`/`backend_refused`
// are data.
//
// All three classes are measured. The evidence class compiles with
// evidence emission `full` (the record always prints). The kernel
// class uses bench/workloads/kernel_int.es — an integer-only kernel
// with no I/O — compiled with evidence `none` (the record is
// compiled out; the computation still runs). The minimal-CLI class
// uses causal-damping-feasibility compiled with evidence
// `on-request` (the record prints only when EIGENSTATE_EVIDENCE is
// set — the `orbital_bin` shape from §12, on the C-lowerable corpus
// workload; no orbital_bin artifact exists in tree).
// backend, is an evidence-class binary and is counted there.)
//
// Usage:
//   node bench/footprint.mjs [--runs N] [--only <id>] [--out results.json]
//                            [--workdir <dir>]

import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { measureCompiled } from '../src/measure.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ARCHITECTURE-v1 §12 per-class budgets, definition 1 (executable only).
export const FOOTPRINT_CLASSES = Object.freeze({
  kernel: Object.freeze({
    budget_bytes: 16 * 1024,
    label: 'fixed-point numeric kernel, no I/O',
    status: 'measured',
    artifact: 'bench/workloads/kernel_int.es compiled with evidence:none (integer-only kernel; the search runs, the record is compiled out)',
  }),
  minimal_cli: Object.freeze({
    budget_bytes: 32 * 1024,
    label: 'minimal CLI',
    status: 'measured',
    artifact: 'bench/workloads/damping_feasibility.es compiled with evidence:on-request (record prints only when EIGENSTATE_EVIDENCE is set); no orbital_bin artifact exists in tree, so the C-lowerable corpus workload stands in for the §12 first case',
  }),
  evidence: Object.freeze({
    budget_bytes: 128 * 1024,
    label: 'workload with evidence output',
    status: 'measured',
  }),
});

/** Budget verdict for one measured definition-1 size. */
export function budgetVerdict(bytes, budgetBytes) {
  if (bytes === null || bytes === undefined) return 'unmeasured';
  return bytes <= budgetBytes ? 'within' : 'over';
}

/** Definition-1 (executable only) bytes from a measureCompiled record. */
export function def1Bytes(measured) {
  return measured?.footprint?.definitions?.find((d) => d.definition === 'executable_only')?.bytes
    ?? measured?.build?.bytes
    ?? null;
}

function opt(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) { console.error(`footprint: ${name} requires a value`); process.exit(1); }
  return v;
}

async function measureCaseBackend(kase, backend, workDir, runs) {
  const src = readFileSync(join(ROOT, kase.source), 'utf8');
  const ast = parse(src);
  const chk = checkProgram(ast);
  if (chk.errors.length > 0) {
    return { status: 'check_refused', reason: chk.errors.join('; ').slice(0, 200) };
  }
  const dir = join(workDir, kase.id, backend);
  mkdirSync(dir, { recursive: true });
  const common = { backend, profile: 'small', workDir: dir, runs, captureOutput: true };
  const measured = backend === 'c'
    ? await measureCompiled({ ...common, cSrc: compileC(ast, { evidence: kase.evidence }) })
    : await measureCompiled({ ...common, rustSrc: compileRust(ast, { source: kase.source, resolution: kase.resolution ?? 16, evidence: kase.evidence }) });
  const def1 = def1Bytes(measured);
  return {
    status: 'measured',
    def1_bytes: def1,
    build_bytes: measured.build?.bytes ?? null,
    median_ms: measured.time?.median ?? null,
    flags: measured.build?.flags ?? [],
    verdict: budgetVerdict(def1, FOOTPRINT_CLASSES[kase.class].budget_bytes),
  };
}

async function main() {
  const RUNS = Number(opt('--runs', '3'));
  if (!Number.isInteger(RUNS) || RUNS < 1) { console.error('footprint: --runs must be a positive integer'); process.exit(1); }
  const ONLY = opt('--only');
  const OUT = opt('--out');
  const workDir = opt('--workdir') ?? mkdtempSync(join(tmpdir(), 'es-footprint-'));

  const manifest = JSON.parse(readFileSync(join(ROOT, 'bench/corpus.json'), 'utf8'));
  const cases = [
    ...manifest.workloads.map((w) => ({ id: w.id, source: w.source, resolution: w.resolution ?? 16, class: 'evidence', evidence: 'full' })),
    { id: 'portable-search', source: 'examples/portable_search.es', resolution: 16, class: 'evidence', evidence: 'full' },
    { id: 'kernel-int', source: 'bench/workloads/kernel_int.es', resolution: 16, class: 'kernel', evidence: 'none' },
    { id: 'damping-minimal-cli', source: 'bench/workloads/damping_feasibility.es', resolution: 16, class: 'minimal_cli', evidence: 'on-request' },
  ].filter((c) => !ONLY || c.id === ONLY);
  if (cases.length === 0) { console.error(`footprint: no case matches --only ${ONLY}`); process.exit(1); }

  console.log(`== Eigenstate footprint budgets (ARCHITECTURE-v1 §12, definition 1) ==`);
  console.log(`workspace: ${workDir}\n`);

  const results = {
    tool: 'eigenstate-footprint',
    version: '0.1.0',
    definition: 1,
    classes: FOOTPRINT_CLASSES,
    cases: [],
  };
  const tally = {};
  for (const cname of Object.keys(FOOTPRINT_CLASSES)) {
    tally[cname] = { rust: { within: 0, over: 0, refused: 0 }, c: { within: 0, over: 0, refused: 0 }, cases: 0 };
  }

  for (const kase of cases) {
    console.log(`-- ${kase.id} (${kase.source}) [${kase.class} <= ${FOOTPRINT_CLASSES[kase.class].budget_bytes} bytes, evidence ${kase.evidence}]`);
    tally[kase.class].cases += 1;
    const entry = { id: kase.id, source: kase.source, class: kase.class, evidence: kase.evidence, budget_bytes: FOOTPRINT_CLASSES[kase.class].budget_bytes };
    for (const backend of ['rust', 'c']) {
      const key = `${backend}_small`;
      try {
        entry[key] = await measureCaseBackend(kase, backend, workDir, RUNS);
      } catch (e) {
        entry[key] = { status: 'backend_refused', reason: String(e.message).split('\n')[0].slice(0, 200) };
      }
      const r = entry[key];
      if (r.status === 'measured') {
        tally[kase.class][backend][r.verdict === 'within' ? 'within' : 'over'] += 1;
        console.log(`   ${backend}/small: def1=${r.def1_bytes} median=${r.median_ms?.toFixed(2)} ms verdict=${r.verdict}`);
      } else {
        tally[kase.class][backend].refused += 1;
        console.log(`   ${backend}/small: ${r.status}: ${r.reason}`);
      }
    }
    results.cases.push(entry);
  }

  results.summary = {};
  for (const cname of Object.keys(FOOTPRINT_CLASSES)) {
    const t = tally[cname];
    results.summary[cname] = { budget_bytes: FOOTPRINT_CLASSES[cname].budget_bytes, cases: t.cases, rust_small: t.rust, c_small: t.c };
    console.log(`\nsummary: ${cname} (${t.cases} cases, budget ${FOOTPRINT_CLASSES[cname].budget_bytes} B) — ` +
      `rust/small within=${t.rust.within} over=${t.rust.over} refused=${t.rust.refused}; ` +
      `c/small within=${t.c.within} over=${t.c.over} refused=${t.c.refused}`);
  }

  if (OUT) {
    writeFileSync(OUT, JSON.stringify(results, null, 2) + '\n');
    console.log(`results: ${OUT}`);
  }
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0), (e) => { console.error(`footprint: ${e.message}`); process.exit(1); });
}
