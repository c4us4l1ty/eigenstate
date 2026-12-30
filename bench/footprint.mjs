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
// are data. The kernel (<= 16 KiB) and minimal-CLI (<= 32 KiB)
// classes have no measurable artifact in tree today — every compiled
// binary emits the evidence record, and neither backend has an
// evidence-free (or evidence-on-request) emission mode — so they are
// reported as unmeasured with the blocker named, not silently
// dropped. (The nearest measured artifact, portable_search via the C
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
    status: 'unmeasured',
    reason: 'no evidence-free kernel artifact in tree: every compiled binary emits the evidence record, and no backend has an emission mode with printing compiled out (the §12 first case). The nearest measured artifact (portable-search via the C backend) is an evidence-class binary, counted under `evidence` below.',
  }),
  minimal_cli: Object.freeze({
    budget_bytes: 32 * 1024,
    label: 'minimal CLI',
    status: 'unmeasured',
    reason: 'no minimal-CLI artifact in tree (no orbital_bin with evidence emitted on request only); needs the same evidence-on-request emission mode as the kernel class.',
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
    ? await measureCompiled({ ...common, cSrc: compileC(ast) })
    : await measureCompiled({ ...common, rustSrc: compileRust(ast, { source: kase.source, resolution: kase.resolution ?? 16 }) });
  const def1 = def1Bytes(measured);
  return {
    status: 'measured',
    def1_bytes: def1,
    build_bytes: measured.build?.bytes ?? null,
    median_ms: measured.time?.median ?? null,
    flags: measured.build?.flags ?? [],
    verdict: budgetVerdict(def1, FOOTPRINT_CLASSES.evidence.budget_bytes),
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
    ...manifest.workloads.map((w) => ({ id: w.id, source: w.source, resolution: w.resolution ?? 16 })),
    { id: 'portable-search', source: 'examples/portable_search.es', resolution: 16 },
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
  const tally = { rust: { within: 0, over: 0, refused: 0 }, c: { within: 0, over: 0, refused: 0 } };

  for (const kase of cases) {
    console.log(`-- ${kase.id} (${kase.source}) [evidence <= ${FOOTPRINT_CLASSES.evidence.budget_bytes} bytes]`);
    const entry = { id: kase.id, source: kase.source, class: 'evidence', budget_bytes: FOOTPRINT_CLASSES.evidence.budget_bytes };
    for (const backend of ['rust', 'c']) {
      const key = `${backend}_small`;
      try {
        entry[key] = await measureCaseBackend(kase, backend, workDir, RUNS);
      } catch (e) {
        entry[key] = { status: 'backend_refused', reason: String(e.message).split('\n')[0].slice(0, 200) };
      }
      const r = entry[key];
      if (r.status === 'measured') {
        tally[backend][r.verdict === 'within' ? 'within' : 'over'] += 1;
        console.log(`   ${backend}/small: def1=${r.def1_bytes} median=${r.median_ms?.toFixed(2)} ms verdict=${r.verdict}`);
      } else {
        tally[backend].refused += 1;
        console.log(`   ${backend}/small: ${r.status}: ${r.reason}`);
      }
    }
    results.cases.push(entry);
  }

  results.summary = {
    evidence: {
      budget_bytes: FOOTPRINT_CLASSES.evidence.budget_bytes,
      cases: cases.length,
      rust_small: tally.rust,
      c_small: tally.c,
    },
    kernel: { budget_bytes: FOOTPRINT_CLASSES.kernel.budget_bytes, status: 'unmeasured' },
    minimal_cli: { budget_bytes: FOOTPRINT_CLASSES.minimal_cli.budget_bytes, status: 'unmeasured' },
  };
  console.log(`\nsummary: evidence (${cases.length} cases, budget ${FOOTPRINT_CLASSES.evidence.budget_bytes} B) — ` +
    `rust/small within=${tally.rust.within} over=${tally.rust.over} refused=${tally.rust.refused}; ` +
    `c/small within=${tally.c.within} over=${tally.c.over} refused=${tally.c.refused}`);
  console.log('kernel (<= 16384 B) and minimal_cli (<= 32768 B): unmeasured — no artifact in tree (see classes in JSON output)');

  if (OUT) {
    writeFileSync(OUT, JSON.stringify(results, null, 2) + '\n');
    console.log(`results: ${OUT}`);
  }
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0), (e) => { console.error(`footprint: ${e.message}`); process.exit(1); });
}
