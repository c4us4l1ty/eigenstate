// Bug hunt 11: units inside the emitted backends.
//
// A unit-typed program is a base-unit program wearing an affine change of
// variables, so the compiled backends can be held to a standard the interpreter
// already meets: the certificate in `km` must equal the certificate in `m` after
// the factor is undone, all three engines must agree exactly on the same
// program, and every one of them must enclose the vertex-enumeration optimum of
// the base-unit twin. A conversion the emitter forgets in the interval bounds
// but keeps in the objective shows up as a mismatch here and nowhere else.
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

const DIR = mkdtempSync(join(tmpdir(), 'eig-hunt-units-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const SEED = Number(process.env.SEED ?? 31415);
const COUNT = Number(process.env.COUNT ?? 10);
const TOL = Number(process.env.TOL ?? 1e-4);
const FACTOR = 1000; // km -> m

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const snap = (x) => Math.round(x * 1000) / 1000;
const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));

function solveN(matrix) {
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
      planes.push({ a, b: v, le: true });
    }
  }
  for (const hp of halfPlanes) planes.push(hp);
  const inside = (x) => {
    for (let d = 0; d < n; d += 1) if (x[d] < lo[d] - 1e-6 || x[d] > hi[d] + 1e-6) return false;
    for (const hp of halfPlanes) {
      const v = hp.a.reduce((s, c, d) => s + c * x[d], 0);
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

let problems = 0;
let done = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${String(src).split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

const lastRecord = (out) => JSON.parse(out.split('\n').filter((l) => l.trim().startsWith('{')).pop());

let attempts = 0;
while (done < COUNT && attempts < COUNT * 12) {
  attempts += 1;

  // Two fields in km, one linear constraint in km and sometimes one in m.
  const loKm = [snap(0.2 + rand()), snap(0.1 + rand() * 0.5)];
  const hiKm = [snap(loKm[0] + 0.5 + rand() * 1.5), snap(loKm[1] + 0.5 + rand() * 1.5)];
  const cost = [snap(rand() * 3 + 0.5), snap(rand() * 3 + 0.5)];
  const maximize = rand() < 0.4;
  const slope = snap(rand() * 0.8 + 0.2);
  const intercept = snap(loKm[1] + rand() * 0.3);
  const mixed = rand() < 0.5;

  // The same problem in metres: bounds × 1000, the mixed constraint stays a
  // conversion (there it is already in base units), and the objective is divided
  // by the factor so that the two programs return the same number.
  const halfPlanesM = [
    { a: [1, -slope], b: intercept * FACTOR, le: false }, // a_km >= slope*b_km + intercept, in metres
    ...(mixed ? [{ a: [1, 0], b: 0.6 * FACTOR, le: false }] : []),
  ];

  const vs = vertices([loKm[0] * FACTOR, loKm[1] * FACTOR], [hiKm[0] * FACTOR, hiKm[1] * FACTOR], halfPlanesM);
  if (vs.length === 0) continue;
  const sign = maximize ? -1 : 1;
  // The enumeration runs in metres; the searched objective is in km.
  const oracle = (sign * Math.min(...vs.map((x) => sign * cost.reduce((s, v, d) => s + v * x[d], 0)))) / FACTOR;

  const unitSrc = [
    `space s { a: real<km> in [${fmt(loKm[0])}, ${fmt(hiKm[0])}]  b: real<km> in [${fmt(loKm[1])}, ${fmt(hiKm[1])}] }`,
    `constraint band { cfg.a >= ${fmt(slope)} * cfg.b + ${fmt(intercept)} }`,
    ...(mixed ? [`constraint floor_m { cfg.a >= ${fmt(0.6 * FACTOR)} m }`] : []),
    `eigenstate { space s subject to [band${mixed ? ', floor_m' : ''}] ${maximize ? 'maximize' : 'minimize'} ${fmt(cost[0])} * cfg.a + ${fmt(cost[1])} * cfg.b as score strategy certify ${TOL} mode one }`,
    '',
  ].join('\n');

  const baseSrc = [
    `space s { a: real<m> in [${fmt(loKm[0] * FACTOR)}, ${fmt(hiKm[0] * FACTOR)}]  b: real<m> in [${fmt(loKm[1] * FACTOR)}, ${fmt(hiKm[1] * FACTOR)}] }`,
    `constraint band { cfg.a >= ${fmt(slope)} * cfg.b + ${fmt(intercept * FACTOR)} }`,
    ...(mixed ? [`constraint floor_m { cfg.a >= ${fmt(0.6 * FACTOR)} }`] : []),
    `eigenstate { space s subject to [band${mixed ? ', floor_m' : ''}] ${maximize ? 'maximize' : 'minimize'} (${fmt(cost[0])} * cfg.a + ${fmt(cost[1])} * cfg.b) / ${fmt(FACTOR)} as score strategy certify ${TOL} mode one }`,
    '',
  ].join('\n');

  let ast;
  let baseAst;
  try {
    ast = parse(unitSrc);
    baseAst = parse(baseSrc);
  } catch (e) { report('PARSE', e.message, unitSrc); continue; }
  const errs = [...checkProgram(ast).errors, ...checkProgram(baseAst).errors];
  if (errs.length) { report('CHECK', errs.join('; '), unitSrc); continue; }

  const res = await evaluateProgram(ast, { resolution: 16 });
  if (res.errors.length) { report('RUN-ERROR', res.errors.join('; '), unitSrc); continue; }
  const resBase = await evaluateProgram(baseAst, { resolution: 16 });
  if (resBase.errors.length) { report('RUN-ERROR-BASE', resBase.errors.join('; '), baseSrc); continue; }
  const interp = res.eigenstates[0];
  const interpBase = resBase.eigenstates[0];

  const id = `u${done}`;
  let rustRec;
  let cRec;
  try {
    const rs = compileNative(compileRust(ast, { resolution: 16 }), { out: join(DIR, id) });
    rustRec = lastRecord(execFileSync(rs.binary, { encoding: 'utf8' }));
  } catch (e) { report('RUST', e.message.slice(0, 300), unitSrc); continue; }
  try {
    const cs = buildC(compileC(ast, { resolution: 16 }), { out: join(DIR, `${id}c`) });
    cRec = lastRecord(execFileSync(cs.binary, { encoding: 'utf8' }));
  } catch (e) { report('C', e.message.slice(0, 300), unitSrc); continue; }

  done += 1;

  // 1. The three engines agree on the same program, field by field.
  for (const [lang, rec] of [['rust', rustRec], ['c', cRec]]) {
    const a = JSON.stringify(rec.certified);
    const b = JSON.stringify(interp.certified);
    if (a !== b) report('PARITY', `${lang}: certified differs\n     engine ${a}\n     interp ${b}`, unitSrc);
  }

  // 2. Units are a change of units: the base-unit twin returns the same number.
  const vUnit = interp.eigenstates[0]?.objective;
  const vBase = interpBase.eigenstates[0]?.objective;
  // Multiplying the bounds by 1000 changes the rounding of every enclosure, so
  // the two searches may legitimately prune different boxes; what a change of
  // units may not do is move the answer outside both tolerances.
  const twinBudget = (interp.certified?.tolerance ?? 0) + (interpBase.certified?.tolerance ?? 0) + 1e-12;
  if (Math.abs(vUnit - vBase) > twinBudget * Math.max(1, Math.abs(vBase))) {
    report('UNIT-TWIN', `interpreter: ${vUnit} (km) vs ${vBase} (m twin)`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
  }
  if (interp.certified.status !== interpBase.certified.status) {
    report('STATUS-TWIN', `${interp.certified.status} (km) vs ${interpBase.certified.status} (m twin)`, `${unitSrc}\n--- base twin ---\n${baseSrc}`);
  }

  // 3. Every engine encloses the polygon optimum.
  for (const [label, rec] of [['interpreter', interp], ['rust', rustRec], ['c', cRec]]) {
    if (rec.certified.status !== 'certified_optimal') continue;
    const v = rec.eigenstates[0].objective;
    if (Math.abs(v - oracle) > TOL + 1e-6 * Math.max(1, Math.abs(oracle))) {
      report('ORACLE', `${label}: returned ${v}, oracle ${oracle} (gap ${rec.certified.gap})`, unitSrc);
    }
    // The returned configuration has to be inside the declared box, in km.
    const cfg = rec.eigenstates[0].config;
    for (const [d, name] of [[0, 'a'], [1, 'b']]) {
      if (cfg[name] < loKm[d] - 1e-9 || cfg[name] > hiKm[d] + 1e-9) {
        report('OUT-OF-BOX', `${label}: ${name}=${cfg[name]} outside [${loKm[d]}, ${hiKm[d]}]`, unitSrc);
      }
    }
  }
}

console.log(`\nchecked ${done} unit programs in three engines from ${attempts} draws, ${problems} problem(s)`);
