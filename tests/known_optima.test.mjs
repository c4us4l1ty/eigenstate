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
    assert.ok(Math.abs(value - c.optimum) <= tolerance,
      `${name}: returned ${value}, closed form ${c.optimum}, tolerance ${tolerance}`);
    // 2. The brute-force check of the claim itself: no feasible point on a dense
    //    grid beats the certified value by more than the tolerance.
    let best = Infinity;
    const N = 200;
    for (let i = 0; i <= N; i += 1) {
      for (let j = 0; j <= N; j += 1) {
        const a = i / N;
        const b = j / N;
        if (!c.feasible(a, b)) continue;
        best = Math.min(best, c.objective(a, b));
      }
    }
    assert.ok(value - best <= tolerance + 1e-12,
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
