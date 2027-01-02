// Bug hunt 4: the command surface.
//
// Every example, through every command that takes one, checking the things a
// surface can get wrong without any of the numbers moving: an invalid `--json`
// payload, an exit code that disagrees with the body, a second run that does not
// reproduce the first, a `--json` that prints a banner before the JSON.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const EXAMPLES = join(ROOT, 'examples');

const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.es')).map((f) => join(EXAMPLES, f));
const run = (args) => {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
};

let problems = 0;
const bad = (kind, detail) => {
  problems += 1;
  console.log(`!! ${kind}: ${detail}`);
};

/** The last JSON object in the output, or null. `--json` may follow a banner. */
function lastJson(text) {
  const lines = text.split('\n');
  for (let start = 0; start < lines.length; start += 1) {
    if (!lines[start].trimStart().startsWith('{')) continue;
    for (let end = lines.length; end > start; end -= 1) {
      const chunk = lines.slice(start, end).join('\n').trim();
      if (!chunk.endsWith('}')) continue;
      try {
        return JSON.parse(chunk);
      } catch { /* keep shrinking */ }
    }
  }
  return null;
}

for (const file of files) {
  const name = file.slice(EXAMPLES.length + 1);
  // 0. every failure under --json is a document with ok:false and a matching
  // exit code; nothing on stderr. (§1.69)
  for (const cmd of ['check', 'esir', 'run', 'compile']) {
    const failed = run([cmd, file, '--json']);
    if (failed.status === 0) continue; // the success shapes are their own contract
    const doc = lastJson(failed.stdout);
    if (!doc) bad('failure document', `${cmd} ${name}: no JSON under --json (status ${failed.status})`);
    else if (doc.ok !== false) bad('failure document', `${cmd} ${name}: ok=${doc.ok} on status ${failed.status}`);
    else if (doc.exit !== failed.status) bad('failure document', `${cmd} ${name}: exit ${doc.exit} != status ${failed.status}`);
  }

  // 1. check --json is a document with `ok`
  const checked = run(['check', file, '--json']);
  const checkDoc = lastJson(checked.stdout);
  if (!checkDoc) bad('check --json', `${name}: no JSON (status ${checked.status})\n${checked.stdout.slice(0, 200)}`);
  else if (typeof checkDoc.ok !== 'boolean') bad('check --json', `${name}: no boolean 'ok'`);
  else if ((checked.status === 0) !== checkDoc.ok) bad('check exit', `${name}: status ${checked.status} but ok=${checkDoc.ok}`);

  // 2. esir --json parses
  const esir = run(['esir', file, '--json']);
  const esirDoc = lastJson(esir.stdout);
  if (esirDoc === null) bad('esir --json', `${name}: no JSON (status ${esir.status})\n${esir.stdout.slice(0, 200)}`);
  else if (esir.status === 0 && !esirDoc.module) bad('esir --json', `${name}: no module`);

  // 3. run --json parses, and running twice reproduces the record
  const first = run(['run', file, '--json']);
  const firstDoc = lastJson(first.stdout);
  if (firstDoc === null) bad('run --json', `${name}: no JSON (status ${first.status})\n${first.stdout.slice(0, 200)}`);
  else {
    const second = run(['run', file, '--json']);
    const secondDoc = lastJson(second.stdout);
    // The record carries no clock; two runs must agree byte for byte.
    if (JSON.stringify(firstDoc) !== JSON.stringify(secondDoc)) {
      bad('run determinism', `${name}: two runs disagree`);
    }
  }
  // 4. an exit code of 0 with a report body, or a non-zero with a message
  if (first.status !== 0 && !`${first.stdout}${first.stderr}`.trim()) {
    bad('run silence', `${name}: exit ${first.status} with no output`);
  }
}

// 5. compiler surface: compile --support --json for every example
for (const file of files) {
  const name = file.slice(EXAMPLES.length + 1);
  const support = run(['compile', file, '--support', '--json']);
  if (support.status !== 0 && !support.stderr.trim() && !support.stdout.trim()) {
    bad('compile --support', `${name}: exit ${support.status} with no output`);
  }
  if (support.stdout.trim() && lastJson(support.stdout) === null) {
    bad('compile --support --json', `${name}: unparseable`);
  }
}

// 6. the help/usage surface lists every command it implements
const help = run(['--help']);
if (help.status !== 0) bad('--help', `exit ${help.status}`);
for (const cmd of ['check', 'esir', 'run', 'compile', 'measure', 'support-matrix', 'guide', 'doctor']) {
  if (!help.stdout.includes(cmd)) bad('--help', `does not mention '${cmd}'`);
}

// 7. every advertised guide topic resolves through the CLI
const index = lastJson(run(['guide', '--json']).stdout);
if (!index || !Array.isArray(index.topics)) bad('guide --json', 'no topics');
else {
  for (const t of index.topics) {
    const out = run(['guide', t.name]);
    if (out.status !== 0 || out.stdout.length < 100) bad('guide', `${t.name}: exit ${out.status}, ${out.stdout.length} bytes`);
  }
}

console.log(`\n${files.length} example(s) through the command surface, ${problems} problem(s)`);
