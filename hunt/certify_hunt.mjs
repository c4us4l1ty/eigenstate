// Bug hunt: random linear and quadratic programs against an independent oracle.
//
// Not a test — a hunt. It draws programs from several families, runs the real
// search, and reports every case where the certificate disagrees with an oracle
// that knows nothing about the search (vertex enumeration for LPs, a dense grid
// for everything else), plus every internal inconsistency in the record.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 20251231);
const COUNT = Number(process.env.COUNT ?? 200);
const TOL = Number(process.env.TOL ?? 1e-3);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const snap = (x) => Math.round(x * 20) / 20;
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

function solveN(matrix) {
  // Gaussian elimination on an m x (m+1) augmented matrix; null when singular.
  const m = matrix.length;
  const a = matrix.map((r) => r.slice());
  for (let i = 0; i < m; i += 1) {
    let p = i;
    for (let j = i + 1; j < m; j += 1) if (Math.abs(a[j][i]) > Math.abs(a[p][i])) p = j;
    if (Math.abs(a[p][i]) < 1e-12) return null;
    [a[i], a[p]] = [a[p], a[i]];
    for (let j = 0; j < m; j += 1) {
      if (j === i) continue;
      const f = a[j][i] / a[i][i];
      for (let k = i; k <= m; k += 1) a[j][k] -= f * a[i][k];
    }
  }
  return a.map((row, i) => row[m] / row[i]);
}

function vertices(lo, hi, halfPlanes) {
  const n = lo.length;
  const planes = [];
  for (let d = 0; d < n; d += 1) {
    for (const v of [lo[d], hi[d]]) {
      const a = Array(n).fill(0);
      a[d] = 1;
      planes.push({ a, b: v });
    }
  }
  for (const hp of halfPlanes) planes.push(hp);
  const inside = (x) => {
    for (let d = 0; d < n; d += 1) if (x[d] < lo[d] - 1e-9 || x[d] > hi[d] + 1e-9) return false;
    for (const hp of halfPlanes) {
      let v = 0;
      for (let d = 0; d < n; d += 1) v += hp.a[d] * x[d];
      if (hp.le ? v > hp.b + 1e-9 : v < hp.b - 1e-9) return false;
    }
    return true;
  };
  const out = [];
  const pick = (start, chosen) => {
    if (chosen.length === n) {
      const x = solveN(chosen.map((p) => [...p.a, p.b]));
      if (x && inside(x)) out.push(x);
      return;
    }
    for (let i = start; i < planes.length; i += 1) {
      if (planes.length - i < n - chosen.length) break;
      pick(i + 1, [...chosen, planes[i]]);
    }
  };
  pick(0, []);
  return out;
}

const feasible = (x, lo, hi, halfPlanes) => {
  for (let d = 0; d < x.length; d += 1) if (x[d] < lo[d] - 1e-9 || x[d] > hi[d] + 1e-9) return false;
  for (const hp of halfPlanes) {
    let v = 0;
    for (let d = 0; d < x.length; d += 1) v += hp.a[d] * x[d];
    if (hp.le ? v > hp.b + 1e-9 : v < hp.b - 1e-9) return false;
  }
  return true;
};

function drawProgram() {
  const n = 2 + Math.floor(rand() * 2); // 2 or 3 dimensions
  const names = ['a', 'b', 'c'].slice(0, n);
  const lo = names.map(() => snap(rand() * 0.6 - 0.3));
  const hi = lo.map((v) => v + snap(0.4 + rand()));
  const halfPlanes = [];
  const cuts = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < cuts; i += 1) {
    const a = names.map(() => snap(rand() * 4 - 2));
    if (a.every((v) => v === 0)) continue;
    const mid = lo.map((v, d) => (v + hi[d]) / 2);
    const base = a.reduce((s, v, d) => s + v * mid[d], 0);
    const le = rand() < 0.5;
    halfPlanes.push({ a, b: snap(base + (le ? 1 : -1) * rand() * 0.4), le });
  }
  const cost = names.map(() => snap(rand() * 4 - 2));
  if (cost.every((v) => v === 0)) return null;
  const maximize = rand() < 0.5;
  const budget = rand() < 0.25 ? 1 + Math.floor(rand() * 50) : undefined;
  const decls = names.map((name, d) => `${name}: real in [${fmt(lo[d])}, ${fmt(hi[d])}]`).join('  ');
  const constraints = halfPlanes.map((hp, i) => {
    const parts = hp.a.map((v, d) => (v === 0 ? null : `${fmt(v)} * cfg.${names[d]}`)).filter(Boolean);
    return `constraint c${i} { ${parts.join(' + ') || '0.0 * cfg.a'} ${hp.le ? '<=' : '>='} ${fmt(hp.b)} }`;
  });
  const objective = cost.map((v, d) => (v === 0 ? null : `${fmt(v)} * cfg.${names[d]}`)).filter(Boolean).join(' + ');
  const names2 = halfPlanes.map((_, i) => `c${i}`).join(', ');
  const src = `
    space s { ${decls} }
    ${constraints.join('\n    ')}
    eigenstate {
      space s ${names2 ? `subject to [${names2}] ` : ''}
      ${maximize ? 'maximize' : 'minimize'} ${objective} as score
      strategy certify ${TOL}${budget ? ` ${budget}` : ''} mode one
    }`;
  const vs = vertices(lo, hi, halfPlanes);
  const sign = maximize ? -1 : 1;
  const oracle = vs.length === 0 ? null : sign * Math.min(...vs.map((x) => sign * cost.reduce((s, v, d) => s + v * x[d], 0)));
  return { src, oracle, maximize, n, halfPlanes, lo, hi, cost, budget };
}

