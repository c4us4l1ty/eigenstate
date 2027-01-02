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
// What the C backend certifies: numbers, `+ - * /`, unary minus,
// `abs/min/max/sqrt`, `pow` with a literal integer exponent, real and int
// dimensions, `exp`/`log`/`sin`/`cos` through the reference's own enclosure
// rules over the fdlibm endpoints (docs/ESIR-v0.2.md §1.42), and — since §1.43 —
// `subject to` constraints, narrowed by the same two passes the reference runs:
// HC4 inverse propagation over a neutral node table both compiled backends share
// (`src/codegen/hc4-ir.mjs`), then box-consistency bisection.
//
// Constraints were the last thing the search *walked differently*: a box that
// one engine narrows and the other does not is split into different children,
// sampled in a different order, and counted differently, so the two certificates
// would carry different proven gaps under the same name. The parity claims below
// therefore compare the constrained records field for field — counters included,
// `narrowed` and `revised` specifically, because those two are the narrowing
// itself and a port that skipped a pass would still prove a correct bound, just
// a different one.
//
// Nothing here claims new search power. The claim is that the strongest sentence
// this language can say is no longer a property of two engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';
import { compileNative as compileNativeRust, detectRustc } from '../src/codegen/native.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { backendRefusals, BACKEND_SUPPORT } from '../src/esir.mjs';
import { FDLIBM_C } from '../src/codegen/fdlibm.mjs';
import { certifyPrelude } from '../src/codegen/c_certify.mjs';
import { expI, logI, sinI, cosI } from '../src/interval.mjs';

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

/** The same read of a native binary's record (used by the three-engine claim). */
const nativeRecord = cRecord;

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
    // The row's constraint evidence: a certificate that names the returned point
    // has to say which checks it passed. The interpreter files it under
    // `evidence`, the compiled engines beside the objective; `??` reads both
    // spellings, which is the same join `tests/certified_parity.test.mjs` makes.
    constraint_results: record.eigenstates.length
      ? (record.eigenstates[0].constraint_results ?? record.eigenstates[0].evidence?.constraint_results ?? null)
      : null,
    classification: record.eigenstates.length ? (record.eigenstates[0].classification ?? null) : null,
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
    pinned: { status: 'certified_optimal', boxes: 37, splits: 36, evaluated: 119, remaining: 11, narrowed: 0, revised: 0, pruned_by_bound: 8, pruned_infeasible: 0, gap: 1.373291015625104e-7 },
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
    pinned: { status: 'certified_gap', boxes: 20001, splits: 20000, evaluated: 60011, remaining: 3245, narrowed: 0, revised: 0, pruned_by_bound: 6756, pruned_infeasible: 0, gap: 2.1607184019778458e-7 },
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
    pinned: { status: 'certified_optimal', boxes: 221, splits: 220, evaluated: 671, remaining: 56, narrowed: 0, revised: 0, pruned_by_bound: 51, pruned_infeasible: 0, gap: 0 },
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
    pinned: { status: 'certified_optimal', boxes: 149, splits: 148, evaluated: 456, remaining: 23, narrowed: 0, revised: 0, pruned_by_bound: 52, pruned_infeasible: 0, gap: 6.914138793945746e-8 },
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
    pinned: { status: 'certified_optimal', boxes: 29, splits: 28, evaluated: 95, remaining: 11, narrowed: 0, revised: 0, pruned_by_bound: 4, pruned_infeasible: 0, gap: 1.5258789062498267e-7 },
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
    pinned: { status: 'certified_optimal', boxes: 1, splits: 0, evaluated: 11, remaining: 1, narrowed: 0, revised: 0, pruned_by_bound: 0, pruned_infeasible: 0, gap: 5e-324 },
  },
  // §1.42: the transcendental enclosures. A sin/cos box straddling a critical
  // point is the case the phase rule exists for, and `exp` of a negative
  // coordinate is the case where a libm endpoint one ulp away would move the
  // proven gap — so both records are compared field for field, not just for the
  // returned row.
  'an exponential and a sine in one objective': {
    src: `
      space s { x: real in [0.5, 2.5] }
      eigenstate {
        space s
        minimize exp(-cfg.x) + sin(cfg.x) as f
        strategy certify 0.001
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 3, splits: 2, evaluated: 11, remaining: 1, narrowed: 0, revised: 0, pruned_by_bound: 1, pruned_infeasible: 0, gap: 2.220446049250313e-16 },
  },
  'a cosine over a box wider than a period': {
    src: `
      space s { x: real in [-4.0, 4.0] }
      eigenstate {
        space s
        minimize cos(cfg.x) as f
        strategy certify 0.05
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 5, splits: 4, evaluated: 17, remaining: 2, narrowed: 0, revised: 0, pruned_by_bound: 1, pruned_infeasible: 0, gap: 0.010007503399554807 },
  },
  'a logarithm beside a sine': {
    src: `
      space s { x: real in [1.0, 2.2]  y: real in [0.0, 0.6] }
      eigenstate {
        space s
        minimize sin(cfg.x) + cos(cfg.y) as f
        strategy certify 0.02
        mode one
      }`,
    pinned: { status: 'certified_optimal', boxes: 1, splits: 0, evaluated: 11, remaining: 1, narrowed: 0, revised: 0, pruned_by_bound: 0, pruned_infeasible: 0, gap: 2.220446049250313e-16 },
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
    pinned: { status: 'certified_gap', boxes: 7, splits: 6, evaluated: 29, remaining: 4, narrowed: 0, revised: 0, pruned_by_bound: 0, pruned_infeasible: 0, gap: 0.016133 },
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
      'pruned_by_bound', 'pruned_infeasible', 'narrowed', 'revised', 'narrowing', 'status',
      'objective', 'direction', 'claim',
    ]);
    // No constraints, so there is no pass to describe (docs/ESIR-v0.2.md §1.48).
    assert.deepEqual(fromC.certified.narrowing, []);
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

