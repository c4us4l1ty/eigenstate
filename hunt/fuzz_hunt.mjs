// Bug hunt 7: malformed input must be refused, never crash.
//
// Every example is mutated (truncated, byte-flipped, token-swapped, spliced) and
// pushed through `check --json` and `esir --json`. A compiler that prints a Node
// stack trace on a typo is a compiler whose diagnostics cannot be trusted to be
// complete, so the hunt treats an uncaught exception as a defect even when the
// mutated program is nonsense. A mutation that happens to check is then run, and
// the run has to reach a verdict the same way.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const EXAMPLES = join(ROOT, 'examples');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-fuzz-'));

const SEED = Number(process.env.SEED ?? 7);
const ROUNDS = Number(process.env.ROUNDS ?? 6);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length) % xs.length];

const TOKENS = ['space', 'eigenstate', 'minimize', 'certify', 'subject', 'to', ']', '[', '{', '}', '(', ')',
  'cfg.x', 'cfg.y', '>=', '<=', '1.0', 'real', 'in', 'strategy', 'mode', 'one', 'profile', 'constraint',
  'abs', 'sqrt', 'sin', 'fn', 'main', 'print', '"', '//', '\n'];

function mutate(src) {
  const kind = pick(['truncate', 'flip', 'token', 'splice', 'delete-line', 'dup-line']);
  const lines = src.split('\n');
  if (kind === 'truncate') return src.slice(0, Math.max(0, Math.floor(rand() * src.length)));
  if (kind === 'flip') {
    const chars = [...src];
    for (let i = 0; i < 1 + Math.floor(rand() * 4); i += 1) {
      const at = Math.floor(rand() * chars.length);
      chars[at] = pick(['{', '}', '[', ']', '<', '>', '*', '+', '-', '/', '=', '\u00e9', '\u0000', ' ']);
    }
    return chars.join('');
  }
  if (kind === 'token') {
    const at = Math.floor(rand() * lines.length);
    lines[at] = `${lines[at]} ${pick(TOKENS)}`;
    return lines.join('\n');
  }
  if (kind === 'splice') {
    const a = Math.floor(rand() * lines.length);
    const b = Math.floor(rand() * lines.length);
    const copy = lines.slice();
    const moved = copy.splice(a, 1)[0];
    copy.splice(b, 0, moved);
    return copy.join('\n');
  }
  if (kind === 'delete-line') {
    lines.splice(Math.floor(rand() * lines.length), 1);
    return lines.join('\n');
  }
  {
    const at = Math.floor(rand() * lines.length);
    lines.splice(at, 0, lines[at]);
    return lines.join('\n');
  }
}

let problems = 0;
let checked = 0;
const bad = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${(src || '').split('\n').slice(0, 12).map((l) => `   | ${l}`).join('\n')}`);
};

const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.es')).map((f) => join(EXAMPLES, f));

function call(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const crashPattern = /^\s*(TypeError|ReferenceError|RangeError|SyntaxError|InternalError|Error):|at .*\(node:|at .*\.mjs:\d+/m;

for (let round = 0; round < ROUNDS; round += 1) {
  for (const file of files) {
    const src = mutate(readFileSync(file, 'utf8'));
    const path = join(work, 'm.es');
    writeFileSync(path, src);

    const checked_ = call(['check', path, '--json']);
    if (checked_.status === 'signal') { bad('SIGNAL', `check on ${file}`, src); continue; }
    if (crashPattern.test(checked_.stderr) && !checked_.stdout.trim()) {
      bad('CRASH', `check threw on a mutation of ${file}: ${checked_.stderr.split('\n')[0]}`, src);
      continue;
    }
    let doc = null;
    try { doc = JSON.parse(checked_.stdout.trim()); } catch { /* handled below */ }
    if (!doc) { bad('NO-JSON', `check --json on ${file}: ${checked_.status} ${checked_.stdout.slice(0, 80)}`, src); continue; }
    if (doc.exit !== checked_.status) bad('EXIT-MISMATCH', `check doc exit ${doc.exit} vs status ${checked_.status}`, src);

    const esir = call(['esir', path, '--json']);
    if (esir.status === 'signal') { bad('SIGNAL', `esir on ${file}`, src); continue; }
    if (crashPattern.test(esir.stderr) && !esir.stdout.trim()) bad('CRASH', `esir threw on a mutation of ${file}`, src);

    // A mutation that still checks must also run to a verdict, and that verdict
    // must be a document (or a refusal record), never a stack trace.
    if (doc.ok) {
      checked += 1;
      const ran = call(['run', path, '--json', '--resolution', '4']);
      if (ran.status === 'signal') { bad('SIGNAL', `run on a mutated-but-checking ${file}`, src); continue; }
      if (crashPattern.test(ran.stderr) && !ran.stdout.trim()) bad('CRASH', `run threw on a mutation of ${file}`, src);
      if (ran.status !== 0 && !ran.stdout.trim() && !ran.stderr.trim()) bad('SILENT-FAIL', `run exit ${ran.status} with no output`, src);
    }
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\nmutated ${files.length} example(s) x ${ROUNDS} rounds, ${checked} still checked, ${problems} problem(s)`);
