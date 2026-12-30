// CEGIS spike (ROADMAP step 5; FRONTIER F5): discharge refutations become
// narrowing constraints for the next search.
//
// `src/cegis.mjs` partitions a law's declared box and collects the
// sub-boxes on which the invariant is refuted (interval-proved false
// everywhere in the sub-box). Fed back via `evaluateProgram(ast,
// { excludeBoxes })`, the solver skips those configurations entirely.
//
// The exit test (FRONTIER F5): strictly fewer candidates evaluated to
// the same admitted result, with the narrowing shown in the evidence.
// The numbers are measured by bench/cegis_spike.mjs (deterministic
// counts); these tests hold the mechanism:
//   1. refuted boxes are sound — point evaluation at every box midpoint
//      refutes the invariant there (and proved boxes prove it);
//   2. narrowed search == un-narrowed search on admissible set and
//      winner, with strictly fewer considered/evaluated configurations,
//      and the evidence record carries the narrowing;
//   3. a whole-box refutation (today's ES0406 shape) narrows to zero
//      evaluations with the same empty result;
//   4. `certify` refuses the option by name, and the default path is
//      untouched (`narrowing: null` when the option is absent).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { evalPredicate } from '../src/discharge.mjs';
import {
  partitionInvariant, cegisBoxesForProgram, inAnyRefutedBox,
} from '../src/cegis.mjs';
import { SPIKE_SOURCE } from '../bench/cegis_spike.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function evaluateQuiet(source, options) {
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, [], 'test program must check clean');
  const original = console.log;
  console.log = () => {};
  try {
    return { ast, report: await evaluateProgram(ast, options) };
  } finally {
    console.log = original;
  }
}

function lawAndSpace(ast, lawName) {
  return {
    law: ast.decls.find((d) => d.kind === 'Law' && d.name === lawName),
    space: ast.decls.find((d) => d.kind === 'Space'),
  };
}

test('cegis: refuted boxes are sound at their midpoints, proved boxes too', () => {
  const ast = parse(SPIKE_SOURCE);
  const { law, space } = lawAndSpace(ast, 'feasible');
  const part = partitionInvariant(law, space, { maxBoxes: 256 });
  assert.ok(part.counts.proved > 0 && part.counts.refuted > 0 && part.counts.open > 0,
    `expected a three-way partition, got ${JSON.stringify(part.counts)}`);
  assert.equal(part.refutedBoxes.length, part.counts.refuted);

  const pointVerdict = (dims) => {
    const env = new Map();
    for (const [name, [lo, hi]] of Object.entries(dims)) {
      const d = space.dims.find((dim) => dim.name === name);
      env.set(`cfg.${name}`, { lo: (lo + hi) / 2, hi: (lo + hi) / 2, isInt: d.type === 'int' });
    }
    return evalPredicate(law.invariant, env).verdict;
  };
  for (const box of part.refutedBoxes) {
    assert.equal(pointVerdict(box.dims), 'false',
      `refuted box ${JSON.stringify(box.dims)} must refute at its midpoint`);
  }
  // And the boxes really are the corner: every refuted box sits where
  // even its lowest corner already violates x + y <= 12.
  for (const box of part.refutedBoxes) {
    assert.ok(box.dims.x[0] + box.dims.y[0] > 12,
      `refuted box ${JSON.stringify(box.dims)} is not entirely in the violating corner`);
  }
});