// The constrained fragment, one program per narrowing rule: a half-plane
// (bisection actually narrows — `narrowed` is 224 below), an equality on an int
// dimension (inverse propagation snaps a coordinate), a disjunction and a
// negation (three-valued `&&`/`||`/`!` over enclosures), a product and a quotient
// (the two inverse directions that have to stay independent), a root the
// constraints refute outright (`proven_infeasible`, zero evaluations), and the
// two-constraint case where both are carried by the same search.
//
// Each `pinned` block is the *interpreter's* answer, written down; nothing here
// was read off the C binary.
const CONSTRAINED = {
  'a half-plane': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint hp { cfg.x + cfg.y >= 1.2 }
      eigenstate { space s subject to [hp] minimize cfg.x * cfg.x + cfg.y * cfg.y as err strategy certify 0.0001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 1177, splits: 1176, evaluated: 3539, remaining: 257, narrowed: 0, revised: 448, pruned_by_bound: 332, pruned_infeasible: 0, gap: 0.00009943962097203052, narrowing: 'inverse_rules' },
  },
  'an equality on an integer dimension': {
    src: `
      space s { n: int in [0, 16]  x: real in [0.0, 1.0] }
      constraint pick { cfg.n == 7 }
      eigenstate { space s subject to [pick] minimize (cfg.x - 0.3) * (cfg.x - 0.3) + (cfg.n - 7.0) * (cfg.n - 7.0) as err strategy certify 0.0001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 11, splits: 10, evaluated: 35, remaining: 3, narrowed: 0, revised: 1, pruned_by_bound: 3, pruned_infeasible: 0, gap: 0.00000976562499999993, narrowing: 'inverse_rules' },
  },
  'a disjunction': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint either { cfg.x <= 0.2 || cfg.y >= 0.8 }
      eigenstate { space s subject to [either] minimize (cfg.x - 0.5) * (cfg.x - 0.5) + (cfg.y - 0.5) * (cfg.y - 0.5) as err strategy certify 0.0001 mode one }`,
    // `narrowed: 224` is bisection narrowing, not HC4: the HC4 subset has no
    // rule for `||`, so this program is the one that proves the box-consistency
    // pass is emitted and not merely the inverse pass.
    pinned: { status: 'certified_optimal', boxes: 577, splits: 576, evaluated: 1739, remaining: 79, narrowed: 224, revised: 0, pruned_by_bound: 210, pruned_infeasible: 0, gap: 0.00009930226951843091, narrowing: 'bisection_only' },
  },
  'a negated conjunction': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint outside { !(cfg.x <= 0.5 && cfg.y <= 0.5) }
      eigenstate { space s subject to [outside] minimize (cfg.x - 0.25) * (cfg.x - 0.25) + (cfg.y - 0.25) * (cfg.y - 0.25) as err strategy certify 0.0001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 127, splits: 126, evaluated: 389, remaining: 30, narrowed: 1, revised: 0, pruned_by_bound: 34, pruned_infeasible: 0, gap: 0.000061109662055997, narrowing: 'bisection_only' },
  },
  'a product': {
    src: `
      space s { x: real in [0.5, 2.0]  y: real in [0.5, 2.0] }
      constraint hyperbola { cfg.x * cfg.y >= 1.5 }
      eigenstate { space s subject to [hyperbola] minimize cfg.x * cfg.x + cfg.y * cfg.y as err strategy certify 0.0001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 1649, splits: 1648, evaluated: 4955, remaining: 361, narrowed: 0, revised: 553, pruned_by_bound: 464, pruned_infeasible: 0, gap: 0.00009993886656944895, narrowing: 'inverse_rules' },
  },
  'a quotient': {
    src: `
      space s { x: real in [0.5, 2.0]  y: real in [0.5, 2.0] }
      constraint ratio { cfg.x / cfg.y >= 2.0 }
      eigenstate { space s subject to [ratio] minimize (cfg.x - 1.5) * (cfg.x - 1.5) + (cfg.y - 0.6) * (cfg.y - 0.6) as err strategy certify 0.00001 mode one }`,
    // A division *inside the predicate*: the HC4 node table carries `Div` as its
    // own kind, and evaluating it as a product (the neighbouring kind) leaves
    // every other claim in this suite green while this one moves.
    pinned: { status: 'certified_optimal', boxes: 45, splits: 44, evaluated: 143, remaining: 7, narrowed: 0, revised: 4, pruned_by_bound: 16, pruned_infeasible: 0, gap: 0.0000024414062500000695, narrowing: 'inverse_rules' },

  },
  // The two programs that distinguish the `Div` node's *enclosure* from an
  // unbounded one (docs/ESIR-v0.2.md §1.46). §1.43 measured that no program in
  // the corpus did; these do, because their quotient's upper bound is tighter
  // than the right-hand side it is compared against, so evaluating the node as
  // a whole line changes how much the inverse rule can tighten — `revised: 13`
  // against 10 for the first, 18 against 10 for the second.
  'a quotient whose enclosure is tighter than its comparison': {
    src: `
      space s { x: real in [0.5, 2.0]  y: real in [1.0, 4.0] }
      constraint half { cfg.x / cfg.y <= 0.5 }
      eigenstate { space s subject to [half] minimize abs(cfg.x - 1.0) + abs(cfg.y - 2.0) as err strategy certify 0.001 2000 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 29, splits: 28, evaluated: 95, remaining: 15, narrowed: 0, revised: 13, pruned_by_bound: 0, pruned_infeasible: 0, gap: 0.000976562499999778, narrowing: 'inverse_rules' },
  },
  'a quotient that crosses zero': {
    src: `
      space s { x: real in [-1.0, 2.0]  y: real in [-2.0, 2.0] }
      constraint half { cfg.x / cfg.y <= 0.5 }
      eigenstate { space s subject to [half] minimize abs(cfg.x - 1.0) + abs(cfg.y - 2.0) as err strategy certify 0.001 2000 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 43, splits: 42, evaluated: 137, remaining: 11, narrowed: 0, revised: 18, pruned_by_bound: 11, pruned_infeasible: 0, gap: 0.000976562499999778, narrowing: 'inverse_rules' },
  },
  'a square root of a square': {
    src: `
      space s { x: real in [-1.0, 1.0] }
      constraint ring { cfg.x * cfg.x >= 0.5 }
      eigenstate { space s subject to [ring] minimize abs(cfg.x) as err strategy certify 0.0001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 45, splits: 44, evaluated: 137, remaining: 2, narrowed: 0, revised: 2, pruned_by_bound: 21, pruned_infeasible: 0, gap: 0.0000715071334993489, narrowing: 'inverse_rules' },
  },
  'a root the constraints refute': {
    src: `
      space s { x: real in [0.0, 1.0] }
      constraint impossible { cfg.x <= 0.2 && cfg.x >= 0.8 }
      eigenstate { space s subject to [impossible] minimize cfg.x as err strategy certify 0.0001 mode one }`,
    // No sampling at all: the narrowed root is empty, which the C search has to
    // learn before it pushes anything, or it reports `no_feasible_point_found`
    // after spending evaluations on a box it could already refute.
    pinned: { status: 'proven_infeasible', boxes: 1, splits: 0, evaluated: 0, remaining: 0, narrowed: 0, revised: 0, pruned_by_bound: 0, pruned_infeasible: 0, gap: 0, narrowing: 'bisection_only' },
  },
  'a chain that gives out partway': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint a { cfg.x + cfg.y >= 1.1 }
      constraint b { cfg.x * cfg.y >= 0.05 }
      constraint c { cfg.x - cfg.y >= 0.3 }
      eigenstate { space s subject to [a, b, c] minimize cfg.x * cfg.x + cfg.y * cfg.y as err strategy certify 0.001 mode one }`,
    // The counter that caught a port bug: a box whose narrowing gives out
    // halfway contributes nothing to `revised`, because the reference returns
    // before adding what the failing pass accumulated. Committing early — which
    // the first version of this emitter did, and the native backend still did —
    // reports 17 where the interpreter reports 16.
    // `pruned_infeasible: 1` is the only program in this corpus where a box is
    // dropped for infeasibility rather than for the bound, so it is also the
    // only one that pins those two sites; removing either leaves the other
    // claims green.
    pinned: { status: 'certified_optimal', boxes: 35, splits: 34, evaluated: 110, remaining: 7, narrowed: 0, revised: 16, pruned_by_bound: 10, pruned_infeasible: 1, gap: 0.0006447029113770819 },
  },
  'three constraints where one HC4 round is not enough': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint a { cfg.x + cfg.y >= 1.0 }
      constraint b { cfg.x * cfg.y >= 0.1 }
      constraint c { cfg.x - cfg.y >= 0.2 }
      eigenstate { space s subject to [a, b, c] minimize (cfg.x - 0.9) * (cfg.x - 0.9) + (cfg.y - 0.1) * (cfg.y - 0.1) as err strategy certify 0.001 mode one }`,
    // The round count, pinned. Each constraint's inverse rule feeds the next, so
    // a single pass is not a fixpoint: with one round instead of `HC4_ROUNDS`
    // this search splits 17 boxes and evaluates 59 points instead of 15 and 53,
    // and the record stops matching. Measured by rebuilding with the loop bound
    // forced to 1 (docs/ESIR-v0.2.md §1.43).
    pinned: { status: 'certified_optimal', boxes: 15, splits: 14, evaluated: 53, remaining: 4, narrowed: 0, revised: 10, pruned_by_bound: 4, pruned_infeasible: 0, gap: 0.0009026853605653218 },
  },
  'two constraints': {
    src: `
      space s { x: real in [0.0, 2.0]  y: real in [0.0, 2.0] }
      constraint lower { cfg.x + cfg.y >= 1.0 }
      constraint upper { cfg.x + cfg.y <= 1.6 }
      eigenstate { space s subject to [lower, upper] minimize (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err strategy certify 0.00001 mode one }`,
    pinned: { status: 'certified_optimal', boxes: 1869, splits: 1868, evaluated: 5615, remaining: 412, narrowed: 0, revised: 647, pruned_by_bound: 523, pruned_infeasible: 0, gap: 0.000009962241165478725 },
  },
  // The one status neither backend had ever *reached* (docs/ESIR-v0.2.md §1.47):
  // a budget so small that every shipped sample is inadmissible and infeasibility
  // is not provable, so the search exhausts with no incumbent. The band
  // `0.6 <= x + y <= 0.65` is between every pair of sample sums, and one box of
  // budget runs out before the split finds one.
  'no feasible point found, the budget runs out': {
    src: `
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint band { cfg.x + cfg.y >= 0.6 && cfg.x + cfg.y <= 0.65 }
      eigenstate { space s subject to [band] minimize (cfg.x - 0.5) * (cfg.x - 0.5) + (cfg.y - 0.5) * (cfg.y - 0.5) as err strategy certify 0.001 1 mode one }`,
    pinned: { status: 'no_feasible_point_found', boxes: 1, splits: 0, evaluated: 11, remaining: 1, narrowed: 0, revised: 0, pruned_by_bound: 0, pruned_infeasible: 0, narrowing: 'bisection_only' },
  },
};

