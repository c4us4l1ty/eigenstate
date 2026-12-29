// Eigenstate — Solver
// Searches a declared design space subject to constraints, optimizes an
// objective, and returns eigenstates (extremal configurations) with
// evidence. This is the engine that goes beyond Rattle (which proves one
// program) and Blood (which checks one program): it searches across the
// space of programs and returns a ranked, auditable set of admissible
// extremal points.

import { evalExpr, RuntimeError, truthy } from './runtime.mjs';
import { describeExpr } from './exprtext.mjs';
import { ESIR_VERSION } from './esir.mjs';

// ---------------------------------------------------------------------------
// Dimension sampling / enumeration
// ---------------------------------------------------------------------------

export function enumerateSpace(space, resolution = 16) {
  const configs = [{}];
  for (const dim of space.dims) {
    const next = [];
    const values = sampleDim(dim, resolution);
    for (const base of configs) {
      for (const v of values) next.push({ ...base, [dim.name]: v });
    }
    configs.length = 0;
    configs.push(...next);
  }
  return configs;
}

function sampleDim(dim, resolution) {
  // enum dims store their variants as { enum: [...] } rather than a string type
  if (dim.type && dim.type.enum) return dim.type.enum;
  switch (dim.type) {
    case 'bool': return [false, true];
    case 'int': {
      // Resolution-aware sampling, shared verbatim with the Rust codegen
      // (src/codegen/rust.mjs): a range with at most `resolution` integers
      // is enumerated exactly; a larger range is sampled at `resolution`
      // intervals (endpoints included, deduplicated), rounding half up via
      // floor(x + 0.5) so every backend derives identical values.
      const lo = Math.ceil(evalBound(dim.bounds.lo));
      const hi = Math.floor(evalBound(dim.bounds.hi));
      const out = [];
      if (hi - lo + 1 <= Math.max(1, Math.floor(resolution))) {
        for (let i = lo; i <= hi; i++) out.push(i);
      } else {
        const steps = Math.max(1, Math.floor(resolution));
        for (let i = 0; i <= steps; i++) {
          const v = Math.floor(lo + ((hi - lo) * i) / steps + 0.5);
          if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
        }
      }
      return out;
    }
    case 'real': {
      const lo = Number(evalBound(dim.bounds.lo));
      const hi = Number(evalBound(dim.bounds.hi));
      const out = [];
      const steps = Math.max(1, Math.floor(resolution));
      for (let i = 0; i <= steps; i++) out.push(lo + ((hi - lo) * i) / steps);
      return out;
    }
    default: return [];
  }
}

// ---------------------------------------------------------------------------
// Search strategies
// ---------------------------------------------------------------------------
//
// `grid` evaluates every point of the enumerated space. `subsample` evaluates
// k distinct points of it, chosen by Floyd's algorithm over a splitmix64
// stream with a fixed seed, so the choice is a deterministic function of
// (total, k) and is bit-identical in the Rust backend — the engine parity the
// evidence record depends on.
export const SUBSAMPLE_SEED = 0x9E3779B97F4A7C15n;

const U64 = (1n << 64n) - 1n;

function splitmix64(state) {
  state = (state + 0x9E3779B97F4A7C15n) & U64;
  let z = state;
  z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & U64;
  z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & U64;
  return { state, value: z ^ (z >> 31n) };
}

/**
 * k distinct indices in [0, total), sorted ascending.
 *
 * Floyd's algorithm: k draws from a shrinking pool, no `total`-sized array, so
 * the cost is O(k) memory and time. The result is sorted, so the order in
 * which the set was built cannot leak into the search order.
 */
export function subsampleIndices(total, k, seed = SUBSAMPLE_SEED) {
  if (!Number.isFinite(k) || k < 1) throw new RuntimeError(`subsample: k must be a positive integer, got ${k}`);
  if (k >= total) return Array.from({ length: total }, (_, i) => i);
  let state = seed;
  const chosen = new Set();
  for (let j = total - k; j < total; j++) {
    const { state: next, value } = splitmix64(state);
    state = next;
    const t = Number(value % BigInt(j + 1));
    chosen.add(chosen.has(t) ? j : t);
  }
  return [...chosen].sort((a, b) => a - b);
}

