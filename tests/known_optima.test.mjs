// A certificate is checked against the answer, not only against the other engines.
//
// Every other certified-search test in this repository compares three engines to
// each other, and that is exactly the shape of test that cannot catch a *shared*
// error: if the interpreter and both backends prune the same box, they agree, and
// agreement is all the parity suites ask for. §1.55 was such an error — the
// pruning rule compared the *worst* score in a box to the incumbent instead of the
// best, so a box whose every point was better than the incumbent was thrown away,
// and the search then certified a gap computed from the boxes that survived.
//
// The only way to notice is to ask what the right answer is. Every program here
// has a closed-form optimum, and the assertion is that the returned value is
// within the tolerance of it — not that the engines agree about it.
//
// The second assertion is a brute-force one: a dense feasible grid must not
// contain any point better than the certified value by more than the tolerance.
// That is the claim the certificate makes, checked by sampling the space
// independently of the search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileNative, compileC as buildC } from '../src/codegen/native.mjs';

const DIR = mkdtempSync(join(tmpdir(), 'es-known-optima-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const SQRT = Math.sqrt(0.225);
const CASES = {
  // A hyperbola constraint and a linear objective: the optimum is irrational and
  // sits on the constraint, which no sample lands on.
  'a linear cost on a hyperbola': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint purity { cfg.a * cfg.b >= 0.15 }
      eigenstate { space mix subject to [purity] minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 2 * SQRT + 0.45 / SQRT,
    feasible: (a, b) => a * b >= 0.15,
    objective: (a, b) => 2 * a + 3 * b,
  },
  // The same hyperbola with a radial objective: the optimum is at a = b.
  'a radial cost on a hyperbola': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint purity { cfg.a * cfg.b >= 0.15 }
      eigenstate { space mix subject to [purity] minimize cfg.a * cfg.a + cfg.b * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 0.3,
    feasible: (a, b) => a * b >= 0.15,
    objective: (a, b) => a * a + b * b,
  },
  // A half-plane whose optimum is on the boundary at a non-sample point.
  'a linear cost on a half-plane': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint load { cfg.a + cfg.b >= 0.7 }
      eigenstate { space mix subject to [load] minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 1.4,
    feasible: (a, b) => a + b >= 0.7,
    objective: (a, b) => 2 * a + 3 * b,
  },
  // No constraints at all: the pruning rule is the whole search.
  'a linear cost with no constraints': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      eigenstate { space mix minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 0,
    feasible: () => true,
    objective: (a, b) => 2 * a + 3 * b,
  },
  // ---- maximization: the other half of `sign` (ESIR §1.57) -------------------
  //
  // Every case above minimizes, and §1.55's bug was one-sided: `sign` flips which
  // end of a box is its best score, so the maximization path exercises the
  // opposite arithmetic in all three engines. It was untested against an answer
  // until these rows existed — the parity suites only ever agree with each other.
  'a radial reward on a disk': {
    src: `
      space m { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint disk { cfg.a * cfg.a + cfg.b * cfg.b <= 0.4 }
      eigenstate { space m subject to [disk] maximize cfg.a + cfg.b as score strategy certify 0.0001 mode one }`,
    optimum: Math.sqrt(0.8),
    direction: 'maximize',
    feasible: (a, b) => a * a + b * b <= 0.4,
    objective: (a, b) => a + b,
  },
  'a product on a half-plane': {
    src: `
      space m { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint load { cfg.a + cfg.b <= 1.0 }
      eigenstate { space m subject to [load] maximize cfg.a * cfg.b as score strategy certify 0.0001 mode one }`,
    optimum: 0.25,
    direction: 'maximize',
    feasible: (a, b) => a + b <= 1,
    objective: (a, b) => a * b,
  },
  // `sqrt` in the objective: the enclosure is an interval image, and the maximum
  // is at a = 1/3 (b = 2/3), where `sqrt(a)·(1−a)` has its stationary point —
  // a point no bisection lands on. The value there is 2/(3√3).
  'a square root reward': {
    src: `
      space m { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint load { cfg.a + cfg.b <= 1.0 }
      eigenstate { space m subject to [load] maximize sqrt(cfg.a) * cfg.b as score strategy certify 0.0001 mode one }`,
    optimum: 2 / (3 * Math.sqrt(3)),
    direction: 'maximize',
    feasible: (a, b) => a + b <= 1,
    objective: (a, b) => Math.sqrt(a) * b,
  },
};

function binaryFor(src, lang) {
  const ast = parse(src);
  checkProgram(ast);
  const text = lang === 'rust' ? compileRust(ast, { resolution: 16 }) : compileC(ast, { resolution: 16 });
  return lang === 'rust'
    ? compileNative(text, { out: join(DIR, 'r') }).binary
    : buildC(text, { out: join(DIR, 'c') }).binary;
}

for (const [name, c] of Object.entries(CASES)) {
  test(`known optima: ${name}`, async () => {
    const ast = parse(c.src);
    assert.deepEqual(checkProgram(ast).errors, []);
    const report = await evaluateProgram(ast, { resolution: 16 });
    assert.deepEqual(report.errors, []);
    const es = report.eigenstates[0];
    const certificate = es.certified;
    const tolerance = certificate.tolerance;
    const value = es.eigenstates[0].objective;
    // 1. The answer is the closed-form optimum, inside the tolerance the program
    //    asked for, and the status says so.
    assert.equal(certificate.status, 'certified_optimal', `${name}: status`);
    assert.equal(certificate.direction, c.direction ?? 'minimize', `${name}: direction`);
    assert.ok(Math.abs(value - c.optimum) <= tolerance,
      `${name}: returned ${value}, closed form ${c.optimum}, tolerance ${tolerance}`);
    // 2. The brute-force check of the claim itself: no feasible point on a dense
    //    grid beats the certified value by more than the tolerance.
    // The direction decides what the grid is looking for: a minimization's claim is
    // about points *below* the answer, a maximization's about points above it.
    const maximize = (c.direction ?? 'minimize') === 'maximize';
    let best = maximize ? -Infinity : Infinity;
    const N = 200;
    for (let i = 0; i <= N; i += 1) {
      for (let j = 0; j <= N; j += 1) {
        const a = i / N;
        const b = j / N;
        if (!c.feasible(a, b)) continue;
        best = maximize ? Math.max(best, c.objective(a, b)) : Math.min(best, c.objective(a, b));
      }
    }
    const overshoot = maximize ? best - value : value - best;
    assert.ok(overshoot <= tolerance + 1e-12,
      `${name}: the certificate claims ${value} but a grid point reaches ${best}`);
  });
}

test('known optima: the same closed forms hold in both compiled backends', () => {
  // The bug §1.55 fixed lived in all three engines — it was a faithful port of a
  // wrong rule — so the closed-form check is asked of the binaries too. They are
  // the artifacts a user runs.
  for (const [name, c] of Object.entries(CASES)) {
    for (const lang of ['rust', 'c']) {
      const out = execFileSync(binaryFor(c.src, lang), { encoding: 'utf8' });
      const record = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).pop());
      const value = record.eigenstates[0].objective;
      assert.equal(record.certified.status, 'certified_optimal', `${name} (${lang}): status`);
      assert.equal(record.certified.direction, c.direction ?? 'minimize', `${name} (${lang}): direction`);
      assert.ok(Math.abs(value - c.optimum) <= record.certified.tolerance,
        `${name} (${lang}): returned ${value}, closed form ${c.optimum}, tolerance ${record.certified.tolerance}`);
    }
  }
});

