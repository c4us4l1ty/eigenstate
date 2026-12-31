// Certified-search parity for the C backend: the emitted binary must prove the
// *same* bound the interpreter proves.
//
// This is `tests/certified_parity.test.mjs`'s claim, asked of a third engine.
// The deliverable of a `certify` search is not a row, it is a certificate: a
// status, a proven gap, a box count, a claim sentence. Those numbers come out of
// a best-first search whose every ordering decision — which axis splits, which
// box pops first, when the incumbent updates, how many points each box samples —
// has to match, or two engines report two different proven gaps and both call
// them proven. So the comparison here is on the `certified` block, field for
// field and in order, plus the row that block describes.
//
// What the C backend certifies is the **algebraic, unconstrained fragment**:
// numbers, `+ - * /`, unary minus, `abs/min/max/sqrt`, `pow` with a literal
// integer exponent, real and int dimensions. Constraints are refused (the
// reference narrows a box with bisection and HC4 inverse propagation before
// sampling, and neither pass is emitted in C yet), and so are the
// transcendentals (the reference's `exp/log/sin/cos` enclosures end at fdlibm
// endpoints; C's libm is a different implementation, so the same expression
// would enclose a different interval). Refusing those is the point: a C search
// that skipped narrowing would report a *different* certificate under the same
// name, which is worse than reporting none. `certifyCBlockers` (src/esir.mjs)
// owns those sentences; the refusal tests below pin them.
//
// Nothing here claims new search power. The claim is that the strongest sentence
// this language can say is no longer a property of two engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';
import { backendRefusals, BACKEND_SUPPORT } from '../src/esir.mjs';

const RESOLUTION = 16;
const work = mkdtempSync(join(tmpdir(), 'es-c-certify-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const cc = detectCc();
const SKIP = !cc && 'no C compiler found';
if (cc) checkProgram(parse('space s { x: real in [0.0, 1.0] }'), {}); // register the checker once

let counter = 0;
function build(src) {
  const name = `p${counter++}`;
  const ast = parse(src);
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  const csrc = compileC(ast, { source: file, resolution: RESOLUTION });
  const cfile = join(work, `${name}.c`);
  writeFileSync(cfile, csrc);
  return buildC(csrc, { out: join(work, name) }).binary;
}

function cRecord(binary) {
  const out = execFileSync(binary, { encoding: 'utf8' });
  const records = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l));
  assert.equal(records.length, 1, `expected one record, got:\n${out}`);
  return records[0];
}

/** The parts of a search record both engines must agree on, exactly. */
function shared(record) {
  return {
    considered: record.considered,
    admissible: record.admissible,
    returned: record.returned,
    strategy: record.strategy,
    guarantee: record.guarantee,
    sample: record.sample,
    certified: record.certified,
    config: record.eigenstates.length ? record.eigenstates[0].config : null,
    objective: record.eigenstates.length ? record.eigenstates[0].objective : null,
  };
}

async function both(src) {
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: RESOLUTION });
  assert.deepEqual(report.errors, [], 'the interpreter must accept the program');
  // Through JSON, because the record is the artifact: an infinite gap is `null`
  // in it, and `5e-324` and `0` are the same number to `deepEqual` but not to a
  // certificate reader who is checking the claim sentence against the gap.
  const interp = JSON.parse(JSON.stringify(report.eigenstates[0]));
  const printed = JSON.stringify(shared(interp));
  const fromC = cRecord(build(src));
  return { interp, fromC, printed, cText: JSON.stringify(shared(fromC)) };
}

