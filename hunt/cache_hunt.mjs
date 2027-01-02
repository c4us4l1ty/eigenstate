// Bug hunt 5: the search cache.
//
// A cache that answers with a record from a *different* search is the worst kind
// of defect here: the answer looks certified. The claim this checks is narrow and
// checkable — for the same program, a run that reads and writes the cache must
// produce the record a run that never touched it produces, and the key must
// separate everything that changes the record (resolution, split rule, tolerance,
// profile values, the source text).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-cache-'));

const json = (args) => {
  const out = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  const at = out.indexOf('{');
  return JSON.parse(out.slice(at));
};

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

const programs = {
  'mixer': `profile grade_b { min_product: real = 0.15 }
space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
constraint purity { cfg.a * cfg.b >= profile.min_product }
eigenstate { space mix profile grade_b subject to [purity] minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }
`,
  'linear': `space grid { x: real in [-1.0, 1.0]  y: real in [0.0, 2.0] }
constraint band { cfg.y >= cfg.x + 0.25 }
eigenstate { space grid subject to [band] minimize cfg.x + 2.0 * cfg.y as e strategy certify 0.001 mode one }
`,
  'quadratic': `space sq { x: real in [0.0, 1.0] }
eigenstate { space sq minimize (cfg.x - 0.4) * (cfg.x - 0.4) as e strategy certify 0.0001 mode one }
`,
};

const files = {};
for (const [name, src] of Object.entries(programs)) {
  files[name] = join(work, `${name}.es`);
  writeFileSync(files[name], src);
}

/** The part of the record that must not depend on the cache. */
const verdict = (doc) => {
  const es = doc.eigenstates[0];
  return {
    certified: es.certified ? {
      status: es.certified.status, gap: es.certified.gap, tolerance: es.certified.tolerance,
      boxes: es.certified.boxes,
    } : null,
    best: es.top ? es.top.value : null,
    top: es.top ? es.top.configuration : null,
    errors: doc.errors,
  };
};

const configs = [
  ['--resolution', '4'],
  ['--resolution', '5'],
  ['--resolution', '8'],
  ['--resolution', '16'],
];

// 1. cold, then warm, then a shared cache across every configuration.
for (const name of Object.keys(files)) {
  const shared = join(work, `cache-${name}`);
  for (const cfg of configs) {
    const plain = json(['run', files[name], ...cfg, '--json']);
    const cold = json(['run', files[name], ...cfg, '--json', '--cache', shared]);
    const warm = json(['run', files[name], ...cfg, '--json', '--cache', shared]);
    const label = `${name} ${cfg.join(' ')}`;
    if (JSON.stringify(verdict(plain)) !== JSON.stringify(verdict(cold))) bad('cold cache', `${label}: cold ${JSON.stringify(verdict(cold))} vs plain ${JSON.stringify(verdict(plain))}`);
    if (JSON.stringify(verdict(cold)) !== JSON.stringify(verdict(warm))) bad('warm cache', `${label}: warm ${JSON.stringify(verdict(warm))} vs cold ${JSON.stringify(verdict(cold))}`);
    if (warm.eigenstates[0].cache) {
      const c = warm.eigenstates[0].cache;
      if (!c.status) bad('cache record', `${label}: cache record without a status`);
    }
  }
}

// 2. a cache directory shared by two programs that differ only in one number
// (the profile value): the second must not read the first's record.
{
  const dir = join(work, 'cache-shift');
  const base = programs.mixer;
  const a = join(work, 'mixer-a.es');
  const b = join(work, 'mixer-b.es');
  writeFileSync(a, base);
  writeFileSync(b, base.replace('0.15', '0.35'));
  const va = verdict(json(['run', a, '--json', '--cache', dir]));
  const vb = verdict(json(['run', b, '--json', '--cache', dir]));
  const vbPlain = verdict(json(['run', b, '--json']));
  if (JSON.stringify(vb) !== JSON.stringify(vbPlain)) bad('shared cache', `profile change reused a record: ${JSON.stringify(vb)} vs ${JSON.stringify(vbPlain)}`);
  if (JSON.stringify(va) === JSON.stringify(vb)) bad('shared cache', 'two different profiles produced identical verdicts (suspicious)');
}

// 3. a corrupted cache entry is refused, not answered from.
{
  const dir = join(work, 'cache-corrupt');
  json(['run', files.linear, '--json', '--cache', dir]);
  const entries = readdirSync(dir);
  let corrupted = 0;
  for (const entry of entries) {
    const path = join(dir, entry);
    if (!entry.endsWith('.json')) continue;
    writeFileSync(path, '{"not": "a record"}');
    corrupted += 1;
  }
  if (corrupted === 0) bad('corrupt cache', 'no JSON entry to corrupt');
  else {
    let status = 0;
    let out = '';
    try {
      out = execFileSync(process.execPath, [CLI, 'run', files.linear, '--json', '--cache', dir], { encoding: 'utf8' });
    } catch (e) { status = e.status; out = `${e.stdout || ''}${e.stderr || ''}`; }
    // Either it refuses (non-zero, with a reason) or it recomputes and returns
    // the same verdict as a plain run. What it must not do is return a verdict
    // it cannot back: here, "not a record" is not a record, so a refusal is the
    // right answer.
    if (status === 0) {
      const doc = JSON.parse(out.slice(out.indexOf('{')));
      const plain = verdict(json(['run', files.linear, '--json']));
      if (JSON.stringify(verdict(doc)) !== JSON.stringify(plain)) bad('corrupt cache', 'answered from a corrupted entry with a different verdict');
    } else if (!/cache|record|invalid|JSON/i.test(out)) {
      bad('corrupt cache', `refused without saying why: ${out.slice(0, 120)}`);
    }
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\ncache: ${Object.keys(programs).length} program(s) x ${configs.length} configuration(s) + 2 adversarial cases, ${problems} problem(s)`);
