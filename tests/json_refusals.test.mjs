// docs/ESIR-v0.2.md §1.69 — with `--json`, a refusal is a record.
//
// Before: `--json` was honoured only when the command succeeded. `run --json` on
// a file that failed to parse, `esir --json` on a program that failed its
// dimension check, `measure --json` with an unknown backend and `guide --json`
// with an unknown topic all printed a human sentence to stderr and exited
// non-zero; `check --json` answered the same file with a document. These tests
// pin the record: one JSON document on stdout, `ok: false`, an `exit`, and an
// `error` with a category and a message — and they pin that the human path did
// not move an inch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-json-refusal-'));

const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

/**
 * A refusal is either a `check`-shaped payload (a program that failed to read,
 * parse or check: `diagnostics`) or the usage envelope (`error`). Both carry
 * `tool`, `version`, `ok: false` and an `exit` that equals the process status.
 */
function refusal(result, category) {
  const text = result.stdout.trim();
  assert.notEqual(text, '', `expected a JSON record on stdout (stderr: ${result.stderr})`);
  const record = JSON.parse(text); // exactly one document
  assert.equal(record.tool, 'eigenstate');
  assert.equal(typeof record.version, 'string');
  assert.equal(record.ok, false);
  assert.equal(record.exit, result.status);
  if (record.error) {
    assert.equal(typeof record.error.category, 'string');
    assert.equal(typeof record.error.message, 'string');
    if (category) assert.equal(record.error.category, category);
  } else {
    assert.ok(Array.isArray(record.diagnostics) && record.diagnostics.length >= 1);
    assert.equal(typeof record.diagnostics[0].message, 'string');
    if (category) assert.equal(record.diagnostics[0].category, category);
  }
  return record;
}

const unparsable = join(work, 'unparsable.es');
writeFileSync(unparsable, 'space s { x: real in [0.0, 1.0 }\n');

// A checked program that fails (ES0302), and one refused for mixed units
// (ES0303). Both ship as examples, so the tests follow the language rather than
// a locally grown fixture.
const EXAMPLES = join(dirname(dirname(fileURLToPath(import.meta.url))), 'examples');
const dimensionMismatch = join(EXAMPLES, 'orbital_wrong_units.es');
const mixedUnits = join(EXAMPLES, 'units_mixed_refused.es');

test('§1.69 run --json: a file that does not parse is a record, not prose', () => {
  const result = cli(['run', unparsable, '--json']);
  assert.equal(result.status, 1);
  const record = refusal(result);
  // A parse failure carries the same payload `check --json` returns.
  assert.equal(record.ok, false);
  assert.equal(record.exit, 1);
  assert.equal(record.file, unparsable);
  assert.ok(Array.isArray(record.diagnostics) && record.diagnostics.length >= 1);
  assert.equal(record.diagnostics[0].category, 'parse');
  assert.equal(record.diagnostics[0].severity, 'error');
});

test('§1.69 esir --json and compile --json: a failed check is a record', () => {
  for (const args of [['esir'], ['compile', '--support'], ['run']]) {
    const result = cli([...args, dimensionMismatch, '--json']);
    assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
    const record = refusal(result);
    assert.ok(Array.isArray(record.diagnostics) && record.diagnostics.length >= 1, args[0]);
    assert.equal(record.diagnostics[0].code, 'ES0302', args[0]);
    // Nothing on stderr: the record is the whole answer.
    assert.equal(result.stderr.trim(), '', `${args[0]} wrote to stderr under --json`);
  }
});

test('§1.69 usage refusals are records: missing file, unknown backend, unknown guide topic', () => {
  const missing = cli(['run', '--json']);
  assert.equal(missing.status, 1);
  assert.equal(refusal(missing, 'usage').error.message, 'run: missing <file.es>');

  const backend = cli(['measure', unparsable, '--json', '--backend', 'cobol']);
  assert.equal(backend.status, 1);
  assert.match(refusal(backend, 'usage').error.message, /cobol/);

  const topic = cli(['guide', 'no-such-topic', '--json']);
  assert.equal(topic.status, 1);
  const record = refusal(topic, 'usage');
  assert.match(record.error.message, /no-such-topic/);
  // The record says what the valid topics are, so a caller can retry without
  // scraping the human text.
  const index = JSON.parse(cli(['guide', '--json']).stdout);
  for (const t of index.topics) assert.ok(record.error.message.includes(t.name), t.name);

  const unknownFlag = cli(['run', unparsable, '--tolerence', '0.1']);
  assert.equal(unknownFlag.status, 2); // §1.67: usage errors of the parser exit 2
});