for (const [name, { src, pinned }] of Object.entries(CONSTRAINED)) {
  test(`certify in C: a constrained search proves the interpreter's certificate — ${name}`, async () => {
    const { interp, fromC, printed, cText } = await both(src);
    assert.equal(cText, printed, `C record differs from the interpreter for ${name}`);
    // A certificate record is JSON, and a record that only *looks* like JSON is
    // how §1.47's `Infinity` gap survived: a gap with no incumbent is `null`.
    assert.doesNotThrow(() => JSON.parse(cText), `the C record for ${name} is not JSON`);
    for (const [key, value] of Object.entries(pinned)) {
      if (key === 'narrowing') continue; // a list, checked below
      const seen = key in interp.certified ? interp.certified[key] : interp[key];
      assert.equal(seen, value, `the interpreter's own ${key} moved — the pinned value is stale`);
      assert.equal(key in fromC.certified ? fromC.certified[key] : fromC[key], value, `C disagrees on ${key} for ${name}`);
    }
    // Which pass each constraint gets (docs/ESIR-v0.2.md §1.48). A constraint
    // outside the HC4 subset is listed as bisection-only: its coordinates are
    // narrowed only by discarding halves, so its contribution shows up in
    // `narrowed` and never in `revised`.
    if (pinned.narrowing !== undefined) {
      assert.deepEqual(interp.certified.narrowing.map((n) => n.method), [pinned.narrowing],
        `the interpreter's own method list moved for ${name}`);
      assert.deepEqual(fromC.certified.narrowing, interp.certified.narrowing,
        `C disagrees on the method list for ${name}`);
      if (pinned.narrowing === 'bisection_only') {
        assert.equal(fromC.certified.revised, 0, `a bisection-only constraint revised a coordinate in ${name}`);
      }
    }
    // The certificate names the checks the returned point passed, in both
    // engines: a row with an empty evidence list is a different record.
    assert.equal(interp.certified.status, pinned.status);
    if (interp.admissible > 0) {
      const evidence = interp.eigenstates[0].constraint_results ?? interp.eigenstates[0].evidence?.constraint_results;
      assert.ok(evidence.length >= 1, `no constraint evidence in ${name}`);
      assert.equal(fromC.eigenstates[0].constraint_results.length, evidence.length);
      assert.deepEqual(fromC.eigenstates[0].classification, interp.eigenstates[0].classification);
    }
  });
}

