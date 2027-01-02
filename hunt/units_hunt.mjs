// Bug hunt 10: units are a change of units, not a change of problem.
//
// Every unit-typed program has a twin written in base units: same space, same
// bounds, same objective, all values multiplied by the factor. The two must
// agree exactly once the factor is undone — the same configuration, the same
// certified status, and a gap that scales with the values. A conversion inserted
// in the wrong position, or omitted on one path (the interpreter's sampler, the
// interval width, an emitted backend), shows up here as a factor error rather
// than as a slightly wrong number.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 9001);
const COUNT = Number(process.env.COUNT ?? 40);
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
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

// [unit, base unit, factor] — a value in `unit` is `factor` base units.
const PAIRS = [['km', 'm', 1000], ['min', 's', 60], ['g', 'kg', 0.001]];

let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

const run = async (src) => {
  const ast = parse(src);
  const errs = checkProgram(ast).errors;
  if (errs.length) return { errors: errs };
  const res = await evaluateProgram(ast, { resolution: RESOLUTION });
  return res;
};

let checked = 0;
let attempts = 0;
while (checked < COUNT && attempts < COUNT * 6) {
  attempts += 1;
  const [unit, base, factor] = pick(PAIRS);
  const lo = 1 + rand() * 3;   // in base units
  const hi = lo + 2 + rand() * 10;
  const loU = lo / factor;
  const hiU = hi / factor;
  const tolU = pick([1e-3, 1e-4, 1e-5]);
  const tolB = tolU; // tolerance is a plain number, unchanged by the unit
  const direction = pick(['minimize', 'maximize']);
  const coef = pick([1.0, 2.0, 0.5]);

  // Unit version: the field carries the unit, the objective is in that unit.
  const unitSrc = [
    `space s { v: real<${unit}> in [${fmt(loU)}, ${fmt(hiU)}] }`,
    `eigenstate { space s ${direction} cfg.v * ${fmt(coef)} as e strategy certify ${tolU} mode one }`,
    '',
  ].join('\n');
  // Base version: the same numbers, expressed in the base unit.
  const baseSrc = [
    `space s { v: real<${base}> in [${fmt(lo)}, ${fmt(hi)}] }`,
    `eigenstate { space s ${direction} (cfg.v / ${fmt(factor)}) * ${fmt(coef)} as e strategy certify ${tolB} mode one }`,
    '',
  ].join('\n');

  let a;
  let b;
  try {
    a = await run(unitSrc);
    b = await run(baseSrc);
  } catch (e) {
    report('THROW', e.message, unitSrc);
    continue;
  }
  if (a.errors?.length || b.errors?.length) continue; // a refusal is a separate question
  const esA = a.eigenstates?.[0];
  const esB = b.eigenstates?.[0];
  if (!esA || !esB) continue;
  checked += 1;

  const cfgA = esA.eigenstates?.[0]?.config?.v;
  const cfgB = esB.eigenstates?.[0]?.config?.v;
  if (cfgA === undefined || cfgB === undefined) { report('NO-RESULT', 'a search returned no configuration', unitSrc); continue; }

  // The same configuration, seen through the factor.
  const cfgBInUnit = cfgB / factor;
  if (Math.abs(cfgBInUnit - cfgA) > 1e-9 * Math.max(1, Math.abs(cfgA))) {
    report('CONFIG-DIFFERS', `${unit} ${cfgA} vs ${base} ${cfgB} (= ${cfgBInUnit} ${unit})`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
  }
  const cA = esA.certified;
  const cB = esB.certified;
  if (cA && cB) {
    if (cA.status !== cB.status) {
      report('STATUS-DIFFERS', `${cA.status} (${unit}) vs ${cB.status} (${base})`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
    }
    // The gap is in objective units, so it is the same number: the objective is
    // written in the field's unit in both programs. Below ~1e-9 the gap is at the
    // rounding floor of the interval arithmetic and comparing it relatively
    // compares noise with noise, so those pairs are compared absolutely.
    if (cA.gap !== null && cB.gap !== null) {
      const scale = Math.max(Math.abs(cA.gap), Math.abs(cB.gap), 1e-12);
      const floor = 1e-9 * Math.max(1, Math.abs(esA.eigenstates?.[0]?.objective ?? 1));
      if (Math.abs(cA.gap - cB.gap) > Math.max(1e-6 * scale, floor)) {
        report('GAP-DIFFERS', `${unit} gap ${cA.gap} vs ${base} gap ${cB.gap}`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
      }
    }
    // A certificate that claims optimality must not hide behind the unit: the
    // proven gap is a bound, and the unit twin proves the same bound.
    if (cA.status === 'certified_optimal' && cB.status === 'certified_gap') {
      report('CERT-ASYMMETRY', `${unit} certified_optimal, ${base} certified_gap (same problem)`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
    }
  }
}

console.log(`\nchecked ${checked} unit/base twin pairs from ${attempts} draws, ${problems} problem(s)`);