test('§1.69 the human path is unchanged: the same sentence on stderr, nothing on stdout', () => {
  const run = cli(['run', unparsable]);
  assert.equal(run.status, 1);
  assert.equal(run.stdout.trim(), '');
  assert.match(run.stderr, /CHECK FAILED|parse|expected/i);

  const check = cli(['run', mixedUnits]);
  assert.equal(check.status, 1);
  assert.equal(check.stdout.trim(), '');
  assert.match(check.stderr, /CHECK FAILED in .*units_mixed_refused\.es \(1 error\(s\)\):/);
  assert.match(check.stderr, /ES0303/);

  const missing = cli(['run']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout.trim(), '');
  assert.equal(missing.stderr.trim(), 'run: missing <file.es>');
});

test('§1.69 a refusal is one document, even where the command used to print two', () => {
  // `measure --energy` with no readable counter used to print the measurement
  // document and then the refusal, both on stdout under --json.
  const example = join(dirname(dirname(fileURLToPath(import.meta.url))), 'examples', 'certified_mixer.es');
  const result = cli(['measure', example, '--json', '--energy', '--runs', '1', '--out', join(work, 'measure')]);
  if (result.status === 0) return; // a host with a real counter: not this test's case
  const record = refusal(result, 'energy');
  assert.ok(Array.isArray(record.probed) && record.probed.length >= 1);
  assert.match(record.error.message, /ENERGY UNMEASURABLE/);
});

test('§1.74 a failed run says so in its document, without moving the success shape', () => {
  const nonFinite = join(work, 'nonfinite.es');
  writeFileSync(nonFinite, [
    'space s { x: real in [-1.0, 1.0] }',
    'eigenstate { space s minimize 1.0 / cfg.x as e strategy certify 0.001 mode one }',
    '',
  ].join('\n'));

  // `run --json` on a runtime failure printed the report with `errors` and
  // nothing else; a caller reading the document could not tell it from a
  // successful one except through the exit code.
  const run = cli(['run', nonFinite, '--json']);
  assert.equal(run.status, 1);
  const runDoc = JSON.parse(run.stdout.trim());
  assert.equal(runDoc.ok, false);
  assert.equal(runDoc.exit, 1);
  assert.equal(runDoc.errors.length, 1);
  assert.match(runDoc.errors[0], /non-finite objective value/);
  // …and the search is still reported, because it is still evidence.
  assert.ok(Array.isArray(runDoc.eigenstates));

  // `solve --json` printed `[]` on stdout with the reason in English on stderr.
  const solve = cli(['solve', nonFinite, '--json']);
  assert.equal(solve.status, 1);
  const solveDoc = refusal(solve, 'runtime');
  assert.equal(solveDoc.errors.length, 1);
  assert.equal(solveDoc.file, nonFinite);
  assert.equal(solve.stderr.trim(), '', 'under --json the reason must not also go to stderr');
});

test('§1.74 a partly failed solve keeps the searches that did answer', () => {
  const mixed = join(work, 'mixed.es');
  writeFileSync(mixed, [
    'space good { x: real in [0.0, 1.0] }',
    'space bad { y: real in [-1.0, 1.0] }',
    'eigenstate { space good minimize (cfg.x - 0.25) * (cfg.x - 0.25) as e strategy grid mode one }',
    'eigenstate { space bad minimize 1.0 / cfg.y as f strategy grid mode one }',
    '',
  ].join('\n'));
  const result = cli(['solve', mixed, '--json']);
  assert.equal(result.status, 1);
  const doc = refusal(result, 'runtime');
  assert.equal(doc.eigenstates.length, 1, 'the search that answered is not thrown away with the one that failed');
  assert.equal(doc.eigenstates[0].space, 'good');
  assert.equal(doc.errors.length, 1);

  // A successful `solve --json` is still the array it always was.
  const ok = cli(['solve', join(EXAMPLES, 'certified_mixer.es'), '--json', '--resolution', '3']);
  assert.equal(ok.status, 0);
  assert.ok(Array.isArray(JSON.parse(ok.stdout.slice(ok.stdout.indexOf('[')))));
});