test('certify in C: a certificate with no incumbent has a null gap in memory too', async () => {
  // `no_feasible_point_found` and `proven_infeasible` have no finite gap, and the
  // record is a JSON artifact: `JSON.stringify` writes a non-finite number as
  // `null`, and §1.47 fixed the C printer to do the same. The interpreter's
  // in-memory record kept `Infinity`, so the object disagreed with its own text
  // (docs/ESIR-v0.2.md §1.52) — found by the seeded `certify_profile_constraint`
  // shape in tests/differential.test.mjs, not by this file.
  const src = `
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint band { cfg.x + cfg.y >= 0.6 && cfg.x + cfg.y <= 0.65 }
    eigenstate { space s subject to [band] minimize (cfg.x - 0.5) * (cfg.x - 0.5) + (cfg.y - 0.5) * (cfg.y - 0.5) as err strategy certify 0.001 1 mode one }`;
  const { interp, fromC } = await both(src);
  assert.equal(interp.certified.status, 'no_feasible_point_found');
  assert.equal(interp.certified.gap, null);
  assert.equal(fromC.certified.gap, null);
  // The object and its own round trip are the same record: no value in it is
  // outside JSON's number range.
  assert.deepEqual(JSON.parse(JSON.stringify(interp.certified)), interp.certified);
});