// ---- §1.56: the same truth check, drawn from a distribution -------------------
//
// Four hand-written closed forms found §1.55, but four is not a sample: the rule
// was wrong for a *class* of programs, not for two of them. These cases are
// random two-dimensional linear programs — a box cut by one or two half-planes,
// a random linear objective, both directions — whose optimum is computed by
// enumerating the polygon's vertices. A linear objective over a compact convex
// set attains its optimum at a vertex, so the enumeration is exact, and it is
// computed from the program's coefficients rather than from the search.
//
// On the tree before §1.55, **8 of 60** of these were certified wrong while
// claiming `certified_optimal` — including one that returned 0.1638 for a true
// optimum of 0.0242 with a gap of 2.8e-17. Four textbook cases were enough to
// find the bug and are not enough to trust the fix.

function lcgRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const snap = (x) => Math.round(x * 20) / 20; // coefficients on a 0.05 grid
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

function insidePolygon(x, lo, hi, halfPlanes, eps = 1e-9) {
  for (let d = 0; d < 2; d += 1) if (x[d] < lo[d] - eps || x[d] > hi[d] + eps) return false;
  for (const hp of halfPlanes) {
    const v = hp.a[0] * x[0] + hp.a[1] * x[1];
    if (hp.le ? v > hp.b + eps : v < hp.b - eps) return false;
  }
  return true;
}

