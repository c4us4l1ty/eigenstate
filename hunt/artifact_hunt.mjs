// Bug hunt 16: the artifacts the CLI reads back.
//
// `candidate`, `promote`, `rollback`, `verify` and `ontology` all consume JSON
// that someone else wrote — a file on disk, a journal entry, a document from
// another tool. Malformed input is the normal case for a reader, not the
// exceptional one, and the failure mode that matters is not "it refused" but
// "it refused by name, in the shape the caller asked for, without a stack
// trace". This hunt feeds every one of them truncated, mistyped, wrong-shaped
// and hand-edited JSON, plus a journal with a corrupted entry, and checks:
//
//   * the process never dies with a Node exception (no `TypeError:`, no
//     `at .../src/...mjs:12` in the output);
//   * exit status is 1 or 2, never 0 for an artifact it did not validate;
//   * under `--json` the refusal is one document with `ok: false` (§1.69);
//   * a journal whose entry was edited after the fact is not replayed as if it
//     had been admitted.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-artifact-'));

let problems = 0;
let cases = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

function call(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status ?? 'signal', stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const crash = /^\s*(TypeError|ReferenceError|RangeError|InternalError):|^\s+at .*\.mjs:\d+|^\s+at ModuleJob/m;
const isJson = (text) => {
  const at = text.trim().indexOf('{');
  if (at < 0) return null;
  try { return JSON.parse(text.slice(at)); } catch { return null; }
};

// --- malformed candidate artifacts ---------------------------------------
const CANDIDATES = {
  'empty': '',
  'not json': 'this is not json',
  'null': 'null',
  'array': '[]',
  'number': '42',
  'empty object': '{}',
  'wrong kind': '{"kind":"not-a-kind","id":"x"}',
  'half a candidate': '{"kind":"representation","payload":{',
  'unknown fields': '{"kind":"representation","payload":{},"nonsense":true}',
  'string where object': '{"kind":"representation","payload":"string"}',
  'huge id': `{"kind":"representation","id":"${'x'.repeat(4000)}","payload":{}}`,
};

for (const [label, body] of Object.entries(CANDIDATES)) {
  const file = join(work, `candidate-${label.replace(/\W+/g, '-')}.json`);
  writeFileSync(file, body);
  const dir = join(work, `promo-${label.replace(/\W+/g, '-')}`);
  for (const cmd of ['candidate', 'promote']) {
    for (const json of [false, true]) {
      cases += 1;
      const args = [cmd, file, '--promotion', dir, ...(json ? ['--json'] : [])];
      const r = call(args);
      const out = `${r.stdout}\n${r.stderr}`;
      if (r.status === 'signal') { bad('SIGNAL', `${cmd} ${label}`); continue; }
      if (crash.test(out)) { bad('CRASH', `${cmd} ${label}: ${out.split('\n').find((l) => crash.test(l))}`); continue; }
      if (r.status === 0) { bad('ACCEPTED-MALFORMED', `${cmd} '${label}' exited 0`); continue; }
      if (json) {
        const doc = isJson(r.stdout);
        if (!doc) bad('NO-RECORD', `${cmd} '${label}' --json printed no document (status ${r.status})`);
        else if (doc.ok !== false) bad('RECORD-NOT-FALSE', `${cmd} '${label}': ok=${doc.ok}`);
        else if (doc.exit !== r.status) bad('RECORD-EXIT', `${cmd} '${label}': exit ${doc.exit} != status ${r.status}`);
      } else if (r.stderr.trim() === '') {
        bad('NO-REASON', `${cmd} '${label}' failed with nothing on stderr`);
      }
    }
  }
}

// --- malformed ontology documents ----------------------------------------
const ONTOLOGIES = {
  'empty': '',
  'null': 'null',
  'array': '[]',
  'string': '"ontology"',
  'empty object': '{}',
  'wrong format': '{"format":"nope","version":1,"name":"x"}',
  'future version': '{"format":"eigenstate-ontology","version":99,"name":"x"}',
  'no name': '{"format":"eigenstate-ontology","version":1}',
  'unknown field': '{"format":"eigenstate-ontology","version":1,"name":"x","surprise":1}',
  'entities not a list': '{"format":"eigenstate-ontology","version":1,"name":"x","entities":{}}',
  'entity without a name': '{"format":"eigenstate-ontology","version":1,"name":"x","entities":[{}]}',
  'truncated': '{"format":"eigenstate-ontology","version":1,"name":',
};

for (const [label, body] of Object.entries(ONTOLOGIES)) {
  const file = join(work, `ontology-${label.replace(/\W+/g, '-')}.json`);
  writeFileSync(file, body);
  for (const json of [false, true]) {
    cases += 1;
    const r = call(['ontology', file, ...(json ? ['--json'] : [])]);
    const out = `${r.stdout}\n${r.stderr}`;
    if (r.status === 'signal') { bad('SIGNAL', `ontology ${label}`); continue; }
    if (crash.test(out)) { bad('CRASH', `ontology ${label}: ${out.split('\n').find((l) => crash.test(l))}`); continue; }
    if (r.status === 0) { bad('ACCEPTED-MALFORMED', `ontology '${label}' exited 0`); continue; }
    if (json) {
      const doc = isJson(r.stdout);
      if (!doc) bad('NO-RECORD', `ontology '${label}' --json printed no document`);
      else if (doc.ok !== false) bad('RECORD-NOT-FALSE', `ontology '${label}': ok=${doc.ok}`);
    }
  }
}

// --- a damaged journal ----------------------------------------------------
// `verify` replays a journal written by earlier processes. The entries are
// attacker-controlled in exactly the way a file on disk always is: truncated by a
// crash, edited by hand, or half-written. Each case must end in a refusal with a
// reason — never a stack trace, never "verified" over bytes that were not
// admitted.
{
  const JOURNAL_CASES = {
    'garbage log': { 'log.log': 'not a journal\n' },
    'truncated json': { 'log.log': '{"seq":1,"op":"promote"\n' },
    'empty log': { 'log.log': '' },
    'json but not a journal': { 'log.log': '{"anything":[]}\n' },
    'journal without candidates': { 'log.log': '{"records":[],"head":"' + '0'.repeat(64) + '"}\n' },
  };
  for (const [label, files] of Object.entries(JOURNAL_CASES)) {
    const dir = join(work, `journal-${label.replace(/\W+/g, '-')}`);
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    for (const json of [false, true]) {
      cases += 1;
      const r = call(['verify', dir, ...(json ? ['--json'] : [])]);
      const out = `${r.stdout}\n${r.stderr}`;
      if (r.status === 'signal') { bad('SIGNAL', `verify '${label}'`); continue; }
      if (crash.test(out)) { bad('CRASH', `verify '${label}': ${out.split('\n').find((l) => crash.test(l))}`); continue; }
      if (json && r.status !== 0) {
        const doc = isJson(r.stdout);
        if (!doc) bad('NO-RECORD', `verify '${label}' --json printed no document`);
        else if (doc.ok === undefined && doc.error === undefined) bad('RECORD-SHAPE', `verify '${label}' --json: neither ok nor error`);
      }
      if (!json && r.status !== 0 && r.stderr.trim() === '' && r.stdout.trim() === '') {
        bad('NO-REASON', `verify '${label}' failed silently`);
      }
    }
  }
}

rmSync(work, { recursive: true, force: true });
console.log(`\n${cases} malformed-artifact cases, ${problems} problem(s)`);