// The four shapes a certificate takes in the admitted fragment. `certified_gap`
// is reachable twice: once by exhausting the default 20000-box budget on a
// shallow maximum, once by handing the search a budget of 6 boxes.
const PROGRAMS = {
  'a quadratic whose optimum is interior': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize abs(cfg.x - 0.37) * abs(cfg.x - 0.37) + abs(cfg.y - 0.61) * abs(cfg.y - 0.61) as err
        strategy certify 0.000001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 37, splits: 36, evaluated: 119, gap: 1.373291015625104e-7 },
  },
  'a maximum that only proves after the default budget': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      eigenstate {
        space s
        maximize cfg.x * (1.0 - cfg.x) + cfg.y * cfg.y as gain
        strategy certify 0.0000001
        mode one
      }`,
    pinned: { status: 'certified_gap', boxes: 20001, splitFloor: 20000, gapBelow: 0.000001 },
  },
  'a square root over a ring': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize sqrt((cfg.x - 0.3) * (cfg.x - 0.3) + (cfg.y - 0.7) * (cfg.y - 0.7)) as err
        strategy certify 0.000000001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 221, gap: 0 },
  },
  'three dimensions, mixed signs': {
    src: `
      space s { a: real in [-1.0, 1.0]  b: real in [0.0, 2.0]  c: real in [2.0, 3.0] }
      eigenstate {
        space s
        minimize (cfg.a + 0.4) * (cfg.a + 0.4) + (cfg.b - 1.25) * (cfg.b - 1.25) + abs(cfg.c - 2.5) as err
        strategy certify 0.0000001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 145 },
  },
  'an integer dimension beside a real one': {
    src: `
      space s { n: int in [0, 40]  x: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize (cfg.x - 0.4) * (cfg.x - 0.4) + (cfg.n - 17) * (cfg.n - 17) * 0.0001 as err
        strategy certify 0.000001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 29 },
  },
  'a division in the objective': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize cfg.x / (cfg.y + 1.0) as err
        strategy certify 0.000001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 1, splits: 0 },
  },
  'a declared box budget of six': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize (cfg.x - 0.123) * (cfg.x - 0.123) + (cfg.y - 0.877) * (cfg.y - 0.877) as err
        strategy certify 0.00000000001 6
        mode one
      }`,
    pinned: { status: 'certified_gap', boxes: 7, budget: 6, gap: 0.016133 },
  },
};

for (const [name, { src, pinned }] of Object.entries(PROGRAMS)) {
  test(`certify in C (${name}): the certificate matches the interpreter field for field`, { skip: SKIP }, async () => {
    const { fromC, cText, printed } = await both(src);
    assert.equal(cText, printed, 'the C binary must report the interpreter’s certificate, in field order');
    // Field order is part of the artifact: a reader parsing a record with a
    // streaming parser sees `method` before `status`, and the reference says so.
    assert.deepEqual(Object.keys(fromC.certified), [
      'method', 'tolerance', 'budget', 'gap', 'boxes', 'splits', 'evaluated', 'remaining',
      'pruned_by_bound', 'pruned_infeasible', 'narrowed', 'revised', 'status', 'objective',
      'direction', 'claim',
    ]);
    assert.equal(fromC.certified.method, 'branch_and_bound_over_intervals');
    assert.equal(fromC.certified.status, pinned.status);
    if (pinned.boxes !== undefined) assert.equal(fromC.certified.boxes, pinned.boxes);
    if (pinned.splits !== undefined) assert.equal(fromC.certified.splits, pinned.splits);
    if (pinned.evaluated !== undefined) assert.equal(fromC.certified.evaluated, pinned.evaluated);
    if (pinned.budget !== undefined) assert.equal(fromC.certified.budget, pinned.budget);
    if (pinned.gap !== undefined) assert.equal(fromC.certified.gap, pinned.gap);
    if (pinned.gapBelow !== undefined) assert.ok(fromC.certified.gap < pinned.gapBelow, `gap ${fromC.certified.gap}`);
    if (pinned.splitFloor !== undefined) assert.ok(fromC.certified.splits >= pinned.splitFloor);
    // Snapshot the whole block so a drift in any counter fails here rather than
    // in a diff of two records nobody reads.
    assert.equal(fromC.certified.remaining >= 0, true);
    assert.equal(fromC.certified.narrowed, 0, 'no constraints, so nothing to narrow');
    assert.equal(fromC.certified.revised, 0);
    assert.equal(fromC.certified.pruned_infeasible, 0);
  });
}