function gridBest(c, N = 40) {
  // Only for 2-D: a dense grid over the box, filtered by the constraints.
  if (c.n !== 2) return null;
  let best = c.maximize ? -Infinity : Infinity;
  for (let i = 0; i <= N; i += 1) {
    for (let j = 0; j <= N; j += 1) {
      const x = [c.lo[0] + ((c.hi[0] - c.lo[0]) * i) / N, c.lo[1] + ((c.hi[1] - c.lo[1]) * j) / N];
      if (!feasible(x, c.lo, c.hi, c.halfPlanes)) continue;
      const v = c.cost[0] * x[0] + c.cost[1] * x[1];
      best = c.maximize ? Math.max(best, v) : Math.min(best, v);
    }
  }
  return best;
}

let checked = 0;
let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

let attempts = 0;
while (checked < COUNT && attempts < COUNT * 20) {
  attempts += 1;
  const c = drawProgram();
  if (!c) continue;
  if (c.oracle === null) continue;
  let ast;
  try {
    ast = parse(c.src);
  } catch (e) {
    report('PARSE', e.message, c.src);
    continue;
  }
  const errs = checkProgram(ast).errors;
  if (errs.length) {
    report('CHECK', errs.join('; '), c.src);
    continue;
  }
  let res;
  try {
    res = await evaluateProgram(ast, { resolution: 16 });
  } catch (e) {
    report('THROW', e.message, c.src);
    continue;
  }
  if (res.errors.length) {
    report('RUN-ERROR', res.errors.join('; '), c.src);
    continue;
  }
  const es = res.eigenstates[0];
  if (!es || !es.certified) {
    report('NO-CERTIFICATE', `eigenstates=${res.eigenstates.length}`, c.src);
    continue;
  }
  const cert = es.certified;
  const value = es.eigenstates[0]?.objective;
  checked += 1;
  // --- internal invariants ------------------------------------------------
  if (!(cert.gap >= 0) || !Number.isFinite(cert.gap)) {
    report('GAP-NOT-FINITE', `gap=${cert.gap} status=${cert.status}`, c.src);
  }
  if (cert.status === 'certified_optimal' && cert.gap > cert.tolerance) {
    report('STATUS-LIES', `certified_optimal with gap ${cert.gap} > tol ${cert.tolerance}`, c.src);
  }
  if (cert.status === 'certified_gap' && cert.gap <= cert.tolerance) {
    report('STATUS-CONSERVATIVE', `certified_gap with gap ${cert.gap} <= tol ${cert.tolerance}`, c.src);
  }
  if (cert.boxes > cert.budget + 1) {
    report('BUDGET-OVERRUN', `boxes ${cert.boxes} > budget ${cert.budget}`, c.src);
  }
  if (cert.remaining < 0) report('REMAINING', `remaining ${cert.remaining}`, c.src);
  if (cert.direction !== (c.maximize ? 'maximize' : 'minimize')) {
    report('DIRECTION', `record says ${cert.direction}`, c.src);
  }
  // --- oracle ------------------------------------------------------------
  if (cert.status === 'certified_optimal') {
    const err = Math.abs(value - c.oracle);
    if (err > cert.tolerance + 1e-9) {
      report('ORACLE-MISMATCH', `${c.maximize ? 'max' : 'min'}: returned ${value}, oracle ${c.oracle}, err ${err}, gap ${cert.gap}, boxes ${cert.boxes}`, c.src);
    }
  }
  // A limited certificate must still bound the oracle.
  const margin = c.maximize ? c.oracle - value : value - c.oracle;
  if (margin > cert.gap + 1e-9) {
    report('GAP-DOES-NOT-COVER', `${c.maximize ? 'max' : 'min'}: value ${value}, oracle ${c.oracle}, margin ${margin}, gap ${cert.gap}`, c.src);
  }
  const g = gridBest(c);
  if (g !== null) {
    const gridMargin = c.maximize ? g - value : value - g;
    if (gridMargin > cert.gap + 1e-9) {
      report('GRID-BEATS-GAP', `${c.maximize ? 'max' : 'min'}: value ${value}, grid ${g}, margin ${gridMargin}, gap ${cert.gap}`, c.src);
    }
  }
}

console.log(`\nchecked ${checked} programs from ${attempts} draws, ${problems} problem(s)`);
