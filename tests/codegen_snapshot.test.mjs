// Golden snapshots of the generated Rust source.
//
// ESIR v0.2 gate 1 has a precise exit condition: the backend should consume
// ESIR nodes "with byte-identical output to today on the existing suite". That
// sentence is only meaningful if "to today" is measured, so this suite stores
// the emitted Rust for every lowering example under tests/snapshots/ and
// compares. It is what let the backend's refusal table move into ESIR without
// anyone having to take the move on trust.
//
// Regenerate deliberately (and review the diff) with:
//
//   node tests/codegen_snapshot.test.mjs --update
//
// What is scrubbed: the source path, the resolution line, and the version
// strings that legitimately move with a release. What is *not* scrubbed:
// anything the program means.
//
// Note on coverage: the v0.1 line-oriented pilot corpora moved to
// removed in the 2026-12-30 cleanup (preserved in git history) (the `.es` reservation,
// ARCHITECTURE-v1 §7 Replace row 1), so everything under examples/ and
// tests/fixtures/ now speaks the v0.2 grammar. A program that quietly
// stops checking is a test failure, not a quiet skip: the set of programs
// that do *not* lower is still pinned below, and the grammar reservation
// itself is enforced in tests/support_matrix.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXAMPLES = join(ROOT, 'examples');
const FIXTURES = join(ROOT, 'tests', 'fixtures');
const SNAPSHOTS = join(ROOT, 'tests', 'snapshots');
const UPDATE = process.argv.includes('--update');

// Programs written for the v0.2 grammar that deliberately do not lower, with
// the reason. Everything else under examples/ and tests/fixtures/ is expected
// to check and to have a snapshot.
const DELIBERATELY_NOT_LOWERED = {
  'orbital_wrong_units.es': 'a dimensional error, refused by the checker',
  // `strategy certify` used to be on this list: interval branch and bound was
  // the interpreter's alone. The generated Rust now emits the same search, so
  // the program is snapshotted like any other — the certificate itself is
  // compared field by field in tests/certified_parity.test.mjs.
  // The unit-conversion refusal: `real<km> + real<m>` is refused by the
  // checker (same dimension, different units), with the fix in the message.
  'units_mixed_refused.es': 'a unit error, refused by the checker',
  // A scope runs in the interpreter with its grant narrowed, and both native
  // backends refuse the construct by name (docs/ESIR-v0.2.md §3). The example
  // exists to pin that boundary, so it is deliberately not lowered.
  'capability_scope.es': 'a scope: the interpreter runs it, the backends refuse it by name',
};

// Not v0.2 programs at all. This set is empty under the `.es` reservation:
// the v0.1 line-oriented corpus removed in the 2026-12-30 cleanup (preserved in git history), and
// tests/support_matrix.test.mjs asserts every canonical file parses. Keep the
// explicit denylist so any future non-v0.2 corpus is a deliberate, visible
// exception; v0.2 checker refusals belong in DELIBERATELY_NOT_LOWERED above.
const NOT_V0_2_PROGRAMS = new Set([]);

/** Remove the parts of the emitted source that are not the program's meaning. */
function scrub(src) {
  return src
    .replace(/^\/\/ Source:.*$/gm, '// Source: <scrubbed>')
    .replace(/^\/\/ Resolution:.*$/gm, '// Resolution: <scrubbed>')
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, '<version>');
}

/** @returns {{lowered: string[]|null, refused: string|null}} */
function lower(dir, file) {
  let ast;
  try {
    ast = parse(readFileSync(join(dir, file), 'utf8'));
  } catch {
    return { lowered: null, refused: 'not a v0.2 program' };
  }
  const { errors } = checkProgram(ast);
  if (errors.length > 0) return { lowered: null, refused: errors[0].message };
  try {
    return { lowered: scrub(compileRust(ast, { resolution: 16, source: file })), refused: null };
  } catch (e) {
    return { lowered: null, refused: e.message };
  }
}

const targets = [
  ...readdirSync(EXAMPLES).filter((f) => f.endsWith('.es')).sort().map((f) => [EXAMPLES, f]),
  ...readdirSync(FIXTURES).filter((f) => f.endsWith('.es')).sort().map((f) => [FIXTURES, f]),
];

test('codegen snapshot: the generated Rust matches the committed golden files', () => {
  if (!existsSync(SNAPSHOTS)) mkdirSync(SNAPSHOTS, { recursive: true });
  const drifted = [];
  let lowered = 0;
  for (const [dir, file] of targets) {
    const { lowered: rust } = lower(dir, file);
    if (rust === null) continue;
    lowered += 1;
    const path = join(SNAPSHOTS, `${file.replace(/\.es$/, '')}.rs.txt`);
    if (UPDATE) {
      writeFileSync(path, rust);
      continue;
    }
    assert.ok(existsSync(path), `missing snapshot ${path}; run with --update and review the diff`);
    if (readFileSync(path, 'utf8') !== rust) drifted.push(file);
  }
  assert.deepEqual(drifted, [],
    `generated Rust changed for: ${drifted.join(', ')}\n` +
    'If the change is intended, run `node tests/codegen_snapshot.test.mjs --update` ' +
    'and review the snapshot diff: gate 1 requires byte-identical output on the existing suite.');
  assert.ok(lowered >= 4, `expected at least 4 lowering programs, saw ${lowered}`);
});

test('codegen snapshot: which programs lower is pinned, not inferred', () => {
  const lowered = [];
  const notLowered = new Map();
  for (const [dir, file] of targets) {
    const result = lower(dir, file);
    if (result.lowered === null) notLowered.set(file, result.refused);
    else lowered.push(file.replace(/\.es$/, ''));
  }

  // The flagship must always be covered: it is the program the Crucible runs.
  for (const required of ['orbital_design', 'design_space', 'pareto_thermal', 'cost_and_strategy', 'capability_gate']) {
    assert.ok(lowered.includes(required), `${required} must lower and be snapshotted`);
  }

  for (const file of notLowered.keys()) {
    assert.ok(
      file in DELIBERATELY_NOT_LOWERED || NOT_V0_2_PROGRAMS.has(file),
      `${file} no longer lowers (${notLowered.get(file)}) and is not on the deliberate list: ` +
      'either fix it, or add it here with the reason',
    );
  }
  for (const file of Object.keys(DELIBERATELY_NOT_LOWERED)) {
    assert.ok(notLowered.has(file), `${file} is expected to be refused but lowered; update the expectation`);
  }
  for (const file of NOT_V0_2_PROGRAMS) {
    assert.ok(notLowered.has(file), `${file} parsed as a v0.2 program; it was believed to be pilot-only`);
  }

  // Every lowered program has a snapshot on disk, and nothing else does.
  const onDisk = new Set(readdirSync(SNAPSHOTS).map((f) => f.replace(/\.rs\.txt$/, '')));
  assert.deepEqual([...onDisk].sort(), [...lowered].sort(),
    'tests/snapshots/ must match the set of lowering programs exactly (regenerate with --update)');
});