test('certify in C: a constrained search is no longer refused, and neither is a profile read', () => {
  const src = `
    space beam { h: real in [0.05, 0.30]  w: real in [0.02, 0.15] }
    constraint stiff { cfg.h * cfg.h * cfg.h * cfg.w >= 0.0002 }
    eigenstate { space beam subject to [stiff] minimize cfg.h * cfg.w as area strategy certify 0.00001 mode one }`;
  assert.deepEqual(backendRefusals(parse(src), 'c'), []);
  // §1.44: a profile read inside a certified search, which was the last sentence
  // this backend had to say about `certify`. The record is a compile-time
  // constant in every engine, so its enclosure is a point — refusing it was a
  // gap in the emitter, not in the semantics.
  const withProfile = `
    profile p { alpha: real = 0.5 }
    space s { x: real in [0.0, 1.0] }
    constraint c { profile.alpha * cfg.x >= 0.25 }
    eigenstate { space s profile p subject to [c] minimize profile.alpha * cfg.x as err strategy certify 0.0001 mode one }`;
  assert.deepEqual(backendRefusals(parse(withProfile), 'c'), []);
  // What is still refused is refused by the same walker, with the same words, in
  // both compiled backends: a discrete dimension has no enclosure anywhere.
  const discrete = `
    space s { kind: enum { a, b }  x: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`;
  assert.deepEqual(backendRefusals(parse(discrete), 'c'), backendRefusals(parse(discrete), 'native'));
});

