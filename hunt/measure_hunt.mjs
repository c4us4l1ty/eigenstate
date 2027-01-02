// Bug hunt 19: a measurement you cannot repeat is not a measurement.
//
// `measure` reports timings, which are noisy by nature, and a footprint, which is
// not: the same program built the same way occupies the same bytes. So the
// footprint block is the part that must be identical across two runs into the
// same workspace — and the workspace itself must not grow a directory per run,
// because then the record points at a path that moved and nothing can be
// compared (§1.81).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-measure-'));

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

const measure = (file, args) => {
  const out = execFileSync(process.execPath, [CLI, 'measure', file, '--json', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out.slice(out.indexOf('{')));
};

const countEntries = (dir) => readdirSync(dir).length;

const PROGRAM = join(ROOT, 'examples', 'certified_mixer.es');
const workspace = join(work, 'ws');

// 1. two runs into the same workspace: identical footprint, no growth
{
  const a = measure(PROGRAM, ['--runs', '1', '--out', workspace]);
  const after1 = countEntries(workspace);
  const b = measure(PROGRAM, ['--runs', '1', '--out', workspace]);
  const after2 = countEntries(workspace);

  if (JSON.stringify(a.footprint) !== JSON.stringify(b.footprint)) {
    const keys = Object.keys(a.footprint).filter((k) => JSON.stringify(a.footprint[k]) !== JSON.stringify(b.footprint[k]));
    bad('FOOTPRINT-NOT-REPRODUCIBLE', `two runs into one workspace disagree on: ${keys.join(', ')}`);
  }
  if (after2 > after1) bad('WORKSPACE-GROWS', `${after2 - after1} new entr(y/ies) after the second run (${after1} -> ${after2})`);

  // The paths a record names must exist, or the record cannot be checked.
  for (const def of a.footprint.definitions) {
    for (const f of def.files ?? []) {
      try { statSync(f.path); } catch { bad('MISSING-ARTIFACT', `${def.definition} names ${f.path}, which does not exist`); }
    }
  }
  // The definitions the timer cannot see are reported unavailable, not zero.
  for (const def of a.footprint.definitions) {
    if (def.bytes === null && !['unavailable', 'not_measured'].includes(def.status)) {
      bad('NULL-BYTES-STATUS', `${def.definition}: bytes null with status ${def.status}`);
    }
    if (typeof def.bytes === 'number' && def.bytes <= 0) bad('NON-POSITIVE-BYTES', `${def.definition}: ${def.bytes}`);
  }
}

// 2. `--runs N` is N samples, and the sample count is the only thing that changes
{
  const one = measure(PROGRAM, ['--runs', '1', '--out', join(work, 'runs1')]);
  const three = measure(PROGRAM, ['--runs', '3', '--out', join(work, 'runs3')]);
  if (one.time.samples.length !== 1) bad('SAMPLE-COUNT', `--runs 1 produced ${one.time.samples.length} samples`);
  if (three.time.samples.length !== 3) bad('SAMPLE-COUNT', `--runs 3 produced ${three.time.samples.length} samples`);
  // Two workspaces means two sets of paths: compare what the footprint *measures*
  // (bytes and status per definition), not where the artifacts live.
  const shapes = (rec) => JSON.stringify(rec.footprint.definitions.map((d) => [d.definition, d.bytes, d.status]));
  if (shapes(one) !== shapes(three)) {
    bad('RUNS-CHANGE-FOOTPRINT', `the footprint depends on the run count: ${shapes(one)} vs ${shapes(three)}`);
  }
  if (JSON.stringify(one.output) !== JSON.stringify(three.output)) {
    const a = JSON.stringify(one.output);
    const b = JSON.stringify(three.output);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i += 1;
    bad('RUNS-CHANGE-OUTPUT', `the program printed different text at char ${i}: …${a.slice(Math.max(0, i - 30), i + 30)}… vs …${b.slice(Math.max(0, i - 30), i + 30)}…`);
  }
  if (three.runs !== 3) bad('RUNS-FIELD', `record says runs=${three.runs}`);
}

// 3. the record's own claims about itself must agree
{
  const rec = measure(PROGRAM, ['--runs', '1', '--out', join(work, 'claims')]);
  const median = rec.time.median;
  const samples = rec.time.samples;
  const sorted = [...samples].sort((x, y) => x - y);
  if (Math.abs(median - sorted[Math.floor(sorted.length / 2)]) > 1e-6) {
    bad('MEDIAN-NOT-MEDIAN', `median ${median} vs samples ${JSON.stringify(samples)}`);
  }
  if (rec.memory && rec.memory.peak_rss_bytes !== null && !(rec.memory.peak_rss_bytes > 0)) {
    bad('PEAK-RSS', `peak_rss_bytes ${rec.memory.peak_rss_bytes}`);
  }
  if (rec.energy) bad('ENERGY-WITHOUT-FLAG', 'the record carries energy without --energy');
  if (!rec.non_claim) bad('NO-NON-CLAIM', 'the record makes a measurement without stating what it does not claim');
}

rmSync(work, { recursive: true, force: true });
console.log(`\nmeasure: 3 groups (reproducibility, runs, self-claims), ${problems} problem(s)`);
