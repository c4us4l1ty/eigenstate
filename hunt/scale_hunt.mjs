// Bug hunt 17: the shapes that are large rather than numerous.
//
// Random programs exercise the middle of the language; nothing in the corpus is
// 20 000 terms long, 5 000 levels deep, or 30 constraints wide. Those shapes are
// where a recursive walk meets the engine's stack, and a compiler that answers a
// hard program with a Node traceback has failed in the least useful way there is
// — the caller cannot tell "your program is too deep" from "the compiler is
// broken".
//
// Every shape is pushed through `check`, `esir`, `run` and `compile --support`,
// and each must end in one of: exit 0, or a diagnostic (ES0110 for a depth limit,
// ES0100 for the parser's own limit). Never a traceback, never a silent success.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-scale-'));

let problems = 0;
let cases = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

const crash = /^\s*(RangeError|TypeError|ReferenceError|InternalError):|^\s+at .*\.mjs:\d+/m;

function call(args) {
  try {
    // The IR of a 975-term expression is a large document; the default 1 MB
    // pipe buffer turns "big output" into a fake `SIGNAL` in the harness.
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const and = (n) => `cfg.x${' + cfg.x'.repeat(n - 1)}`;

const SHAPES = {
  'flat sum, 100 terms': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${and(100)} as e strategy grid mode one }\n`,
  'flat sum, 975 terms': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${and(975)} as e strategy grid mode one }\n`,
  'flat sum, 1000 terms': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${and(1000)} as e strategy grid mode one }\n`,
  'flat sum, 5000 terms': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${and(5000)} as e strategy grid mode one }\n`,
  'nested parentheses, 300': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${'('.repeat(300)}cfg.x${')'.repeat(300)} as e strategy grid mode one }\n`,
  'nested parentheses, 5000': `space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize ${'('.repeat(5000)}cfg.x${')'.repeat(5000)} as e strategy grid mode one }\n`,
  '400 functions': `space s { x: real in [0.0, 1.0] }\n${Array.from({ length: 400 }, (_, i) => `fn f${i}() -> real { return ${i}.0 }`).join('\n')}\neigenstate { space s minimize cfg.x as e strategy grid mode one }\n`,
  '2000-call chain': `space s { x: real in [0.0, 1.0] }\n${Array.from({ length: 2000 }, (_, i) => `fn f${i}() -> real { return f${i + 1}() }`).join('\n')}\nfn f2000() -> real { return 1.0 }\nfn main { print f0() }\n`,
  'space with 20 fields': `space s { ${Array.from({ length: 20 }, (_, i) => `x${i}: real in [0.0, 1.0]`).join('  ')} }\neigenstate { space s minimize cfg.x0 + cfg.x19 as e strategy certify 0.01 mode one }\n`,
  '30 constraints': [
    'space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }',
    ...Array.from({ length: 30 }, (_, i) => `constraint c${i} { cfg.x + cfg.y >= ${(i / 100).toFixed(2)} }`),
    `eigenstate { space s subject to [${Array.from({ length: 30 }, (_, i) => `c${i}`).join(', ')}] minimize cfg.x + cfg.y as e strategy certify 0.01 mode one }`,
    '',
  ].join('\n'),
  'array of 500 ints': `space s { x: real in [0.0, 1.0] }\nfn main {\n  let xs: [int; 500] = [${Array.from({ length: 500 }, (_, i) => i % 7).join(', ')}]\n  print xs[499]\n}\n`,
  'long string literal': `space s { x: real in [0.0, 1.0] }\nfn main {\n  print "${'word '.repeat(2000)}"\n}\n`,
};

for (const [label, src] of Object.entries(SHAPES)) {
  const file = join(work, `${label.replace(/\W+/g, '-')}.es`);
  writeFileSync(file, src);
  for (const args of [['check'], ['esir'], ['run', '--resolution', '2'], ['compile', '--support']]) {
    cases += 1;
    const r = call([args[0], file, ...args.slice(1), '--json']);
    const out = `${r.stdout}\n${r.stderr}`;
    const tag = `${args.join(' ')} '${label}'`;
    if (r.status === 'signal') { bad('SIGNAL', tag); continue; }
    if (crash.test(out)) {
      bad('CRASH', `${tag}: ${out.split('\n').find((l) => crash.test(l))}`);
      continue;
    }
    if (r.status === 0) continue;
    // A failure must name a code the caller can act on.
    const codes = [...out.matchAll(/"(ES\d{4})"|\b(ES\d{4})\b/g)].map((m) => m[1] || m[2]);
    if (codes.length === 0) bad('NO-CODE', `${tag}: failed (status ${r.status}) without a diagnostic code`);
    else if (codes.some((c) => !['ES0110', 'ES0100', 'ES0301', 'ES0306', 'ES0402', 'ES0900', 'ES0202', 'ES0205', 'ES0601'].includes(c))) {
      bad('UNEXPECTED-CODE', `${tag}: ${[...new Set(codes)].join(', ')}`);
    }
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${Object.keys(SHAPES).length} shapes x 4 commands = ${cases} cases, ${problems} problem(s)`);