test('certify in C: a certified search over a profile proves the interpreter\'s certificate', async () => {
  const src = `
    profile p { alpha: real = 0.5  k: int = 3 }
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint lower { profile.alpha * (cfg.x + cfg.y) >= 0.6 }
    eigenstate { space s profile p subject to [lower] minimize profile.alpha * (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err strategy certify 0.0001 mode one }`;
  const { interp, fromC, printed, cText } = await both(src);
  assert.equal(cText, printed, 'C record differs from the interpreter for a profile-read certificate');
  // The certificate leads with the profile it was computed under.
  assert.equal(fromC.profile, 'p');
  assert.equal(interp.certified.status, 'certified_optimal');
  // The numbers moved when §1.55 fixed the pruning rule: the search now keeps the
  // boxes that can still beat the incumbent instead of discarding exactly those,
  // so it refines to the tolerance rather than stopping early. Same certificate,
  // honestly earned.
  assert.equal(interp.certified.boxes, 691);
  assert.equal(interp.certified.evaluated, 2081);
  // Since §1.50 a constraint written in terms of the profile carries an inverse
  // rule: `profile.alpha * (x + y) >= 0.6` is `0.5 * (x + y) >= 0.6` to the
  // encoder, so this certificate narrows by revision and not by bisection.
  assert.deepEqual(interp.certified.narrowing, [{ constraint: 'lower', method: 'inverse_rules' }]);
  assert.equal(interp.certified.revised, 236);
  assert.equal(interp.certified.narrowed, 0);
});

test('certify in C: a profile read costs a certificate nothing', async () => {
  // The same search written twice — once through the profile, once with the
  // literals folded in by hand (docs/ESIR-v0.2.md §1.50). A profile is a
  // compile-time constant record, so the two programs mean the same thing; the
  // claim is that the certificate knows that, in three engines, field for field
  // and digit for digit.
  const withProfile = `
    profile p { alpha: real = 0.5  k: int = 3 }
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint lower { profile.alpha * (cfg.x + cfg.y) >= 0.6 }
    eigenstate {
      space s profile p subject to [lower]
      minimize profile.alpha * (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err
      strategy certify 0.0001
      mode one
    }`;
  const withLiterals = `
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint lower { 0.5 * (cfg.x + cfg.y) >= 0.6 }
    eigenstate {
      space s subject to [lower]
      minimize 0.5 * (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err
      strategy certify 0.0001
      mode one
    }`;
  const a = await both(withProfile);
  const b = await both(withLiterals);
  assert.equal(a.interp.profile, 'p');
  assert.equal(b.interp.profile, null);
  assert.equal(JSON.stringify(a.interp.certified), JSON.stringify(b.interp.certified),
    'the certificate depends on how the constant was spelled');
  assert.deepEqual(a.fromC.certified, b.fromC.certified,
    'the C certificate depends on how the constant was spelled');
  // The two records differ in exactly one place, and it is the right one: the
  // evidence quotes the predicate as the program spelled it. Everything the
  // record *claims* — boxes, evaluations, the gap, the counters — is identical.
  const normalise = (text) => text.replaceAll('profile.alpha * (cfg.x + cfg.y)', '0.5 * (cfg.x + cfg.y)');
  assert.equal(normalise(a.cText), b.cText, 'the C record differs beyond the quoted predicate');
});