test('certify in C: the claim sentence is the interpreter’s, digits included', { skip: SKIP }, async () => {
  const { fromC, interp } = await both(PROGRAMS['a quadratic whose optimum is interior'].src);
  assert.equal(
    fromC.certified.claim,
    'no configuration in the space is smaller than the reported value by more than the 0.000001 tolerance',
  );
  assert.equal(fromC.certified.claim, interp.certified.claim);
  assert.equal(fromC.certified.tolerance, 0.000001);
  // The gap text in `sample.tolerance` is the shortest round-trip form of the
  // same double, not `%f`: the reference prints `1e-6` as `0.000001` because
  // that is shorter in its layout, and the C emitter reproduces that layout
  // rather than one of C's printf defaults.
  assert.equal(fromC.sample.tolerance, 0.000001);
});

test('certify in C: the budget-exhausted certificate says so, and says how far it got', { skip: SKIP }, async () => {
  const { fromC } = await both(PROGRAMS['a declared box budget of six'].src);
  assert.equal(fromC.certified.status, 'certified_gap');
  assert.equal(fromC.guarantee, 'certified_gap');
  assert.equal(fromC.certified.budget, 6);
  assert.match(fromC.certified.claim, /budget exhausted before the/);
  // The budget is a cap on boxes, and the search stops at the cap it was given
  // rather than at the default one.
  assert.equal(fromC.certified.boxes, 7);
});

// ---- refusals: the part of `certify` the C backend does not carry -----------

test('certify in C: constraints are refused by name, not silently skipped', () => {
  const src = `
    space beam { h: real in [0.05, 0.30]  w: real in [0.02, 0.15] }
    constraint stiff { cfg.h * cfg.h * cfg.h * cfg.w >= 0.0002 }
    eigenstate { space beam subject to [stiff] minimize cfg.h * cfg.w as area strategy certify 0.00001 mode one }`;
  const refusals = backendRefusals(parse(src), 'c');
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /search strategy 'certify': constraints/);
  assert.match(refusals[0], /HC4/);
  // The same program is admissible on the native backend: the refusal is about
  // what this emitter carries, not about the program.
  assert.deepEqual(backendRefusals(parse(src), 'native'), []);
});

test('certify in C: the transcendentals are refused, naming the one that was used', () => {
  for (const [call, inner] of [['exp', 'cfg.x'], ['log', 'cfg.x + 1.0'], ['sin', 'cfg.x'], ['cos', 'cfg.x']]) {
    const src = `
      space s { x: real in [0.0, 1.0] }
      eigenstate { space s minimize ${call}(${inner}) as err strategy certify 0.0001 mode one }`;
    const refusals = backendRefusals(parse(src), 'c');
    assert.equal(refusals.length, 1, `${call}: ${JSON.stringify(refusals)}`);
    assert.match(refusals[0], new RegExp(`builtin '${call}' in the objective`));
    assert.match(refusals[0], /fdlibm/);
  }
});

test('certify in C: a profile read is refused', () => {
  const src = `
    profile p { alpha: real = 0.5 }
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s profile p minimize profile.alpha * cfg.x as err strategy certify 0.0001 mode one }`;
  const refusals = backendRefusals(parse(src), 'c');
  assert.ok(refusals.some((r) => /search strategy 'certify': profile/.test(r)), JSON.stringify(refusals));
});

test('certify: no dead keys — the strategy is not in C’s refused table', () => {
  assert.equal(Object.hasOwn(BACKEND_SUPPORT.c.refusedStrategies, 'certify'), false);
  assert.equal(BACKEND_SUPPORT.c.certifyOverIntervals, 'algebraic');
  assert.equal(BACKEND_SUPPORT.native.certifyOverIntervals, 'full');
  // Whatever is emitted is refused per reason first: a construct with no
  // enclosure cannot become legal by changing backend.
  const enumDim = `
    space s { kind: enum { a, b }  x: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`;
  assert.match(backendRefusals(parse(enumDim), 'c')[0], /search strategy 'certify': dimension 'kind'/);
});
