// Bug hunt 3: the *emitted* searches, checked against the interpreter and an oracle.
//
// The differential suite compares the two compiled backends with the interpreter
// on generated shapes. This hunt asks a different question of the same binaries:
// does the compiled search return the answer, in three engines, on programs drawn
// from a distribution? A port can be a faithful copy of the interpreter's code
// and still be wrong in its own arithmetic (a widened interval, a heap tie, an
// off-by-one in the narrowing loop).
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

const DIR = mkdtempSync(join(tmpdir(), 'eig-hunt-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const SEED = Number(process.env.SEED ?? 4242);
const COUNT = Number(process.env.COUNT ?? 12);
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

let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

let done = 0;
let draws = 0;
while (done < COUNT && draws < COUNT * 10) {
  draws += 1;
  const n = 2;
  const names = ['a', 'b'];
  const lo = names.map(() => snap(rand() * 0.4));
  const hi = lo.map((v) => v + snap(0.5 + rand()));
  const halfPlanes = [];
  for (let i = 0; i < 1 + Math.floor(rand() * 2); i += 1) {
    const a = names.map(() => snap(rand() * 4 - 2));
    if (a.every((v) => v === 0)) continue;
    const mid = lo.map((v, d) => (v + hi[d]) / 2);
    const base = a.reduce((s, v, d) => s + v * mid[d], 0);
    const le = rand() < 0.5;
    halfPlanes.push({ a, b: snap(base + (le ? 1 : -1) * rand() * 0.3), le });
  }
  const cost = names.map(() => snap(rand() * 4 - 2));
  if (cost.every((v) => v === 0)) continue;
  const maximize = rand() < 0.5;
  const vs = vertices(lo, hi, halfPlanes);
  if (vs.length === 0) continue;
  const sign = maximize ? -1 : 1;
  const oracle = sign * Math.min(...vs.map((x) => sign * cost.reduce((s, v, d) => s + v * x[d], 0)));
  const decls = names.map((name, d) => `${name}: real in [${fmt(lo[d])}, ${fmt(hi[d])}]`).join('  ');
  const constraints = halfPlanes.map((hp, i) => {
    const parts = hp.a.map((v, d) => (v === 0 ? null : `${fmt(v)} * cfg.${names[d]}`)).filter(Boolean);
    return `constraint c${i} { ${parts.join(' + ')} ${hp.le ? '<=' : '>='} ${fmt(hp.b)} }`;
  });
  const objective = cost.map((v, d) => (v === 0 ? null : `${fmt(v)} * cfg.${names[d]}`)).filter(Boolean).join(' + ');
  const names2 = halfPlanes.map((_, i) => `c${i}`).join(', ');
  const src = `
    space s { ${decls} }
    ${constraints.join('\n    ')}
    eigenstate {
      space s ${names2 ? `subject to [${names2}] ` : ''}
      ${maximize ? 'maximize' : 'minimize'} ${objective} as score
      strategy certify ${TOL} mode one
    }`;
  const ast = parse(src);
  const errs = checkProgram(ast).errors;
  if (errs.length) { report('CHECK', errs.join('; '), src); continue; }
  const res = await evaluateProgram(ast, { resolution: 16 });
  if (res.errors.length) { report('RUN-ERROR', res.errors.join('; '), src); continue; }
  const interp = res.eigenstates[0];
  const id = `c${done}`;
  let rustRec;
  let cRec;
  try {
    const rs = compileNative(compileRust(ast, { resolution: 16 }), { out: join(DIR, id) });
    const out = execFileSync(rs.binary, { encoding: 'utf8' });
    rustRec = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).pop());
  } catch (e) {
    report('RUST', e.message.slice(0, 200), src);
    continue;
  }
  try {
    const cs = buildC(compileC(ast, { resolution: 16 }), { out: join(DIR, `${id}c`) });
    const out = execFileSync(cs.binary, { encoding: 'utf8' });
    cRec = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).pop());
  } catch (e) {
    report('C', e.message.slice(0, 200), src);
    continue;
  }
  done += 1;
  const interpCert = interp.certified;
  for (const [lang, rec] of [['rust', rustRec], ['c', cRec]]) {
    const a = JSON.stringify(rec.certified);
    const b = JSON.stringify(interpCert);
    if (a !== b) {
      report('PARITY', `${lang}: certified block differs\n     engine ${a}\n     interp ${b}`, src);
      continue;
    }
    const v = rec.eigenstates[0].objective;
    if (interpCert.status === 'certified_optimal' && Math.abs(v - oracle) > TOL + 1e-9) {
      report('ORACLE', `${lang}: returned ${v}, oracle ${oracle}`, src);
    }
  }
  const v = interp.eigenstates[0].objective;
  if (interpCert.status === 'certified_optimal' && Math.abs(v - oracle) > TOL + 1e-9) {
    report('ORACLE-JS', `returned ${v}, oracle ${oracle}`, src);
  }
}

console.log(`\nchecked ${done} programs in three engines, ${problems} problem(s)`);
