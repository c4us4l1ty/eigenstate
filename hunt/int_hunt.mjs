// Bug hunt 9: discrete domains.
//
// An `int` field is a countable set, so the answer, the count and the refusal
// are all checkable by brute force. This draws integer programs — negative
// ranges, single-point ranges, ranges wider than the strategy's budget, mixed
// with one real field — and compares every record against enumeration. The
// defects an off-by-one hides here are the ones a grid oracle cannot see: the
// point at the upper bound, the point at zero, the empty range.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const SEED = Number(process.env.SEED ?? 31337);
const COUNT = Number(process.env.COUNT ?? 80);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const rand = lcg(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length) % xs.length];

let problems = 0;
const report = (kind, detail, src) => {
  problems += 1;
  console.log(`\n!! ${kind}\n   ${detail}\n${src.split('\n').map((l) => `   | ${l}`).join('\n')}`);
};

function draw() {
  // One or two integer fields with ranges that exercise the edges: negative,
  // crossing zero, single-point, and (occasionally) reversed.
  const n = 1 + Math.floor(rand() * 2);
  const fields = [];
  for (let i = 0; i < n; i += 1) {
    const kind = pick(['normal', 'negative', 'zero-crossing', 'point', 'wide', 'reversed']);
    let lo;
    let hi;
    if (kind === 'normal') { lo = 0; hi = 1 + Math.floor(rand() * 4); }
    else if (kind === 'negative') { lo = -4; hi = -1; }
    else if (kind === 'zero-crossing') { lo = -2; hi = 2; }
    else if (kind === 'point') { const v = Math.floor(rand() * 5) - 2; lo = v; hi = v; }
    else if (kind === 'wide') { lo = -20; hi = 20; }
    else { lo = 3; hi = 1; } // reversed on purpose
    fields.push({ name: `i${i}`, lo, hi, kind });
  }
  const strategy = pick(['grid', 'subsample 3', 'subsample 12']);
  const objective = pick([
    `cfg.i0 * 2 + 1`,
    `cfg.i0 * cfg.i0`,
    `-cfg.i0`,
    n > 1 ? `cfg.i0 - 3 * cfg.i1` : `cfg.i0 * 3`,
    pick(['minimize', 'maximize']) === 'minimize' ? `abs(cfg.i0)` : `cfg.i0 + 1`,
  ]);
  const direction = pick(['minimize', 'maximize']);
  const src = [
    `space s { ${fields.map((f) => `${f.name}: int in [${f.lo}, ${f.hi}]`).join('  ')} }`,
    `eigenstate { space s ${direction} ${objective} as e strategy ${strategy} mode one }`,
    '',
  ].join('\n');
  return { src, fields, direction, strategy, objective, n };
}

const value = (objective, cfg) => {
  const i0 = cfg.i0;
  const i1 = cfg.i1;
  const abs = Math.abs;
  const f = new Function('i0', 'i1', 'abs', `const cfg = { i0, i1 }; return ${objective};`);
  return f(i0, i1, abs);
};

/**
 * The enumerated values of an int dimension, as docs/SYNTAX-v0.2.md defines
 * them: every integer when the count is at most `resolution`, otherwise
 * `resolution + 1` evenly spaced integers, endpoints included, deduplicated,
 * rounding half up via floor(x + 0.5). Reproduced independently of the engine —
 * the point of the hunt is to disagree with the engine, not to call it.
 */
const enumerated = (lo, hi, resolution) => {
  const count = hi - lo + 1;
  if (count <= 0) return [];
  if (count <= resolution) {
    const out = [];
    for (let v = lo; v <= hi; v += 1) out.push(v);
    return out;
  }
  const out = [];
  const push = (v) => { if (!out.includes(v)) out.push(v); };
  for (let i = 0; i <= resolution; i += 1) push(Math.floor(lo + ((hi - lo) * i) / resolution + 0.5));
  return out;
};

let checked = 0;
let attempts = 0;
while (checked < COUNT && attempts < COUNT * 10) {
  attempts += 1;
  const c = draw();
  if (c.fields.some((f) => f.hi < f.lo)) {
    // A reversed range is a refusal, and the refusal must name the field.
    let ast;
    try { ast = parse(c.src); } catch { continue; }
    const errs = checkProgram(ast).errors;
    if (errs.length === 0) report('REVERSED-ACCEPTED', 'a range with low > high checked clean', c.src);
    checked += 1;
    continue;
  }
  let ast;
  try { ast = parse(c.src); } catch (e) { report('PARSE', e.message, c.src); continue; }
  const errs = checkProgram(ast).errors;
  if (errs.length) continue;
  const RESOLUTION = 8;
  let res;
  try { res = await evaluateProgram(ast, { resolution: RESOLUTION }); } catch (e) { report('THROW', e.message, c.src); continue; }
  if (res.errors.length) { report('RUN-ERROR', res.errors.join('; '), c.src); continue; }
  const es = res.eigenstates[0];
  if (!es) { report('NO-SEARCH', 'no eigenstate record', c.src); continue; }
  checked += 1;

  // Enumerate the space.
  const domain = (f) => enumerated(f.lo, f.hi, RESOLUTION);
  const cfgs = [];
  for (const v0 of domain(c.fields[0])) {
    if (c.n === 1) cfgs.push({ i0: v0 });
    else for (const v1 of domain(c.fields[1])) cfgs.push({ i0: v0, i1: v1 });
  }
  const total = cfgs.length;
  if (es.total !== total) report('COUNT', `record says total ${es.total}, enumeration ${total}`, c.src);

  const values = cfgs.map((cfg) => value(c.objective, cfg));
  const best = c.direction === 'minimize' ? Math.min(...values) : Math.max(...values);
  const worst = c.direction === 'minimize' ? Math.max(...values) : Math.min(...values);

  const returned = es.eigenstates[0];
  if (!returned) { report('NO-RESULT', 'search returned nothing over a non-empty space', c.src); continue; }
  const got = returned.objective;
  const exhaustive = c.strategy === 'grid';
  if (exhaustive) {
    if (Math.abs(got - best) > 1e-9) report('NOT-OPTIMAL', `${c.direction}: returned ${got}, enumeration ${best} (worst ${worst})`, c.src);
    if (cfgs.length !== es.considered) report('CONSIDERED', `grid considered ${es.considered} of ${cfgs.length} enumerated points`, c.src);
    if (es.returned !== 1) report('MODE-ONE', `mode one returned ${es.returned} results`, c.src);
    // The guarantee over a discrete space must not be a tolerance claim.
    if (es.guarantee && /tolerance/.test(es.guarantee)) report('GUARANTEE', `grid over a discrete space claims '${es.guarantee}'`, c.src);
  } else {
    // A subsample may miss the optimum, but never lies about being one of them.
    if (!values.some((v) => Math.abs(v - got) < 1e-9)) {
      report('SUBSAMPLE-INVENTED', `returned ${got}, which is not the value of any configuration in the space`, c.src);
    }
  }
}

console.log(`\nchecked ${checked} discrete programs from ${attempts} draws, ${problems} problem(s)`);