// The constraint pass travels with the constraints (docs/ESIR-v0.2.md §1.45).
// An unconstrained certificate runs no narrowing and has no predicate to refuse,
// so nothing calls the pass — carrying it would be dead code in the source a
// reader has to audit (the compilers drop it from the binary either way, which
// is measured in the docs rather than claimed here).
test('certify in C: the constraint pass is emitted only when a search has constraints', () => {
  const unconstrained = `
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`;
  const constrained = `
    space s { x: real in [0.0, 1.0] }
    constraint c { cfg.x >= 0.5 }
    eigenstate { space s subject to [c] minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`;
  const plain = compileC(parse(unconstrained), { resolution: RESOLUTION });
  const bound = compileC(parse(constrained), { resolution: RESOLUTION });
  for (const symbol of ['eig_hc4_eval', 'eig_hc4_revise', 'eig_hc4_narrow_coord', 'eig_iv_cmp', 'eig_tri_and']) {
    assert.equal(plain.includes(symbol), false, `an unconstrained certificate carries '${symbol}'`);
    assert.equal(bound.includes(symbol), true, `a constrained certificate is missing '${symbol}'`);
  }
  // The interval arithmetic, the heap and the splitting rule are *not* gated:
  // they are what an unconstrained certificate is made of.
  for (const symbol of ['eig_iv_add', 'eig_heap_push', 'eig_split_at', 'eig_consider_']) {
    assert.equal(plain.includes(symbol), true, `an unconstrained certificate lost '${symbol}'`);
  }
  // And the gate changes no answer: the two searches still prove what the
  // interpreter proves (the table above is the general form of this claim).
  const size = (src) => src.length;
  assert.ok(size(plain) < size(bound), 'the constraint pass must be the difference between the two sources');
});

// The example that motivated the slice: `examples/certified_beam.es` is the one
// program in the corpus whose optimum is on a constraint boundary, and the
// header of that file claims the certificate is the same in every engine that
// carries it. Three engines now do, so the claim is checked against all three —
// the interpreter and the two compiled backends — on the full record, not on the
// certificate alone.
test('certify: examples/certified_beam.es is a three-engine certificate', async (t) => {
  const rustc = detectRustc();
  if (!cc) return t.skip(SKIP);
  if (!rustc) return t.skip('no Rust toolchain found');
  const file = new URL('../examples/certified_beam.es', import.meta.url);
  const src = readFileSync(file, 'utf8');
  const report = await evaluateProgram(parse(src), { source: String(file), resolution: RESOLUTION });
  assert.deepEqual(report.errors, []);
  const interp = JSON.parse(JSON.stringify(report.eigenstates[0]));
  const c = cRecord(build(src));
  const rust = compileNativeRust(compileRust(parse(src), { source: String(file), resolution: RESOLUTION }),
    { out: join(work, 'beam-rust') }).binary;
  const n = nativeRecord(rust);
  assert.equal(JSON.stringify(shared(c)), JSON.stringify(shared(interp)), 'C differs from the interpreter');
  assert.equal(JSON.stringify(shared(n)), JSON.stringify(shared(interp)), 'native differs from the interpreter');
  // The numbers the file's header quotes, so the prose cannot drift from it.
  assert.equal(interp.certified.boxes, 55);
  assert.equal(interp.certified.evaluated, 173);
  assert.equal(interp.certified.gap, 9.114583333334064e-6);
  assert.equal(interp.certified.revised, 13);
});

test('certify in C: the transcendentals are lowered, in all four names', () => {
  // §1.42: the enclosure is emitted, so the refusal is gone — and the reason it
  // existed is answered rather than waived: the emitted rule is the reference's
  // rule over the same fdlibm endpoints (proved interval by interval below).
  for (const [call, inner] of [['exp', 'cfg.x'], ['log', 'cfg.x + 1.0'], ['sin', 'cfg.x'], ['cos', 'cfg.x']]) {
    const src = `
      space s { x: real in [0.0, 1.0] }
      eigenstate { space s minimize ${call}(${inner}) as err strategy certify 0.0001 mode one }`;
    assert.deepEqual(backendRefusals(parse(src), 'c'), [], `${call}: still refused`);
    const emitted = compileC(parse(src), { resolution: RESOLUTION });
    assert.match(emitted, new RegExp(`eig_iv_${call}\\(`), `${call}: no enclosure call emitted`);
  }
});