function evalBound(node) {
  if (node.kind === 'Number') return node.value;
  if (node.kind === 'Unary' && node.op === '-') return -evalBound(node.operand);
  if (node.kind === 'Binary') {
    const l = evalBound(node.left);
    const r = evalBound(node.right);
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return l / r;
      case '%': return l % r;
      default: return 0;
    }
  }
  return 0;
}

// Constant-fold a bounds/limit expression. Exported for the checker, which
// requires space bounds and search limits to be compile-time constants so
// the interpreter and the native backend sample identical grids.
export function foldConstant(node) {
  if (!node) return null;
  if (node.kind === 'Number') return node.value;
  if (node.kind === 'Unary' && node.op === '-') {
    const v = foldConstant(node.operand);
    return v === null ? null : -v;
  }
  if (node.kind === 'Binary') {
    const l = foldConstant(node.left);
    const r = foldConstant(node.right);
    if (l === null || r === null) return null;
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r === 0 ? null : l / r;
      case '%': return r === 0 ? null : l % r;
      default: return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Constraint checking
// ---------------------------------------------------------------------------

export async function isAdmissible(cfg, constraintNames, env, rt) {
  const e = { cfg, ...env };
  for (const name of constraintNames) {
    const c = rt.constraints.get(name);
    if (!c) throw new RuntimeError(`Unknown constraint '${name}'`);
    for (const expr of c.body) {
      const v = await evalExpr(expr, e, rt.services, rt);
      if (!truthy(v)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Objective evaluation
// ---------------------------------------------------------------------------

export async function evaluateObjective(cfg, objective, env, rt) {
  const e = { cfg, ...env };
  return Number(await evalExpr(objective.expr, e, rt.services, rt));
}

export async function evaluateObjectives(cfg, objectives, env, rt) {
  const out = [];
  for (const objective of objectives) {
    out.push(await evaluateObjective(cfg, objective, env, rt));
  }
  return out;
}

// The checker resolves `decl.cost`; the runtime registry is the fallback so an
// unchecked AST reports the same evidence record instead of `null`.
function resolveCostModel(decl, rt) {
  if (decl.cost) {
    return { name: decl.cost.name, unit: decl.cost.unit, calibration: decl.cost.calibration };
  }
  if (!decl.costName) return null;
  const m = rt.costs && rt.costs.get(decl.costName);
  return m ? { name: m.name, unit: m.unit, calibration: m.calibration } : null;
}

export function objectiveName(objective, index) {
  return objective.name || (index === 0 ? 'objective' : `objective_${index + 1}`);
}

// ---------------------------------------------------------------------------
// Pareto dominance (multi-objective)
// ---------------------------------------------------------------------------

// Total order on objective values: -1 iff a ranks before (is better than)
// b for this objective's direction. NaN is worse than every number in
// either direction (equal only to NaN), so ranking is total and
// deterministic even when an objective expression goes non-finite
// (e.g. sqrt of a negative). The native backend mirrors this exactly
// (eig_cmp in generated Rust); without it, JS sort with a NaN-inconsistent
// comparator and Rust partial_cmp->Equal disagree on the winner.
export function cmpObjectiveValue(a, b, dir) {
  const aNaN = Number.isNaN(a);
  const bNaN = Number.isNaN(b);
  if (aNaN || bNaN) {
    if (aNaN && bNaN) return 0;
    return aNaN ? 1 : -1;
  }
  if (a === b) return 0;
  const better = dir === 'maximize' ? a > b : a < b;
  return better ? -1 : 1;
}

// a dominates b iff a is at least as good as b on every objective
// (respecting each objective's direction) and strictly better on one.
// With a single objective this reduces to the previous semantics.
function dominates(aValues, bValues, objectives) {
  let strict = false;
  for (let i = 0; i < objectives.length; i++) {
    const c = cmpObjectiveValue(aValues[i], bValues[i], objectives[i].dir);
    if (c > 0) return false;
    if (c < 0) strict = true;
  }
  return strict;
}

function compareValues(aValues, bValues, objectives) {
  for (let i = 0; i < objectives.length; i++) {
    const c = cmpObjectiveValue(aValues[i], bValues[i], objectives[i].dir);
    if (c !== 0) return c;
  }
  return 0;
}

function paretoFront(candidates, objectives) {
  const out = [];
  for (const c of candidates) {
    let dominated = false;
    for (const other of candidates) {
      if (other === c) continue;
      if (dominates(other.values, c.values, objectives)) { dominated = true; break; }
    }
    if (!dominated) out.push(c);
  }
  out.sort((a, b) => compareValues(a.values, b.values, objectives));
  return out;
}

// ---------------------------------------------------------------------------
// The eigenstate search
// ---------------------------------------------------------------------------

export async function solveEigenstate(decl, rt, options = {}) {
  const space = rt.spaces.get(decl.space);
  if (!space) throw new RuntimeError(`Unknown space '${decl.space}'`);
  const resolution = options.resolution ?? 16;
  const objectives = decl.objectives || (decl.objective ? [decl.objective] : []);

  // Profile (P): a named bundle of constants readable as `profile.<field>`
  // inside constraints and objectives for this search.
  let profileValues = null;
  if (decl.profile) {
    const prof = rt.profiles.get(decl.profile);
    if (!prof) throw new RuntimeError(`Unknown profile '${decl.profile}'`);
    profileValues = prof.values;
  }

  // 1. enumerate the design space, then decide which points this strategy
  //    actually evaluates. `total` is always the size of the enumerated space;
  //    `considered` is what the strategy looked at, and the two differ exactly
  //    when the strategy is not exhaustive.
  const all = enumerateSpace(space, resolution);
  const strategy = decl.strategy || { name: 'grid', k: null };
  const sampleIndices = strategy.name === 'subsample' ? subsampleIndices(all.length, strategy.k) : null;
  const consideredCount = sampleIndices ? sampleIndices.length : all.length;

  // Collect enum variant names so constraints can reference them as literals
  // (e.g. `cfg.kind == fast`).
  const env = {};
  for (const dim of space.dims) {
    if (dim.type && dim.type.enum) {
      for (const v of dim.type.enum) env[v] = v;
    }
  }
  if (profileValues) env.profile = profileValues;

  // 2. filter by constraints -> admissible set (with enumeration indices, so
  //    diagnostics can name the exact configuration that failed)
  const admissible = [];
  for (let pos = 0; pos < consideredCount; pos++) {
    // `index` is always the position in the *enumerated space*, not in the
    // sample, so diagnostics name the configuration rather than the draw.
    const i = sampleIndices ? sampleIndices[pos] : pos;
    if (await isAdmissible(all[i], decl.subjectTo, env, rt)) {
      admissible.push({ cfg: all[i], index: i });
    }
  }

  // 3. compute objective values (vector per configuration)
  const scored = [];
  for (const a of admissible) {
    const values = objectives.length > 0
      ? await evaluateObjectives(a.cfg, objectives, env, rt)
      : [];
    scored.push({ cfg: a.cfg, values, index: a.index });
  }

  // 3b. Non-finite objective values are refused, not ranked.
  //
  // NaN and ±Infinity are not orderable in a way the evidence can represent:
  // JSON has no NaN/Infinity, so the previous policy let a candidate win on
  // a value that serialized as `null` (an accepted `Infinity` score was
  // printed as `"objective":null`). A search whose selection is not
  // representable is a search error, not a winner. This applies in every
  // mode, including `all`, because the evidence record has the same problem.
  for (const s of scored) {
    for (let j = 0; j < s.values.length; j++) {
      if (!Number.isFinite(s.values[j])) {
        const name = objectiveName(objectives[j], j);
        // The message is byte-identical in the native backend
        // (src/codegen/rust.mjs), so parity tests can compare it exactly.
        throw new RuntimeError(
          `non-finite objective value for objective '${name}' at configuration index ${s.index}; search refused`,
        );
      }
    }
  }

  // 4. reduce by mode
  let result;
  switch (decl.mode) {
    case 'all':
      result = scored;
      break;
    case 'one': {
      const first = objectives[0];
      const sorted = [...scored].sort((a, b) =>
        first ? cmpObjectiveValue(a.values[0], b.values[0], first.dir) : 0);
      result = sorted.slice(0, 1);
      break;
    }
    case 'pareto':
      result = objectives.length > 0 ? paretoFront(scored, objectives) : scored;
      break;
    default:
      throw new RuntimeError(`Unknown eigenstate mode '${decl.mode}'`);
  }

  // 5. apply limit
  const limit = decl.limit !== null
    ? Math.floor(await evalExpr(decl.limit, {}, null, null))
    : result.length;
  if (result.length > limit) result = result.slice(0, limit);

  // 6. build evidence for each eigenstate
  const eigenstates = await Promise.all(result.map(async (e, i) => ({
    index: i,
    config: e.cfg,
    objective: e.values.length > 0 ? e.values[0] : 0,
    objectives: Object.fromEntries(
      objectives.map((o, j) => [objectiveName(o, j), e.values[j]])),
    evidence: await buildEvidence(e, decl, objectives, rt, env, i,
      { total: all.length, considered: consideredCount, admissible: admissible.length, strategy }),
    // Epistemic classification (ESIR-v0.1 §7): a constraint predicate that
    // returned true here is a runtime result for this run. Never "proven".
    classification: Object.fromEntries((decl.subjectTo || []).map((n) => [n, 'runtime_check'])),
  })));

  return {
    space: decl.space,
    profile: decl.profile || null,
    mode: decl.mode,
    total: all.length,
    considered: consideredCount,
    admissible: admissible.length,
    returned: eigenstates.length,
    // S-1 (§8): name the strategy and the guarantee it actually provides.
    // `grid` evaluates the whole enumerated space: optimal over it.
    // `subsample` evaluates k points: best of those k, and no claim beyond.
    strategy: strategy.name,
    guarantee: strategy.name === 'subsample' ? 'best_of_k_sampled_points' : 'optimal_over_sampled_points',
    sample: strategy.name === 'subsample' ? { k: strategy.k } : null,
    // C-3 (§9): the objective is a declared cost model, and its calibration
    // is stated rather than implied. The checker resolves `decl.cost`; fall
    // back to the runtime registry so an unchecked AST reports the same record
    // instead of silently reporting `null` (found by the widened differential
    // generator: the two records differed only when the caller skipped `check`).
    cost_model: resolveCostModel(decl, rt),
    provenance: {
      backend: 'interpreter',
      esir: ESIR_VERSION,
      resolution,
      profile: decl.profile || null,
      source: options.source ?? null,
    },
    eigenstates,
  };
}

// Evidence record for one returned candidate.
//
// `constraint_results` — not `proofs`. A boolean predicate that returned true
// on the sampled configuration is a *result for this run*: not a proof, not
// an independent measurement, and not a statement about unsampled points.
// The field was renamed in H0 because the old name asserted an epistemic
// status the engine does not establish (see docs/ESIR-v0.1.md §7).
async function buildEvidence(e, decl, objectives, rt, env, index, counts) {
  const constraintResults = [];
  for (const name of decl.subjectTo) {
    const c = rt.constraints.get(name);
    if (!c) continue;
    const ce = { cfg: e.cfg, ...env };
    const checks = await Promise.all(c.body.map(async (expr) => {
      const v = await evalExpr(expr, ce, rt.services, rt);
      return { check: describeExpr(expr), satisfied: truthy(v) };
    }));
    constraintResults.push({
      constraint: name,
      checks,
      allSatisfied: checks.every((r) => r.satisfied),
      evidenceKind: 'runtime_check',
    });
  }
  return {
    strategy: `${counts.strategy.name}-filter-${decl.mode}`,
    spaceSize: counts.total,
    consideredCount: counts.considered,
    admissibleCount: counts.admissible,
    rank: index,
    objective: objectives.length > 0 ? { dir: objectives[0].dir, value: e.values[0] } : null,
    objectives: objectives.map((o, j) => ({ name: objectiveName(o, j), dir: o.dir, value: e.values[j] })),
    constraint_results: constraintResults,
    granularity: decl.evidence,
  };
}