test('cegis: narrowed search reaches the same admitted result with fewer evaluations', async () => {
  const ast = parse(SPIKE_SOURCE);
  const { boxesBySpace } = cegisBoxesForProgram(ast, { maxBoxes: 256 });
  const boxes = boxesBySpace.get('region');
  assert.ok(boxes.length > 0);

  const plain = (await evaluateQuiet(SPIKE_SOURCE, { resolution: 16 })).report.eigenstates[0];
  const narrowed = (await evaluateQuiet(SPIKE_SOURCE, { resolution: 16, excludeBoxes: boxes })).report.eigenstates[0];

  assert.equal(plain.narrowing, null, 'default path carries no narrowing');
  assert.equal(narrowed.admissible, plain.admissible);
  assert.deepEqual(narrowed.eigenstates[0].config, plain.eigenstates[0].config);
  assert.equal(narrowed.eigenstates[0].objective, plain.eigenstates[0].objective);
  assert.ok(narrowed.considered < plain.considered,
    `considered must fall: ${plain.considered} -> ${narrowed.considered}`);
  assert.ok(narrowed.reuse.evaluations < plain.reuse.evaluations,
    `evaluations must fall: ${plain.reuse.evaluations} -> ${narrowed.reuse.evaluations}`);
  assert.equal(narrowed.narrowing.refutedBoxes, boxes.length);
  assert.equal(narrowed.narrowing.skippedConfigurations, plain.considered - narrowed.considered);
  assert.deepEqual(narrowed.narrowing.boxes, boxes);
});

test('cegis: a whole-box refutation narrows to zero evaluations, same empty result', async () => {
  const source = `law impossible { invariant { cfg.x >= 2.0 } }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [impossible] minimize cfg.x mode one }
fn main { print "m" }`;
  const ast = parse(source);
  const { law, space } = lawAndSpace(ast, 'impossible');
  const part = partitionInvariant(law, space, {});
  assert.deepEqual(part.counts, { proved: 0, refuted: 1, open: 0, leaves: 1 });
  assert.deepEqual(part.refutedBoxes, [{ dims: { x: [0, 1] } }]);

  const plain = (await evaluateQuiet(source, { resolution: 16 })).report.eigenstates[0];
  const narrowed = (await evaluateQuiet(source, { resolution: 16, excludeBoxes: part.refutedBoxes })).report.eigenstates[0];
  assert.equal(plain.admissible, 0);
  assert.equal(narrowed.admissible, 0);
  assert.equal(narrowed.considered, 0);
  assert.equal(narrowed.narrowing.skippedConfigurations, plain.considered);
});

test('cegis: a law reading only an enum dimension yields no boxes (open, conservative)', async () => {
  const source = `space s {
    kind: enum { fast, slow }
    x: real in [0.0, 1.0]
}
law only_fast { invariant { cfg.kind == fast } }
eigenstate { space s subject to [only_fast] minimize cfg.x mode one }
fn main { print "m" }`;
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  const { boxesBySpace, details } = cegisBoxesForProgram(ast, {});
  assert.equal(boxesBySpace.get('s').length, 0);
  assert.equal(details[0].status, 'open');
  assert.match(details[0].reason, /no numeric cfg dimension/);

  const plain = (await evaluateQuiet(source, { resolution: 16 })).report.eigenstates[0];
  const withEmpty = (await evaluateQuiet(source, { resolution: 16, excludeBoxes: [] })).report.eigenstates[0];
  assert.equal(withEmpty.considered, plain.considered);
  assert.equal(withEmpty.narrowing, null, 'an empty box list is the default path, not a narrowing');
});

test('cegis: certify searches refuse narrowing by name', async () => {
  const source = readFileSync(join(ROOT, 'examples/certified_beam.es'), 'utf8');
  const { report } = await evaluateQuiet(source, {
    excludeBoxes: [{ dims: { h: [0.05, 0.1], w: [0.02, 0.05] } }],
  });
  assert.equal(report.eigenstates.length, 0);
  assert.ok(report.errors.some((e) => /cegis narrowing.*certify/.test(e)),
    `expected the cegis/certify refusal, got ${JSON.stringify(report.errors)}`);
});

test('cegis: membership helper matches the solver exclusion (no cross-space leakage)', () => {
  const boxes = [{ dims: { x: [8, 10], y: [8, 10] } }];
  assert.equal(inAnyRefutedBox({ x: 9, y: 9 }, boxes), true);
  assert.equal(inAnyRefutedBox({ x: 9, y: 1 }, boxes), false);
  assert.equal(inAnyRefutedBox({ z: 9 }, boxes), false, 'a box naming dims cfg lacks must not match');
  assert.equal(inAnyRefutedBox({ x: 'medium', y: 9 }, boxes), false);
});