test('certify in C: the emitted enclosure equals the reference enclosure, interval by interval', { skip: SKIP }, () => {
  // The claim §1.42 has to make is not "C has an exp" — it is that the interval
  // C computes is the interval `src/interval.mjs` computes, or the two engines
  // would prove different bounds under the same name. So this builds a probe out
  // of the *same* preludes the emitter uses (fdlibm scalars, then the certified
  // prelude) and compares every endpoint bit for bit, including the cases that
  // the rules exist for: a box wider than a period, a box straddling a critical
  // point, a log whose lower end is not positive, and coordinates so large the
  // phase question cannot be answered.
  const cases = [
    [0.5, 2.5], [0.0, 0.0], [-1.0, 1.0], [-4.0, 4.0], [-10.0, 10.0],
    [1.5707963267948966, 1.5707963267948966], [1.5, 1.6], [-1.6, -1.5],
    [3.141592653589793, 3.141592653589793], [0.0, 7.0], [-0.1, 0.1],
    [0.1, 4.0], [-2.0, 0.5], [700.0, 710.0], [-710.0, -700.0],
    [1e16, 1e16], [0.0, 1e300],
  ];
  const probe = [
    '#include <stdio.h>', '#include <stdlib.h>', '#include <string.h>',
    '#include <math.h>', '#include <stdint.h>', '#include <stdbool.h>',
    '#define EIG_PI 3.14159265358979323846',
    FDLIBM_C,
    ...certifyPrelude(true),
    // Bits, not text: `%a` is a hex float the test's own parser cannot read, and
    // `%.17g` would make the comparison a question about printf. Two ints are
    // exact, and `-0.0` keeps its sign.
    'static void emit(const char *name, EigIv r) {',
    '    uint64_t lo, hi; double a = r.lo, b = r.hi;',
    '    memcpy(&lo, &a, sizeof(double)); memcpy(&hi, &b, sizeof(double));',
    '    printf("%s %llu %llu\\n", name, (unsigned long long)lo, (unsigned long long)hi);',
    '}',
    'int main(void) {',
    ...cases.flatMap(([lo, hi], i) => [
      `    { EigIv a = eig_iv(${lo}, ${hi}); emit("exp${i}", eig_iv_exp(a)); }`,
      `    { EigIv a = eig_iv(${lo}, ${hi}); emit("log${i}", eig_iv_log(a)); }`,
      `    { EigIv a = eig_iv(${lo}, ${hi}); emit("sin${i}", eig_iv_sin(a)); }`,
      `    { EigIv a = eig_iv(${lo}, ${hi}); emit("cos${i}", eig_iv_cos(a)); }`,
    ]),
    '    return 0;',
    '}',
  ].join('\n');
  const path = join(work, 'probe');
  writeFileSync(`${path}.c`, probe);
  const binary = buildC(probe, { out: path }).binary;
  const fromBits = (bits) => {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, BigInt(bits));
    return view.getFloat64(0);
  };
  const got = new Map(execFileSync(binary, { encoding: 'utf8' }).trim().split('\n').map((line) => {
    const [name, lo, hi] = line.split(' ');
    return [name, [fromBits(lo), fromBits(hi)]];
  }));
  const refs = { exp: expI, log: logI, sin: sinI, cos: cosI };
  let checked = 0;
  for (const [fn, ref] of Object.entries(refs)) {
    for (let i = 0; i < cases.length; i++) {
      const [lo, hi] = cases[i];
      const want = ref({ lo, hi });
      const have = got.get(`${fn}${i}`);
      assert.equal(have[0], want.lo, `${fn}(${lo}, ${hi}): low end`);
      assert.equal(have[1], want.hi, `${fn}(${lo}, ${hi}): high end`);
      if (have[0] === have[1]) assert.ok(Object.is(have[0], want.lo), `${fn}(${lo},${hi}) signed zero`);
      checked += 1;
    }
  }
  assert.equal(checked, cases.length * 4, 'every interval and every rule was compared');
});



test('certify: no dead keys — the strategy is not in C’s refused table', () => {
  assert.equal(Object.hasOwn(BACKEND_SUPPORT.c.refusedStrategies, 'certify'), false);
  assert.equal(BACKEND_SUPPORT.c.certifyOverIntervals, 'full');
  assert.equal(BACKEND_SUPPORT.native.certifyOverIntervals, 'full');
  // Whatever is emitted is refused per reason first: a construct with no
  // enclosure cannot become legal by changing backend.
  const enumDim = `
    space s { kind: enum { a, b }  x: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`;
  assert.match(backendRefusals(parse(enumDim), 'c')[0], /search strategy 'certify': dimension 'kind'/);
});
