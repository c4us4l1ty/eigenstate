// Bug hunt 2: nonlinear objectives, and discrete dimensions.
//
// The LP hunt checks the linear fragment. This one draws programs whose
// objectives and constraints use the whole enclosure set — abs, sqrt, pow, exp,
// log, sin — and programs with an integer axis, and checks each certificate
// against a dense grid over the space (with the integer axis enumerated, not
// sampled). A grid is a weaker oracle than vertex enumeration: it can miss a
// spike, so a *pass* is weak evidence and a *failure* is strong.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 99);
const COUNT = Number(process.env.COUNT ?? 80);
const TOL = Number(process.env.TOL ?? 1e-3);
const N = Number(process.env.GRID ?? 120);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const snap = (x) => Math.round(x * 20) / 20;
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

// Objective shapes with a JS twin. `t` is the tuple of config values.
const SHAPES = [
  {
    name: 'abs',
    es: (k) => `abs(cfg.a - ${fmt(k)})`,
    js: (k) => (a) => Math.abs(a - k),
  },
  {
    name: 'sqrt',
    es: (k) => `sqrt(cfg.a + ${fmt(Math.abs(k) + 0.5)}) * cfg.b`,
    js: (k) => (a, b) => Math.sqrt(a + Math.abs(k) + 0.5) * b,
  },
  {
    name: 'pow',
    es: (k) => `(cfg.b - ${fmt(k)}) * (cfg.b - ${fmt(k)}) * (cfg.b - ${fmt(k)})`,
    js: (k) => (a, b) => (b - k) ** 3,
  },
  {
    name: 'exp-log',
    es: () => 'exp(cfg.a) * 0.1 + log(cfg.b + 1.5)',
    js: () => (a, b) => Math.exp(a) * 0.1 + Math.log(b + 1.5),
  },
  {
    name: 'sin',
    es: (k) => `sin(cfg.a * 2.0) + ${fmt(k)} * cfg.b`,
    js: (k) => (a, b) => Math.sin(a * 2) + k * b,
  },
  {
    name: 'quadratic',
    es: (k) => `(cfg.a - ${fmt(k)}) * (cfg.a - ${fmt(k)}) + (cfg.b - ${fmt(1 - k)}) * (cfg.b - ${fmt(1 - k)})`,
    js: (k) => (a, b) => (a - k) ** 2 + (b - (1 - k)) ** 2,
  },
];

// Constraint shapes with a JS twin.
const CONSTRAINTS = [
  { name: 'hyperbola', es: (k) => `cfg.a * cfg.b >= ${fmt(Math.abs(k) + 0.05)}`, js: (k) => (a, b) => a * b >= Math.abs(k) + 0.05 },
  { name: 'band', es: (k) => `cfg.a + cfg.b >= ${fmt(0.2 + Math.abs(k))} && cfg.a + cfg.b <= 1.8`, js: (k) => (a, b) => a + b >= 0.2 + Math.abs(k) && a + b <= 1.8 },
  { name: 'none', es: () => null, js: () => () => true },
  { name: 'absband', es: (k) => `abs(cfg.a - cfg.b) <= ${fmt(Math.abs(k) + 0.2)}`, js: (k) => (a, b) => Math.abs(a - b) <= Math.abs(k) + 0.2 },
];

let checked = 0;
let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