function polygonVertices(lo, hi, halfPlanes) {
  // Every boundary line as `a·x = b`: the four box sides, then the cuts.
  const lines = [];
  for (let d = 0; d < 2; d += 1) {
    for (const v of [lo[d], hi[d]]) {
      lines.push({ a: d === 0 ? [1, 0] : [0, 1], b: v });
    }
  }
  for (const hp of halfPlanes) lines.push({ a: hp.a, b: hp.b });
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const det = lines[i].a[0] * lines[j].a[1] - lines[i].a[1] * lines[j].a[0];
      if (Math.abs(det) < 1e-12) continue;
      const x = [
        (lines[i].b * lines[j].a[1] - lines[j].b * lines[i].a[1]) / det,
        (lines[i].a[0] * lines[j].b - lines[j].a[0] * lines[i].b) / det,
      ];
      if (insidePolygon(x, lo, hi, halfPlanes)) out.push(x);
    }
  }
  return out;
}

function drawLinearPrograms(count, seed, tolerance) {
  const rand = lcgRandom(seed);
  const cases = [];
  while (cases.length < count) {
    const lo = [snap(rand() * 0.4 - 0.2), snap(rand() * 0.4 - 0.2)];
    const hi = [lo[0] + snap(0.4 + rand()), lo[1] + snap(0.4 + rand())];
    const halfPlanes = [];
    for (let i = 0; i < 1 + Math.floor(rand() * 2); i += 1) {
      const a = [snap(rand() * 4 - 2), snap(rand() * 4 - 2)];
      if (a[0] === 0 && a[1] === 0) continue;
      const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
      const base = a[0] * mid[0] + a[1] * mid[1];
      const le = rand() < 0.5;
      halfPlanes.push({ a, b: snap(base + (le ? 1 : -1) * rand() * 0.3), le });
    }
    const cost = [snap(rand() * 4 - 2), snap(rand() * 4 - 2)];
    if (cost[0] === 0 && cost[1] === 0) continue;
    const maximize = rand() < 0.5;
    const vertices = polygonVertices(lo, hi, halfPlanes);
    if (vertices.length === 0) continue;
    const sign = maximize ? -1 : 1;
    const optimum = sign * vertices
      .map((x) => sign * (cost[0] * x[0] + cost[1] * x[1]))
      .reduce((m, v) => Math.min(m, v), Infinity);
    const terms = [];
    if (cost[0] !== 0) terms.push(`${fmt(cost[0])} * cfg.a`);
    if (cost[1] !== 0) terms.push(`${fmt(cost[1])} * cfg.b`);
    const declarations = halfPlanes.map((hp, i) => {
      const parts = [];
      if (hp.a[0] !== 0) parts.push(`${fmt(hp.a[0])} * cfg.a`);
      if (hp.a[1] !== 0) parts.push(`${fmt(hp.a[1])} * cfg.b`);
      return `constraint c${i} { ${parts.join(' + ')} ${hp.le ? '<=' : '>='} ${fmt(hp.b)} }`;
    });
    const names = halfPlanes.map((_, i) => `c${i}`).join(', ');
    const src = `
      space s { a: real in [${fmt(lo[0])}, ${fmt(hi[0])}]  b: real in [${fmt(lo[1])}, ${fmt(hi[1])}] }
      ${declarations.join('\n      ')}
      eigenstate {
        space s ${names ? `subject to [${names}] ` : ''}
        ${maximize ? 'maximize' : 'minimize'} ${terms.join(' + ')} as score
        strategy certify ${tolerance} mode one
      }`;
    cases.push({ src, optimum, maximize, tolerance });
  }
  return cases;
}

test('known optima: random linear programs agree with vertex enumeration', async () => {
  const tolerance = 0.001;
  const cases = drawLinearPrograms(40, 20251230, tolerance);
  // The sample must exercise both directions: the §1.55 bug was one-sided, and a
  // fuzz that only minimizes would have missed the sign handling in `sign *`.
  assert.ok(cases.some((c) => c.maximize), 'the sample must contain a maximization');
  assert.ok(cases.some((c) => !c.maximize), 'the sample must contain a minimization');
  let checked = 0;
  for (const [i, c] of cases.entries()) {
    const ast = parse(c.src);
    const errors = checkProgram(ast).errors;
    assert.deepEqual(errors, [], `case ${i}: ${c.src}`);
    const report = await evaluateProgram(ast, { resolution: 16 });
    assert.deepEqual(report.errors, [], `case ${i}`);
    const es = report.eigenstates[0];
    const value = es.eigenstates[0].objective;
    assert.equal(es.certified.status, 'certified_optimal', `case ${i} (${c.maximize ? 'max' : 'min'}): ${c.src}`);
    assert.ok(Math.abs(value - c.optimum) <= tolerance,
      `case ${i} (${c.maximize ? 'maximize' : 'minimize'}): returned ${value}, vertices say ${c.optimum}, `
      + `gap ${es.certified.gap}, boxes ${es.certified.boxes}\n${c.src}`);
    checked += 1;
  }
  assert.equal(checked, 40);
});

