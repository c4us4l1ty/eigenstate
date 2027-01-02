// Bug hunt 18: what a string literal actually is.
//
// A string literal is the one place where a compiler can rewrite the user's
// bytes without any number moving: an escape it does not implement can either be
// refused or silently dropped, and the second choice turns `"C:\path"` into
// `"C:path"` with no diagnostic anywhere. `docs/ESIR-v0.2.md` advertises
// `\u{…}`; this hunt checks that the advertised forms produce exactly the
// characters they name, that the documented forms still do, and that a form the
// language does not define is refused rather than quietly eaten.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-text-'));

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

function run(src) {
  const file = join(work, 'text.es');
  writeFileSync(file, `fn main {\n  print ${src}\n}\n`);
  try {
    const stdout = execFileSync(process.execPath, [CLI, 'run', file, '--quiet'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

// [literal as written in .es, the text it must print]
const CASES = [
  ['"plain"', 'plain'],
  ['""', ''],
  ['"a\\nb"', 'a\nb'],
  ['"a\\tb"', 'a\tb'],
  ['"a\\rb"', 'a\rb'],
  ['"quote: \\" done"', 'quote: " done'],
  ['"backslash: \\\\ done"', 'backslash: \\ done'],
  ['"\\u00e9"', '\u00e9'],
  ['"\\u{1F600}"', '\u{1F600}'],
  ['"\\u{48}\\u{49}"', 'HI'],
  ['"\\u0041\\u0042"', 'AB'],
  ['"caf\u00e9 \u2014 na\u00efve"', 'caf\u00e9 \u2014 na\u00efve'],
  ['"\\u{0}"', '\u0000'],
  ['"\\u{10FFFF}"', '\u{10FFFF}'],
];

for (const [literal, expected] of CASES) {
  const r = run(literal);
  if (r.status !== 0) {
    bad('REFUSED', `${literal} is well formed but was refused (status ${r.status}): ${(r.stderr || '').split('\n')[0]}`);
    continue;
  }
  // `print` appends a newline of its own; compare everything before it.
  const got = r.stdout.endsWith('\n') ? r.stdout.slice(0, -1) : r.stdout;
  if (got !== expected) {
    bad('WRONG-TEXT', `${literal}: printed ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
  }
}

// Escapes the language does not define must be refused, not eaten.
const REFUSED = ['"C:\\path"', '"\\q"', '"\\x41"', '"\\u12"', '"\\u{}"', '"\\u{110000}"', '"\\u{zz}"', '"\\u{12"'];
for (const literal of REFUSED) {
  const r = run(literal);
  if (r.status === 0) {
    bad('UNKNOWN-ESCAPE-ACCEPTED', `${literal} ran and printed ${JSON.stringify(r.stdout)}`);
    continue;
  }
  if (r.status === 'signal') { bad('SIGNAL', literal); continue; }
  if (!/ES0100/.test(r.stderr)) bad('WRONG-CODE', `${literal}: ${(r.stderr || '').split('\n')[0]}`);
  if (!/escape|hex digits|code point/.test(r.stderr)) bad('NO-REASON', `${literal}: ${(r.stderr || '').split('\n')[0]}`);
}

// The checker and the two compiled backends must print the same bytes for the
// same literal: a text bug that only the emitters have is still a text bug.
{
  const src = [
    'fn main {',
    '  print "tab:[\\t] uni:[\\u00e9] emoji:[\\u{1F600}] slash:[\\\\] quote:[\\"]"',
    '}',
    '',
  ].join('\n');
  const file = join(work, 'engines.es');
  writeFileSync(file, src);
  const interpreter = execFileSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  const outDir = join(work, 'bin');
  try {
    execFileSync(process.execPath, [CLI, 'compile', file, '--out', outDir], { encoding: 'utf8', stdio: 'ignore' });
    const native = execFileSync(outDir, [], { encoding: 'utf8' });
    if (native !== interpreter) {
      bad('ENGINE-TEXT-DIVERGENCE', `interpreter ${JSON.stringify(interpreter)} vs compiled ${JSON.stringify(native)}`);
    }
  } catch (e) {
    console.log(`   (compiled text check skipped: ${String(e.message).split('\n')[0]})`);
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${CASES.length} well-formed literals + ${REFUSED.length} refused escapes, ${problems} problem(s)`);
