// Bug hunt 14: two doors into the same room must open onto the same room.
//
// The CLI offers the same search through `run` and `solve`, prints the key a
// result is stored under through `lineage`, and lets the caller ask for less
// evidence through `--evidence`. Each of those is a second surface on one
// calculation, and a second surface is where a divergence hides:
//
//   * `run` and `solve` must agree, field for field, on the searches they share;
//   * the key `lineage` prints must be the key the cache stores under — a
//     mismatch means `lineage` is answering a question nobody asks;
//   * `--evidence none|full` and `--no-constraint-reuse` may change what is
//     recorded or how it was computed, never the certificate;
//   * the same command twice must print the same document.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-parity-'));

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

function call(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}
/**
 * The first JSON value in the output. Programs may print before the report, and
 * `solve --json` prints an array where `run --json` prints an object, so both
 * openers are tried in order of appearance.
 */
function doc(result) {
  const starts = [result.stdout.indexOf('{'), result.stdout.indexOf('[')]
    .filter((i) => i >= 0).sort((a, b) => a - b);
  for (const at of starts) {
    try { return JSON.parse(result.stdout.slice(at)); } catch { /* try the other */ }
  }
  return null;
}

const PROGRAMS = [
  'examples/certified_mixer.es',
  'examples/certified_beam.es',
  'examples/certified_transcendental.es',
  'examples/budgeted_search.es',
  'examples/units_and_conversion.es',
];

const verdict = (es) => (es ? {
  space: es.space,
  certified: es.certified ? {
    status: es.certified.status, gap: es.certified.gap, tolerance: es.certified.tolerance,
    boxes: es.certified.boxes, budget: es.certified.budget,
  } : null,
  best: es.eigenstates && es.eigenstates[0] ? {
    config: es.eigenstates[0].config, objective: es.eigenstates[0].objective,
  } : null,
} : null);

let checks = 0;

for (const file of PROGRAMS) {
  const path = join(ROOT, file);

  // 1. run vs solve
  const runDoc = doc(call(['run', path, '--json', '--resolution', '8']));
  const solveDoc = doc(call(['solve', path, '--json', '--resolution', '8']));
  if (!runDoc || !solveDoc) { bad('NO-DOCUMENT', `${file}: run ${Boolean(runDoc)}, solve ${Boolean(solveDoc)}`); continue; }
  const fromRun = (runDoc.eigenstates || []).map(verdict);
  const fromSolve = Array.isArray(solveDoc) ? solveDoc.map(verdict) : null;
  if (!fromSolve) { bad('SOLVE-SHAPE', `${file}: solve --json is not an array`); continue; }
  checks += 1;
  if (fromRun.length !== fromSolve.length) {
    bad('RUN-VS-SOLVE', `${file}: ${fromRun.length} search(es) in run, ${fromSolve.length} in solve`);
  } else {
    for (let i = 0; i < fromRun.length; i += 1) {
      if (JSON.stringify(fromRun[i]) !== JSON.stringify(fromSolve[i])) {
        bad('RUN-VS-SOLVE', `${file} search ${i}:\n     run   ${JSON.stringify(fromRun[i])}\n     solve ${JSON.stringify(fromSolve[i])}`);
      }
    }
  }

  // 2. two runs of the same command
  const again = doc(call(['run', path, '--json', '--resolution', '8']));
  checks += 1;
  if (JSON.stringify(runDoc) !== JSON.stringify(again)) bad('NOT-DETERMINISTIC', `${file}: two identical runs printed different documents`);

  // 3. the lineage key is the cache key
  const lineage = doc(call(['lineage', path, '--json', '--resolution', '8']));
  const cached = doc(call(['run', path, '--json', '--resolution', '8', '--cache', join(work, 'cache')]));
  if (!lineage || !cached) { bad('NO-DOCUMENT', `${file}: lineage ${Boolean(lineage)}, cached run ${Boolean(cached)}`); }
  else {
    checks += 1;
    const stored = (cached.eigenstates || []).map((es) => es.cache && es.cache.key).filter(Boolean);
    const printed = (lineage.searches || []).map((s) => s.key);
    if (stored.length > 0 && printed.length > 0) {
      for (const s of lineage.searches || []) {
        if (!s.key) bad('LINEAGE-KEY-ABSENT', `${file}: lineage --json printed no key for search ${s.id}`);
      }
      for (const key of stored) {
        if (!printed.some((p) => typeof p === 'string' && p.includes(String(key).slice(0, 12)))) {
          bad('LINEAGE-KEY-MISMATCH', `${file}: cache stored under ${String(key).slice(0, 12)}… but lineage printed ${printed.map((p) => String(p).slice(0, 12)).join(', ')}`);
        }
      }
    }
  }

  // 4. evidence mode changes what is recorded, not the answer
  // `--evidence` is a compile option, so `run --evidence none` is a refusal
  // (§1.71); only compare when the command actually answered.
  const evidenceResult = call(['run', path, '--json', '--resolution', '8', '--evidence', 'none']);
  const withEvidenceNone = evidenceResult.status === 0 ? doc(evidenceResult) : null;
  if (withEvidenceNone) {
    checks += 1;
    const a = (runDoc.eigenstates || []).map(verdict);
    const b = (withEvidenceNone.eigenstates || []).map(verdict);
    if (JSON.stringify(a) !== JSON.stringify(b)) bad('EVIDENCE-CHANGES-ANSWER', `${file}: --evidence none changed the verdict`);
  }

  // 5. constraint reuse changes the counters, not the answer
  const noReuse = doc(call(['run', path, '--json', '--resolution', '8', '--no-constraint-reuse']));
  if (noReuse) {
    checks += 1;
    const a = (runDoc.eigenstates || []).map(verdict);
    const b = (noReuse.eigenstates || []).map(verdict);
    if (JSON.stringify(a) !== JSON.stringify(b)) bad('REUSE-CHANGES-ANSWER', `${file}: --no-constraint-reuse changed the verdict`);
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${PROGRAMS.length} program(s), ${checks} cross-surface comparisons, ${problems} problem(s)`);