for (let caseNo = 0; caseNo < COUNT; caseNo += 1) {
  const k = snap(rand() * 0.6 + 0.1);
  const shape = pick(SHAPES);
  const constraint = pick(CONSTRAINTS);
  const lo = [snap(rand() * 0.5), snap(rand() * 0.5)];
  const hi = [lo[0] + snap(0.6 + rand()), lo[1] + snap(0.6 + rand())];
  const maximize = rand() < 0.3;
  const intAxis = rand() < 0.3;
  const ks = [1, 2, 3];
  const decls = intAxis
    ? `a: real in [${fmt(lo[0])}, ${fmt(hi[0])}]  b: real in [${fmt(lo[1])}, ${fmt(hi[1])}]  k: int in [1, 3]`
    : `a: real in [${fmt(lo[0])}, ${fmt(hi[0])}]  b: real in [${fmt(lo[1])}, ${fmt(hi[1])}]`;
  const constraintLine = constraint.es(k) ? `constraint c { ${constraint.es(k)} }` : '';
  const subject = constraint.es(k) ? 'subject to [c] ' : '';
  // The integer axis enters the objective only through a cast-free multiplier so
  // the JS twin stays exact.
  const objective = intAxis
    ? `(${shape.es(k)}) + 0.25 * (cfg.k - 2.0) * (cfg.k - 2.0)`
    : shape.es(k);
  const src = `
    space s { ${decls} }
    ${constraintLine}
    eigenstate {
      space s ${subject}
      ${maximize ? 'maximize' : 'minimize'} ${objective} as score
      strategy certify ${TOL} mode one
    }`;
  let ast;
  try {
    ast = parse(src);
  } catch (e) {
    report('PARSE', e.message, src);
    continue;
  }
  const errs = checkProgram(ast).errors;
  if (errs.length) {
    report('CHECK', errs.join('; '), src);
    continue;
  }
  let res;
  try {
    res = await evaluateProgram(ast, { resolution: 16 });
  } catch (e) {
    report('THROW', e.message, src);
    continue;
  }
  if (res.errors.length) {
    report('RUN-ERROR', res.errors.join('; '), src);
    continue;
  }
  const es = res.eigenstates[0];
  if (!es || !es.certified) {
    report('NO-CERTIFICATE', `eigenstates=${res.eigenstates.length}`, src);
    continue;
  }
  const cert = es.certified;
  checked += 1;
  if (cert.status === 'proven_infeasible' || cert.status === 'no_feasible_point_found') {
    // A refusal is a claim too: the grid must agree that nothing is feasible.
    let any = false;
    for (let i = 0; i <= N && !any; i += 1) {
      for (let j = 0; j <= N && !any; j += 1) {
        const a = lo[0] + ((hi[0] - lo[0]) * i) / N;
        const b = lo[1] + ((hi[1] - lo[1]) * j) / N;
        if (constraint.js(k)(a, b)) any = true;
      }
    }
    if (any) report('REFUSED-A-FEASIBLE-SPACE', `status ${cert.status}, but the grid found a feasible point`, src);
    continue;
  }
  const value = es.eigenstates[0].objective;
  const objJs = shape.js(k);
  const evalAt = (a, b, kk) => objJs(a, b) + (intAxis ? 0.25 * (kk - 2) ** 2 : 0);
  let best = maximize ? -Infinity : Infinity;
  for (let i = 0; i <= N; i += 1) {
    for (let j = 0; j <= N; j += 1) {
      const a = lo[0] + ((hi[0] - lo[0]) * i) / N;
      const b = lo[1] + ((hi[1] - lo[1]) * j) / N;
      if (!constraint.js(k)(a, b)) continue;
      const ksToTry = intAxis ? ks : [null];
      for (const kk of ksToTry) {
        const v = evalAt(a, b, kk);
        if (!Number.isFinite(v)) continue;
        best = maximize ? Math.max(best, v) : Math.min(best, v);
      }
    }
  }
  if (!Number.isFinite(best)) continue;
  const margin = maximize ? best - value : value - best;
  if (margin > cert.gap + 1e-9) {
    report('GRID-BEATS-GAP', `${maximize ? 'max' : 'min'} ${shape.name}/${constraint.name}: value ${value}, grid ${best}, margin ${margin}, gap ${cert.gap}, status ${cert.status}, boxes ${cert.boxes}`, src);
  }
  if (cert.status === 'certified_optimal' && margin > cert.tolerance + 1e-9) {
    report('OPTIMAL-BUT-WRONG', `${maximize ? 'max' : 'min'} ${shape.name}/${constraint.name}: value ${value}, grid ${best}, margin ${margin} > tol ${cert.tolerance}`, src);
  }
}

console.log(`\nchecked ${checked} programs, ${problems} problem(s)`);
