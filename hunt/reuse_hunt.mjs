// Bug hunt 6: the two acceleration switches must not change an answer.
//
// `constraintReuse` and `nodeMemo` are supposed to be invisible in the result and
// visible only in the counters. This draws programs with several constraints
// (linear, absolute, quadratic, and a disjunction-free mix), runs the same search
// four ways, and compares the verdicts field by field. A difference is a defect
// even when both answers are "reasonable", because the record claims they are the
// same search.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 424242);
const COUNT = Number(process.env.COUNT ?? 60);
const RESOLUTION = Number(process.env.RESOLUTION ?? 12);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length) % xs.length];
const snap = (x) => Math.round(x * 4) / 4;
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

function drawProgram() {
  const n = 2;
  const dims = ['x', 'y'];
  const lo = dims.map(() => snap(-1 - rand()));
  const hi = dims.map(() => snap(1 + rand()));
  if (hi.some((h, i) => h <= lo[i])) return null;

  const constraints = [];
  const count = 2 + Math.floor(rand() * 2); // 2 or 3
  for (let i = 0; i < count; i += 1) {
    const a = pick(dims);
    const b = pick(dims.filter((d) => d !== a));
    const kind = pick(['linear', 'linear', 'abs', 'quadratic', 'product']);
    const r = snap(0.05 + rand() * 0.6);
    if (kind === 'linear') {
      const coef = pick([-2, -1, 1, 2]);
      constraints.push({ kind, body: `cfg.${a} ${coef > 0 ? '+' : '-'} ${fmt(Math.abs(coef))} * cfg.${b} ${rand() < 0.5 ? '>=' : '<='} ${fmt(r)}` });
    } else if (kind === 'abs') {
      constraints.push({ kind, body: `abs(cfg.${a} - ${fmt(snap(-0.5 + rand()))}) >= ${fmt(r)}` });
    } else if (kind === 'quadratic') {
      constraints.push({ kind, body: `cfg.${a} * cfg.${a} + cfg.${b} * cfg.${b} >= ${fmt(r)}` });
    } else {
      constraints.push({ kind, body: `cfg.${a} * cfg.${b} >= ${fmt(r)}` });
    }
  }
  const objective = pick([
    `cfg.x + ${fmt(snap(0.5 + rand()))} * cfg.y`,
    `(cfg.x - ${fmt(snap(-0.5 + rand()))}) * (cfg.x - ${fmt(snap(-0.5 + rand()))}) + cfg.y * cfg.y`,
    `-cfg.x + cfg.y`,
    `abs(cfg.x) + 2.0 * abs(cfg.y)`,
  ]);
  const maximize = rand() < 0.3;
  const tol = pick([1e-3, 1e-4, 1e-2]);

  const src = [
    `space s { ${dims.map((d, i) => `${d}: real in [${fmt(lo[i])}, ${fmt(hi[i])}]`).join('  ')} }`,
    ...constraints.map((c, i) => `constraint c${i} { ${c.body} }`),
    `eigenstate { space s subject to [${constraints.map((_, i) => `c${i}`).join(', ')}] ` +
      `${maximize ? 'maximize' : 'minimize'} ${objective} as e strategy certify ${tol} mode one }`,
    '',
  ].join('\n');
  return { src, tol, maximize };
}

const verdict = (res) => {
  const es = res.eigenstates[0];
  if (!es) return { none: true, errors: res.errors };
  const c = es.certified || {};
  // The objective value and the configuration are the answer; the gap, status
  // and box count are the evidence. All of them must match.
  return {
    value: es.eigenstates?.[0]?.objective ?? null,
    top: es.top ? es.top.configuration : null,
    status: c.status, gap: c.gap, tolerance: c.tolerance, boxes: c.boxes,
    errors: res.errors,
  };
};

let checked = 0;
let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

const variants = [
  ['reuse+memo', { constraintReuse: true, nodeMemo: true }],
  ['reuse only', { constraintReuse: true, nodeMemo: false }],
  ['memo only', { constraintReuse: false, nodeMemo: true }],
  ['neither', { constraintReuse: false, nodeMemo: false }],
];

let attempts = 0;
while (checked < COUNT && attempts < COUNT * 10) {
  attempts += 1;
  const c = drawProgram();
  if (!c) continue;
  let ast;
  try { ast = parse(c.src); } catch { continue; }
  const errs = checkProgram(ast).errors;
  if (errs.length) continue; // the checker's own verdict is not this hunt's subject

  const results = {};
  for (const [label, options] of variants) {
    try {
      results[label] = verdict(await evaluateProgram(ast, { resolution: RESOLUTION, ...options }));
    } catch (e) {
      report('THROW', `${label}: ${e.message}`, c.src);
      results[label] = null;
    }
  }
  if (Object.values(results).some((r) => r === null)) continue;
  checked += 1;

  const base = results['neither'];
  for (const [label] of variants.slice(0, 3)) {
    const other = results[label];
    for (const field of ['value', 'top', 'status', 'gap', 'tolerance', 'boxes']) {
      if (JSON.stringify(base[field]) !== JSON.stringify(other[field])) {
        report('SWITCH-CHANGES-ANSWER', `${field}: ${label}=${JSON.stringify(other[field])} vs neither=${JSON.stringify(base[field])}`, c.src);
      }
    }
    if (JSON.stringify(base.errors) !== JSON.stringify(other.errors)) {
      report('SWITCH-CHANGES-ERRORS', `${label}: ${JSON.stringify(other.errors)} vs ${JSON.stringify(base.errors)}`, c.src);
    }
  }
  // And the record must be internally sane whichever way it was computed.
  const r = results['reuse+memo'];
  if (r.status && r.gap !== null) {
    if (r.status === 'certified_optimal' && r.gap > r.tolerance) report('STATUS-LIES', `gap ${r.gap} > tol ${r.tolerance}`, c.src);
    if (r.status === 'certified_gap' && r.gap <= r.tolerance) report('STATUS-CONSERVATIVE', `gap ${r.gap} <= tol ${r.tolerance}`, c.src);
  }
}

console.log(`\nchecked ${checked} programs from ${attempts} draws, four switch settings each, ${problems} problem(s)`);