// ---- §1.63 and §1.64: the two shapes that have no vertex to enumerate --------
//
// A linear program over a polytope can be checked against a vertex. A budget-
// limited search and a non-convex (disjunctive) space cannot: the first has no
// bound to reach and the second has no convexity to exploit. Both still make a
// claim, and both claims can be checked against a dense grid — which is the only
// independent witness they have.

test('known optima: a budget-limited certificate still bounds the space (§1.63)', async () => {
  // Three boxes, a tolerance of 1e-9, and a quadratic whose optimum is 0 at
  // (0.3, 0.7): the search cannot reach it, so it must say `certified_gap` and
  // the gap it reports must still be a bound — the promise the status exists for.
  const src = `
    space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
    eigenstate {
      space s
      minimize (cfg.a - 0.3) * (cfg.a - 0.3) + (cfg.b - 0.7) * (cfg.b - 0.7) as err
      strategy certify 0.000000001 3
      mode one
    }`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 16 });
  assert.deepEqual(report.errors, []);
  const es = report.eigenstates[0];
  const c = es.certified;
  assert.equal(c.status, 'certified_gap', 'a search that ran out of boxes must not claim optimality');
  assert.equal(c.budget, 3);
  assert.ok(c.gap > 0, 'an exhausted budget cannot have a zero gap');
  const value = es.eigenstates[0].objective;
  const bound = value - c.gap;
  // The claim, checked against the grid rather than against another engine: no
  // feasible point is below the bound, and the true optimum (0) is inside it.
  let best = Infinity;
  const N = 200;
  for (let i = 0; i <= N; i += 1) {
    for (let j = 0; j <= N; j += 1) {
      const a = i / N;
      const b = j / N;
      best = Math.min(best, (a - 0.3) * (a - 0.3) + (b - 0.7) * (b - 0.7));
    }
  }
  assert.ok(best >= bound - 1e-12,
    `the grid found ${best}, below the proven bound ${bound}`);
  assert.ok(best <= value, 'the returned point must not be better than the space’s best grid point');
});

test('known optima: a disjunctive space is certified against a dense grid (§1.64)', async () => {
  // `!(a <= 0.4 && b <= 0.4)` is non-convex: the HC4 subset has no rule for `||`
  // and the search narrows by bisection only, so there is no vertex enumeration
  // to check it against. The claim is the same claim, and the grid is the same
  // independent witness — the difference is that the search must find both lobes
  // of the space, not the one the first split happened to keep.
  const src = `
    space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
    constraint outside { !(cfg.a <= 0.4 && cfg.b <= 0.4) }
    eigenstate {
      space s subject to [outside]
      minimize (cfg.a - 0.15) * (cfg.a - 0.15) + (cfg.b - 0.15) * (cfg.b - 0.15) as err
      strategy certify 0.001 mode one
    }`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 16 });
  assert.deepEqual(report.errors, []);
  const es = report.eigenstates[0];
  const c = es.certified;
  assert.deepEqual(c.narrowing, [{ constraint: 'outside', method: 'bisection_only' }]);
  assert.equal(c.status, 'certified_optimal');
  const value = es.eigenstates[0].objective;
  let best = Infinity;
  const N = 300;
  for (let i = 0; i <= N; i += 1) {
    for (let j = 0; j <= N; j += 1) {
      const a = i / N;
      const b = j / N;
      if (a <= 0.4 && b <= 0.4) continue; // the refuted corner
      best = Math.min(best, (a - 0.15) * (a - 0.15) + (b - 0.15) * (b - 0.15));
    }
  }
  assert.ok(value - best <= c.tolerance,
    `the certificate says ${value} but the grid reaches ${best}`);
  assert.ok(value - best <= c.gap + 1e-12,
    `the gap ${c.gap} does not cover the ${value - best} the grid found`);
});

// ---- §1.68: three dimensions, where the vertex is a plane intersection -------
//
// Every closed form above lives in two dimensions. A third dimension changes the
// arithmetic the search does per box (three enclosure axes instead of two, three
// candidate halves), and it is where an index- or order-dependent bug hides: the
// split loop, the sample pattern and the narrowing pass all iterate dimensions.
// The oracle is the same idea, one order up — a linear objective over a polytope
// attains its optimum at a vertex, and a vertex in three dimensions is the
// intersection of three boundary planes.

