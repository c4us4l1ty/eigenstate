// Bug hunt 13: the far end of the number line.
//
// An interval enclosure is arithmetic on pairs, and every operation has a range
// where the *pair* leaves the finite doubles: `exp(1000·x)` on [0,1] is finite at
// every point but infinite as an enclosure, `1e300 · x · y` overflows in the
// product, and `x` divided by an interval straddling zero has no enclosure at
// all. None of that is wrong — the question is what the record *says*. A search
// that returns `Infinity` as an objective and calls itself certified_optimal has
// proved nothing and claimed everything, and a `NaN` anywhere in the record is
// the fingerprint of an operation that should have been refused.
//
// This hunt draws such programs and requires, for each:
//   * no NaN in the printed record (JSON cannot even carry it — a NaN reaches the
//     report as `null` and a silent `null` is worse than a refusal);
//   * every number finite where the record claims one, or explicitly absent;
//   * `certified_optimal` only when the returned objective is finite and the gap
//     is finite and within tolerance;
//   * a refusal (or a non-optimal status) when the enclosure cannot be bounded —
//     never a crash, never an infinite "optimum".
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 31);
const COUNT = Number(process.env.COUNT ?? 40);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length) % xs.length];

/** Objective shapes whose enclosure leaves the finite doubles. */
const OBJECTIVES = [
  ['exp(1000.0 * cfg.x)', 'exp overflows the enclosure on [0,1]'],
  ['exp(cfg.x * cfg.x * 800.0)', 'exp overflows on the diagonal'],
  ['cfg.x * 1e300 * cfg.y', 'the product overflows'],
  ['(cfg.x - 0.5) * (cfg.x - 0.5) * 1e308', 'square overflows'],
  ['1e200 / (cfg.x + 1e-3)', 'division near zero'],
  ['pow(cfg.x + 2.0, 400.0)', 'pow overflows'],
  ['sqrt(cfg.x)', 'sqrt at the boundary (control)'],
  ['exp(cfg.x)', 'exp of a small range (control)'],
];

let checked = 0;
let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

/** Walk the record and collect every place a NaN or a non-finite number hides. */
function scan(value, path, out) {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) out.push(`${path} = NaN`);
    else if (!Number.isFinite(value)) out.push(`${path} = ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => scan(v, `${path}[${i}]`, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) scan(v, path ? `${path}.${k}` : k, out);
  }
}

const cases = [];
for (const [objective, why] of OBJECTIVES) {
  for (const [lo, hi] of [['0.0', '1.0'], ['-1.0', '1.0'], ['2.0', '3.0']]) {
    cases.push({
      why,
      src: [
        `space s { x: real in [${lo}, ${hi}]  y: real in [${lo}, ${hi}] }`,
        `eigenstate { space s minimize ${objective} as e strategy certify 1e-3 mode one }`,
        '',
      ].join('\n'),
    });
  }
}

let attempts = 0;
while (checked < COUNT && attempts < cases.length * 3) {
  const c = cases[attempts % cases.length];
  attempts += 1;
  let ast;
  try { ast = parse(c.src); } catch (e) { report('PARSE', e.message, c.src); continue; }
  const errs = checkProgram(ast).errors;
  if (errs.length) {
    // A refusal at check time is a legitimate answer for `floor`-like shapes; it
    // is only a problem if the refusal is for the wrong reason.
    if (!/enclos|interval|non-finite|finite/i.test(errs.join(' '))) {
      report('CHECK-REFUSED-UNEXPECTEDLY', `${errs.join('; ')}`, c.src);
    }
    continue;
  }
  let res;
  try {
    res = await evaluateProgram(ast, { resolution: 6 });
  } catch (e) {
    report('THROW', `${c.why}: ${e.message}`, c.src);
    continue;
  }
  checked += 1;
  const bad = [];
  scan(res.eigenstates, 'eigenstates', bad);
  const es = res.eigenstates[0];
  const cert = es && es.certified;
  const value = es && es.eigenstates && es.eigenstates[0] ? es.eigenstates[0].objective : null;

  // An infinite or NaN value with no error recorded is the failure this hunt
  // exists for: the search found nothing it could evaluate and said so nowhere.
  if (value !== null && !Number.isFinite(value) && res.errors.length === 0) {
    report('NON-FINITE-VALUE-NO-ERROR', `${c.why}: objective ${value}, status ${cert ? cert.status : '(none)'}, errors none`, c.src);
  }
  if (bad.length > 0) report('NON-FINITE-IN-RECORD', `${c.why}: ${bad.slice(0, 6).join('; ')}${bad.length > 6 ? ` (+${bad.length - 6} more)` : ''}`, c.src);

  if (cert) {
    if (cert.status === 'certified_optimal') {
      if (value !== null && !Number.isFinite(value)) {
        report('CERTIFIED-NON-FINITE', `${c.why}: certified_optimal with objective ${value}`, c.src);
      }
      if (!Number.isFinite(cert.gap)) {
        report('CERTIFIED-NON-FINITE-GAP', `${c.why}: certified_optimal with gap ${cert.gap}`, c.src);
      }
      if (Number.isFinite(cert.gap) && cert.gap > cert.tolerance) {
        report('STATUS-LIES', `${c.why}: certified_optimal with gap ${cert.gap} > tol ${cert.tolerance}`, c.src);
      }
    }
    if (cert.status === 'certified_gap' && Number.isFinite(cert.gap) && cert.gap <= cert.tolerance) {
      report('STATUS-CONSERVATIVE', `${c.why}: certified_gap with gap ${cert.gap} <= tol ${cert.tolerance}`, c.src);
    }
    // The implemented set (src/certify.mjs): a status outside it is a record
    // nobody can read, which is exactly the kind of thing a hunt should surface.
    if (!['certified_optimal', 'certified_gap', 'no_feasible_point_found', 'proven_infeasible'].includes(cert.status)) {
      report('UNKNOWN-STATUS', `${c.why}: status '${cert.status}'`, c.src);
    }
  }
}

console.log(`\nchecked ${checked} extreme programs (${cases.length} shapes) from seed ${SEED}, ${problems} problem(s)`);
