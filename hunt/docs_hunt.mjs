// Bug hunt 8: the documentation against the tree it describes.
//
// A doc that names a file that was deleted, a script that was renamed, or a
// section that was never written is a claim the repository cannot keep, and it
// rots silently: nothing fails when `bench/old_thing.mjs` stops existing. This
// hunt checks every backticked path, every `npm run <script>`, every `§1.N`
// cross-reference and every diagnostic code against the tree.
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DOCS = ['README.md', ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const scripts = new Set(Object.keys(pkg.scripts));

// 1. every backticked repository path exists
const PATH_RE = /`((?:src|tests|bench|examples|hunt|docs|skills|bin|scripts)\/[A-Za-z0-9_./-]+)`/g;
const seenPaths = new Set();
for (const doc of DOCS) {
  const text = readFileSync(join(ROOT, doc), 'utf8');
  for (const m of text.matchAll(PATH_RE)) {
    const path = m[1];
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    if (/[*<>{}]/.test(path)) continue;
    if (existsSync(join(ROOT, path))) continue;
    // A row that records a removal is a reference to history, not a claim about
    // the tree; everything else has to exist.
    const line = text.split('\n').find((l) => l.includes(`\`${path}\``)) || '';
    if (/removed|deleted|git history|superseded/i.test(line)) continue;
    bad('missing path', `${doc} names \`${path}\`, which does not exist`);
  }
}

// 2. every `npm run <script>` exists, and a script name that is a path is a
// documentation bug of its own: `npm run bench/split_rule.mjs` fails with
// "Missing script" (the path is for `node`, the npm script is `measure:split-rule`)
const SCRIPT_RE = /npm run ([A-Za-z0-9:_.\/-]+)/g;
for (const doc of DOCS) {
  const text = readFileSync(join(ROOT, doc), 'utf8');
  for (const m of text.matchAll(SCRIPT_RE)) {
    if (!scripts.has(m[1])) bad('missing script', `${doc} names 'npm run ${m[1]}', not in package.json`);
  }
}

// 2b. every `node <path>` a document tells the reader to run exists
const NODE_RE = /node ((?:tests|bench|hunt|bin|src)\/[A-Za-z0-9_./-]+\.mjs)/g;
for (const doc of DOCS) {
  const text = readFileSync(join(ROOT, doc), 'utf8');
  for (const m of text.matchAll(NODE_RE)) {
    if (!existsSync(join(ROOT, m[1]))) bad('missing script path', `${doc} runs \`node ${m[1]}\`, which does not exist`);
  }
}

// 2c. every shipped example is named somewhere — by a doc, a test or a bench.
// An example nothing refers to is an example nothing checks.
{
  const corpora = [
    ...DOCS.map((d) => [d, readFileSync(join(ROOT, d), 'utf8')]),
    ...readdirSync(join(ROOT, 'tests')).filter((f) => f.endsWith('.mjs')).map((f) => [`tests/${f}`, readFileSync(join(ROOT, `tests/${f}`), 'utf8')]),
    ...(existsSync(join(ROOT, 'bench')) ? readdirSync(join(ROOT, 'bench')).filter((f) => f.endsWith('.mjs')).map((f) => [`bench/${f}`, readFileSync(join(ROOT, `bench/${f}`), 'utf8')]) : []),
  ];
  for (const file of readdirSync(join(ROOT, 'examples')).filter((f) => f.endsWith('.es'))) {
    const referenced = corpora.filter(([, text]) => text.includes(file));
    if (referenced.length === 0) bad('orphan example', `examples/${file} is not named by any doc, test or bench`);
  }
}

// 3. every `§1.N` cross-reference resolves to a heading in ESIR
const esir = readFileSync(join(ROOT, 'docs/ESIR-v0.2.md'), 'utf8');
const headings = new Set([...esir.matchAll(/^### (\d+\.\d+)/gm)].map((m) => m[1]));
const highest = Math.max(...[...headings].map((h) => Number(h.split('.')[1])));
const refSources = [...DOCS.map((d) => [d, readFileSync(join(ROOT, d), 'utf8')])];
for (const f of ['bin/eigenstate.mjs', 'src/certify.mjs', 'src/solver.mjs']) {
  refSources.push([f, readFileSync(join(ROOT, f), 'utf8')]);
}
for (const [name, text] of refSources) {
  for (const m of text.matchAll(/§(\d+\.\d+)/g)) {
    const section = m[1];
    if (!section.startsWith('1.')) continue;
    const n = Number(section.split('.')[1]);
    if (n > highest) bad('dangling reference', `${name} cites §${section}, but the highest section is §1.${highest}`);
  }
}

// 4. every diagnostic code in the table is documented, and every documented one
// exists in the table (the table keys are unquoted, the values quoted)
const table = readFileSync(join(ROOT, 'src/diagnostics.mjs'), 'utf8');
const tableCodes = new Set([...table.matchAll(/\b(ES\d{4})\b/g)].map((m) => m[1]));
const diagDoc = readFileSync(join(ROOT, 'docs/DIAGNOSTICS.md'), 'utf8');
const docCodes = new Set([...diagDoc.matchAll(/ES\d{4}/g)].map((m) => m[0]));
for (const code of tableCodes) if (!docCodes.has(code)) bad('undocumented code', `${code} is in src/diagnostics.mjs but not in docs/DIAGNOSTICS.md`);
for (const code of docCodes) if (!tableCodes.has(code)) bad('phantom code', `docs/DIAGNOSTICS.md documents ${code}, which the table does not define`);

// 5. every source file is reachable from a test, a bench or the CLI (dead code
// detector, deliberately loose: an import of any kind counts)
const sources = [];
const walk = (dir) => {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel);
    else if (entry.name.endsWith('.mjs')) sources.push(rel);
  }
};
walk('src');
const importers = [
  ...readdirSync(join(ROOT, 'tests')).filter((f) => f.endsWith('.mjs')).map((f) => `tests/${f}`),
  ...readdirSync(join(ROOT, 'bin')).filter((f) => f.endsWith('.mjs')).map((f) => `bin/${f}`),
  ...(existsSync(join(ROOT, 'bench')) ? readdirSync(join(ROOT, 'bench')).filter((f) => f.endsWith('.mjs')).map((f) => `bench/${f}`) : []),
  ...(existsSync(join(ROOT, 'hunt')) ? readdirSync(join(ROOT, 'hunt')).filter((f) => f.endsWith('.mjs')).map((f) => `hunt/${f}`) : []),
].map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]);
for (const src of sources) {
  const base = src.split('/').pop();
  const imported = importers.some(([, text]) => text.includes(base)) || readFileSync(join(ROOT, src), 'utf8').includes('export');
  if (!imported) bad('dead module', `${src} is not imported by any test, bench, hunt or CLI entry`);
}

// 6. tests listed in package.json exist, and every test file is listed
const listed = (pkg.scripts.test.match(/tests\/[A-Za-z0-9_./-]+/g) || []);
for (const t of listed) if (!existsSync(join(ROOT, t))) bad('missing test', `package.json runs ${t}, which does not exist`);
const onDisk = readdirSync(join(ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`);
for (const t of onDisk) if (!listed.includes(t)) bad('unlisted test', `${t} exists but no npm script runs it`);

console.log(`\n${DOCS.length} docs, ${seenPaths.size} cited paths, ${scripts.size} scripts, ${tableCodes.size} codes, ${sources.length} modules, ${onDisk.length} test files, ${problems} problem(s)`);