function solve3(rows) {
  // Gaussian elimination on a 3×4 augmented matrix; `null` when singular.
  const a = rows.map((r) => r.slice());
  for (let i = 0; i < 3; i += 1) {
    let pivot = i;
    for (let j = i + 1; j < 3; j += 1) if (Math.abs(a[j][i]) > Math.abs(a[pivot][i])) pivot = j;
    if (Math.abs(a[pivot][i]) < 1e-12) return null;
    [a[i], a[pivot]] = [a[pivot], a[i]];
    for (let j = 0; j < 3; j += 1) {
      if (j === i) continue;
      const f = a[j][i] / a[i][i];
      for (let k = i; k < 4; k += 1) a[j][k] -= f * a[i][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

function polyhedronVertices(lo, hi, halfPlanes) {
  const planes = [];
  for (let d = 0; d < 3; d += 1) {
    for (const v of [lo[d], hi[d]]) {
      const a = [0, 0, 0];
      a[d] = 1;
      planes.push({ a, b: v });
    }
  }
  for (const hp of halfPlanes) planes.push({ a: hp.a, b: hp.b });
  const inside = (x) => {
    for (let d = 0; d < 3; d += 1) if (x[d] < lo[d] - 1e-9 || x[d] > hi[d] + 1e-9) return false;
    for (const hp of halfPlanes) {
      const v = hp.a[0] * x[0] + hp.a[1] * x[1] + hp.a[2] * x[2];
      if (hp.le ? v > hp.b + 1e-9 : v < hp.b - 1e-9) return false;
    }
    return true;
  };
  const out = [];
  for (let i = 0; i < planes.length; i += 1) {
    for (let j = i + 1; j < planes.length; j += 1) {
      for (let k = j + 1; k < planes.length; k += 1) {
        const x = solve3([
          [...planes[i].a, planes[i].b],
          [...planes[j].a, planes[j].b],
          [...planes[k].a, planes[k].b],
        ]);
        if (x && inside(x)) out.push(x);
      }
    }
  }
  return out;
}

const THREE_D = {
  'a linear cost over a wedge': {
    src: `
      space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0]  c: real in [0.0, 1.0] }
      constraint wedge { cfg.a + cfg.b + cfg.c >= 1.0 }
      eigenstate { space s subject to [wedge] minimize 1.0 * cfg.a + 2.0 * cfg.b + 5.0 * cfg.c as score strategy certify 0.0001 mode one }`,
    lo: [0, 0, 0], hi: [1, 1, 1], halfPlanes: [{ a: [1, 1, 1], b: 1, le: false }], cost: [1, 2, 5], maximize: false,
  },
  'a maximum on a simplex face': {
    src: `
      space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0]  c: real in [0.0, 1.0] }
      constraint cap { cfg.a + cfg.b + cfg.c <= 1.0 }
      eigenstate { space s subject to [cap] maximize cfg.c as score strategy certify 0.0001 mode one }`,
    lo: [0, 0, 0], hi: [1, 1, 1], halfPlanes: [{ a: [1, 1, 1], b: 1, le: true }], cost: [0, 0, 1], maximize: true,
  },
};

test('known optima: three dimensions agree with a plane-intersection oracle (§1.68)', async () => {
  for (const [name, c] of Object.entries(THREE_D)) {
    const sign = c.maximize ? -1 : 1;
    const vertices = polyhedronVertices(c.lo, c.hi, c.halfPlanes);
    assert.ok(vertices.length > 0, `${name}: the oracle found no vertex`);
    const oracle = sign * Math.min(...vertices.map((x) => sign * (c.cost[0] * x[0] + c.cost[1] * x[1] + c.cost[2] * x[2])));
    const ast = parse(c.src);
    assert.deepEqual(checkProgram(ast).errors, [], name);
    const report = await evaluateProgram(ast, { resolution: 16 });
    assert.deepEqual(report.errors, [], name);
    const es = report.eigenstates[0];
    assert.equal(es.certified.status, 'certified_optimal', name);
    assert.equal(es.certified.direction, c.maximize ? 'maximize' : 'minimize', name);
    const value = es.eigenstates[0].objective;
    assert.ok(Math.abs(value - oracle) <= 0.0001,
      `${name}: returned ${value}, the planes say ${oracle}`);
    assert.ok(Math.abs(value - oracle) <= es.certified.gap + 1e-12,
      `${name}: gap ${es.certified.gap} does not cover the ${Math.abs(value - oracle)} error`);
  }
});
