// Degraded-mode spacecraft example (ROADMAP F2; FRONTIER App. A §4.4
// flight/experimental separation as policy).
//
// One bus semantics under three profile rungs. The acceptance premise is
// the separation: `safe` is the flight-critical rung and its verdict — no
// admissible candidate — is the go/no-go sentence; `nominal`/`reduced`
// are operational rungs whose candidates never imply safe-mode flight.
// These tests pin: (1) the declared evidence per rung, (2) interpreter ⇄
// native evidence parity record for record (the F2 exit), and (3) the
// program-wide budget: 3 rungs × 357 sampled configurations fit the
// declared 1200 envelope, and a shrunken envelope stops both engines
// with the same sentence.
//
// The numbers are the program's own declared model (see the example
// header), measured here — never typed from the header text: rung
// outcomes come from evaluating the program, parity from running the
// compiled binary and comparing records field by field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin/eigenstate.mjs');
const SOURCE = readFileSync(join(ROOT, 'examples/degraded_modes.es'), 'utf8');
const work = mkdtempSync(join(tmpdir(), 'es-degraded-modes-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

/** Evaluate without leaking the program's own prints into the test log. */
async function evaluateQuiet(source) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const report = await evaluateProgram(parse(source), { resolution: 16 });
    return { report, lines };
  } finally {
    console.log = original;
  }
}

test('degraded modes: each rung carries its declared evidence', async () => {
  const { report } = await evaluateQuiet(SOURCE);
  assert.equal(report.eigenstates.length, 3);
  const byProfile = Object.fromEntries(report.eigenstates.map((e) => [e.profile, e]));
  assert.deepEqual(Object.keys(byProfile).sort(), ['nominal', 'reduced', 'safe']);

  // nominal (full operations): 8 panels, medium battery, tilt 0.125.
  const nominal = byProfile.nominal;
  assert.equal(nominal.total, 357);
  assert.equal(nominal.admissible, 94);
  assert.equal(nominal.eigenstates.length, 1);
  assert.deepEqual(nominal.eigenstates[0].config, { panels: 8, battery: 'medium', tilt: 0.125 });
  assert.equal(nominal.eigenstates[0].objective, 92.5);

  // reduced (degraded operations): a different bus wins — the rungs are
  // not three names for one answer.
  const reduced = byProfile.reduced;
  assert.equal(reduced.total, 357);
  assert.equal(reduced.admissible, 96);
  assert.deepEqual(reduced.eigenstates[0].config, { panels: 7, battery: 'medium', tilt: 0.25 });
  assert.equal(reduced.eigenstates[0].objective, 83);

  // safe (flight-critical): the refusal is a sentence in the evidence —
  // admissible 0, returned 0, no winner — not an error.
  const safe = byProfile.safe;
  assert.equal(safe.total, 357);
  assert.equal(safe.admissible, 0);
  assert.equal(safe.returned, 0);
  assert.deepEqual(safe.eigenstates, []);

  // Every rung sampled the same grid under the same (sampled) guarantee,
  // and the program-wide budget envelope covers all three searches.
  const consideredTotal = report.eigenstates.reduce((sum, e) => sum + e.considered, 0);
  assert.equal(consideredTotal, 1071);
  assert.ok(consideredTotal <= 1200, 'three rungs fit the declared budget of 1200');
  for (const e of report.eigenstates) {
    assert.equal(e.guarantee, 'optimal_over_sampled_points');
  }
});

test('degraded modes: the safe rung cannot generate the load at any point of the space', async () => {
  // The continuous-space sentence behind the sampled refusal, printed by
  // the program itself: max degraded generation over the whole space is
  // 12 panels · 200 W · cos(0) · 0.4 = 960 W < 1200 W load. This is exact
  // arithmetic over the space bounds (panels ≤ 12, cos ≤ 1), so it covers
  // every tilt, sampled or not.
  const { lines } = await evaluateQuiet(SOURCE);
  assert.equal(lines[0], '960');
  assert.equal(Number(lines[1]), 2160000.0 / (70 * 100800.0));
});

function nativeRecords(source, label) {
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, [], `${label} must check clean before compiling`);
  const rustSrc = compileRust(ast, { source: `examples/${label}.es`, resolution: 16 });
  // compileNative's `out` is the binary path; its parent (`work`) exists.
  const built = compileNative(rustSrc, { out: join(work, `${label}-bin`) });
  const stdout = execFileSync(built.binary, { encoding: 'utf8' });
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const records = lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  return { records, plainLines: lines.filter((l) => !l.startsWith('{')) };
}

test('degraded modes: native evidence matches the interpreter record for record (F2 exit)', async () => {
  if (!detectRustc()) return; // needs a Rust toolchain; CI provides @rustbin
  const { report } = await evaluateQuiet(SOURCE);
  const { records, plainLines } = nativeRecords(SOURCE, 'degraded_modes');
  assert.equal(records.length, 3);
  assert.equal(plainLines[0], '960');

  const summarize = (e) => ({
    profile: e.profile,
    total: e.total,
    considered: e.considered,
    admissible: e.admissible,
    returned: e.eigenstates.length,
    winner: e.eigenstates[0]
      ? { config: e.eigenstates[0].config, objective: e.eigenstates[0].objective }
      : null,
    reuse: {
      hits: e.reuse.hits, misses: e.reuse.misses, evaluations: e.reuse.evaluations,
      constraints: Object.fromEntries(Object.entries(e.reuse.constraints)
        .map(([name, c]) => [name, { hits: c.hits, misses: c.misses, evaluations: c.evaluations }])),
    },
  });
  assert.deepEqual(
    records.map(summarize),
    report.eigenstates.map(summarize),
    'native and interpreter evidence must agree field for field on every rung',
  );
});

test('degraded modes: a shrunken budget stops the interpreter with the budget sentence', () => {
  // Anchor on the declaration line itself: the example header also quotes
  // `budget work = 1200`, and a bare first-occurrence replace would rewrite
  // the comment and leave the budget untouched (measure, don't assume).
  const shrunk = SOURCE.replace('\nbudget work = 1200\n', '\nbudget work = 1000\n');
  assert.ok(shrunk.includes('\nbudget work = 1000\n'), 'shrunken variant must carry the 1000 declaration');
  const file = join(work, 'degraded_modes_shrunk.es');
  writeFileSync(file, shrunk);
  const r = spawnSync(process.execPath, [CLI, 'solve', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /budget 'work': configuration limit 1000 reached/);
});
