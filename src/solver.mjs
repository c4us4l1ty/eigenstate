// Eigenstate — Solver
// Searches a declared design space subject to constraints, optimizes an
// objective, and returns eigenstates (extremal configurations) with
// evidence. This is the engine that goes beyond Rattle (which proves one
// program) and Blood (which checks one program): it searches across the
// space of programs and returns a ranked, auditable set of admissible
// extremal points.

import { AsyncLocalStorage } from 'node:async_hooks';

import { evalExpr, RuntimeError, truthy } from './runtime.mjs';
import { describeExpr } from './exprtext.mjs';
import {
  branchAndBound, evalEnclosure, boxEnv, CertifyError,
} from './certify.mjs';
import { DEFAULT_CERTIFY_BUDGET } from './space.mjs';
import { ESIR_VERSION } from './esir.mjs';
import { foldConstant } from './fold.mjs';
import { effectiveBudget, budgetMessage } from './budget.mjs';
import { analyzeProgramReuse, constraintReusePlan } from './constraint-reuse.mjs';
import { planForSearch } from './node-memo.mjs';
import { encodeAstPredicate, hc4Box, HC4_ROUNDS } from './hc4.mjs';
import { inAnyRefutedBox } from './cegis.mjs';

// ---------------------------------------------------------------------------
// Dimension sampling / enumeration
// ---------------------------------------------------------------------------

/**
 * The enumerated space as something you can *index*, not something you hold.
 *
 * `total` is the product of the per-dimension sample sizes, computed from those
 * sizes alone, and `configAt(i)` decodes the position without building any of
 * the other positions. The order is the one `enumerateSpace` has always
 * produced (the last dimension varies fastest), and the decoded object's keys
 * are inserted in dimension order, so `JSON.stringify` of a decoded
 * configuration is byte-identical to the enumerated one — the evidence record
 * and both engines depend on that.
 *
 * Why it matters: `subsample k` used to enumerate first and draw second, so its
 * memory was O(total) even though it evaluates k points. With 8 real dimensions
 * at resolution 16 the space holds ~7e9 configurations; no array of that size
 * exists, and none is needed.
 */
export function indexSpace(space, resolution = 16) {
  const values = space.dims.map((dim) => sampleDim(dim, resolution));
  const sizes = values.map((v) => v.length);
  const names = space.dims.map((d) => d.name);
  const total = sizes.reduce((a, b) => a * b, 1);
  if (!Number.isSafeInteger(total)) {
    // Beyond 2^53 a position is no longer an exact integer, so a "sampled
    // position" would silently mean a different configuration than the one
    // reported. Refusing is the only honest option; the native backend refuses
    // the same case (`checked_mul`).
    throw new RuntimeError(
      `design space '${space.name}' enumerates to ${total} configurations, more than 2^53 — ` +
      'positions would not be exactly representable; reduce the resolution or the dimension count',
    );
  }
  const strides = sizes.map((_, d) => sizes.slice(d + 1).reduce((a, b) => a * b, 1));
  const assertIndex = (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      throw new RuntimeError(`indexSpace: index ${index} is outside [0, ${total})`);
    }
  };
  const configAt = (index) => {
    assertIndex(index);
    // Decode from the last dimension backwards (it varies fastest), then
    // assign forward so the object's key order matches the enumerated one.
    const picked = new Array(names.length);
    let rem = index;
    for (let d = names.length - 1; d >= 0; d--) {
      const n = sizes[d];
      picked[d] = values[d][rem % n];
      rem = Math.floor(rem / n);
    }
    const cfg = {};
    for (let d = 0; d < names.length; d++) cfg[names[d]] = picked[d];
    return cfg;
  };
  // A projected mixed-radix key is unique for the selected sampled indices.
  // It avoids stringifying floating-point values (including signed zero).
  const keyAt = (index, dimensions) => {
    assertIndex(index);
    const selected = [...dimensions].sort((a, b) => a - b);
    let key = 0;
    let stride = 1;
    for (let j = selected.length - 1; j >= 0; j--) {
      const d = selected[j];
      const picked = Math.floor(index / strides[d]) % sizes[d];
      key += picked * stride;
      stride *= sizes[d];
    }
    return key;
  };
  return { total, sizes, names, strides, configAt, keyAt };
}

/** Every configuration, materialised. A wrapper over `indexSpace`, so the two
 * can never disagree about order or contents. */
export function enumerateSpace(space, resolution = 16) {
  const grid = indexSpace(space, resolution);
  return Array.from({ length: grid.total }, (_, i) => grid.configAt(i));
}

function sampleDim(dim, resolution) {
  // Enum and realization-layout dims store their variants explicitly. The
  // layout marker is semantic metadata for backends, not a different value type.
  if (dim.type && (dim.type.enum || dim.type.layout)) return dim.type.enum || dim.type.layout;
  // A dimension may carry a unit (`real<km>`), in which case its type is
  // `{ base, unit }`; the sampling itself is unchanged — bounds and step are in
  // that unit, which is why no factor appears here.
  const base = typeof dim.type === 'string' ? dim.type : (dim.type && dim.type.base);
  switch (base) {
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
 * The strategy a search declared, resolved from the AST when the caller did not
 * run the checker.
 *
 * `checkProgram` annotates `decl.strategy` after validating the name and the
 * sample count. Without that annotation the solver used to fall back to `grid`,
 * i.e. silently exhaustive — which on a seven-billion-point space is not a
 * fallback but an out-of-memory abort. An unchecked run now reads the name the
 * program actually wrote and refuses an unknown one, so "did you check first?"
 * can change *whether* a search runs, never *which* strategy it uses.
 */
export function strategyOf(decl) {
  if (decl.strategy && decl.strategy.name) return decl.strategy;
  const name = decl.strategyName || 'grid';
  if (name !== 'grid' && name !== 'subsample' && name !== 'certify') {
    throw new RuntimeError(`unknown search strategy '${name}'; available: grid, subsample, certify`);
  }
  if (name === 'certify') {
    if (!decl.strategyCount) {
      throw new RuntimeError("search strategy 'certify' needs a tolerance, e.g. 'strategy certify 0.01'");
    }
    const tol = foldConstant(decl.strategyCount);
    if (tol === null || !Number.isFinite(tol) || !(tol > 0)) {
      throw new RuntimeError(`search strategy 'certify': the tolerance must be a positive compile-time constant, got '${describeExpr(decl.strategyCount)}'`);
    }
    let budget = DEFAULT_CERTIFY_BUDGET;
    if (decl.strategyBudget) {
      const b = foldConstant(decl.strategyBudget);
      if (b === null || !Number.isInteger(b) || b < 1) {
        throw new RuntimeError(`search strategy 'certify': the box budget must be a positive integer, got '${describeExpr(decl.strategyBudget)}'`);
      }
      budget = b;
    }
    return { name, tolerance: tol, budget };
  }
  if (name === 'grid') {
    if (decl.strategyCount) throw new RuntimeError("search strategy 'grid' takes no sample count: it evaluates every enumerated point");
    return { name, k: null };
  }
  if (!decl.strategyCount) throw new RuntimeError(`search strategy '${name}' needs a sample count, e.g. 'strategy ${name} 64'`);
  const k = foldConstant(decl.strategyCount);
  if (k === null || !Number.isInteger(k) || k < 1) {
    throw new RuntimeError(`search strategy '${name}' needs a positive integer sample count, got '${describeExpr(decl.strategyCount)}'`);
  }
  return { name, k };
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

// Constant-fold a bounds/limit expression. `foldConstant` lives in
// src/fold.mjs (below both this module and the IR); the checker and the IR
// import it from there directly. ARCHITECTURE-v1 §5 violation 3 was this
// module re-exporting it, which made the search engine look like the home of
// a utility the IR owns — the re-export is gone, and
// `tests/layering.test.mjs` keeps it gone.

// ---------------------------------------------------------------------------
// Constraint checking
// ---------------------------------------------------------------------------

async function withEvaluationCategory(rt, category, evaluate) {
  if (!rt || !rt.evaluationStats) return evaluate();
  // A runtime counter is shared by all searches, but an async category is not:
  // candidate evidence is built with Promise.all. Async-local context keeps
  // each overlapping evaluation in its own category; a single mutable
  // `stats.category` can be restored by one candidate while another is still
  // evaluating and misattribute the remaining nodes.
  if (!rt.evaluationContext) rt.evaluationContext = new AsyncLocalStorage();
  return rt.evaluationContext.run(category, evaluate);
}

export async function isAdmissible(cfg, constraintNames, env, rt) {
  return withEvaluationCategory(rt, 'constraint', async () => {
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
  });
}

// ---------------------------------------------------------------------------
// Constraint-level incremental reuse (I2 slice 1)
// ---------------------------------------------------------------------------

function runtimeReuseAnalysis(rt) {
  if (rt.constraintReuse) return rt.constraintReuse;
  // solveEigenstate is also exported for embedders. Normally program.mjs has
  // already attached the analysis to the runtime; this fallback keeps that
  // entry point correct without reconstructing a second, different algorithm.
  const declarations = [
    ...rt.spaces.values(),
    ...rt.constraints.values(),
    ...rt.laws.values(),
    ...[...rt.fns.values()].map((fn) => fn.__decl || {
      kind: fn.kind === 'Task' ? 'Task' : 'Fn',
      name: fn.__esName,
      body: fn.body,
      contract: fn.__contract,
    }),
  ];
  return analyzeProgramReuse(declarations);
}

function emptyReuseStats() {
  return { enabled: false, hits: 0, misses: 0, evaluations: 0, constraints: {} };
}

async function evaluateCachedConstraint(plan, constraint, cfg, index, env, rt, grid, cache, stats) {
  return withEvaluationCategory(rt, 'constraint', async () => {
    const key = grid.keyAt(index, plan.readDims);
    let entries = cache.get(plan.name);
    if (!entries) {
      entries = new Map();
      cache.set(plan.name, entries);
    }
    const previous = entries.get(key);
    if (previous) {
      stats.hits += 1;
      stats.constraints[plan.name].hits += 1;
      return { ...previous, reused: true };
    }
    stats.misses += 1;
    stats.evaluations += 1;
    stats.constraints[plan.name].misses += 1;
    stats.constraints[plan.name].evaluations += 1;
    const checks = [];
    const e = { cfg, ...env };
    for (const expr of constraint.body) {
      const value = await evalExpr(expr, e, rt.services, rt);
      const satisfied = truthy(value);
      checks.push({ check: describeExpr(expr), satisfied });
      if (!satisfied) break;
    }
    const entry = { checks, allSatisfied: checks.every((check) => check.satisfied) };
    entries.set(key, entry);
    return { ...entry, reused: false };
  });
}

// ---------------------------------------------------------------------------
// Objective evaluation
// ---------------------------------------------------------------------------

export async function evaluateObjective(cfg, objective, env, rt) {
  return withEvaluationCategory(rt, 'objective', async () => {
    const e = { cfg, ...env };
    return Number(await evalExpr(objective.expr, e, rt.services, rt));
  });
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
  const from = (c) => {
    if (!c) return null;
    const base = { name: c.name, unit: c.unit, calibration: c.calibration };
    // I5: a calibrated model's provenance rides in the evidence record, in
    // the same key order the backends emit from the IR.
    if (c.calibration !== 'none') {
      base.measuredOn = c.measuredOn;
      base.method = c.method;
      base.samples = c.samples;
      base.uncertainty = c.uncertainty;
    }
    return base;
  };
  if (decl.cost) return from(decl.cost);
  if (!decl.costName) return null;
  return from(rt.costs && rt.costs.get(decl.costName));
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
// Certified search (strategy certify)
// ---------------------------------------------------------------------------

/**
 * Bisections per dimension when constraints narrow a box (src/certify.mjs).
 *
 * Six is a budget, not a depth: each round costs two refutation checks and can
 * only discard a half the constraints have already disproved, so a larger number
 * narrows further at a linear cost in enclosure work. The emitted backend uses
 * the same constant, because a different one would give a different box, hence a
 * different certificate.
 */
const NARROW_ROUNDS = 6;

/**
 * Run branch and bound for `strategy certify` and return the incumbent plus the
 * proof status (ESIR-v0.2 §1.13).
 *
 * The two halves of the contract are deliberately separate functions: the
 * *sampling* half evaluates the program exactly (so an incumbent is a point the
 * interpreter really ran), the *enclosure* half never runs the program at all
 * (so a proof is a statement about the whole box, not about sampled points).
 * Conflating them is how a search ends up reporting a number no execution
 * produced.
 */
async function runCertified(space, decl, objectives, env, rt, strategy, options = {}) {
  const dims = space.dims;
  // The checker rejects this combination on the normal command path. Keep the
  // same fail-closed rule for library callers that evaluate an unchecked AST:
  // otherwise branch-and-bound would silently certify a representation tag as
  // though it were an interval coordinate.
  const layout = dims.find((d) => d.kind === 'layout' || d.type?.layout || d._type?.layout);
  if (layout) {
    throw new CertifyError(
      `search over space '${space.name}' uses 'certify': layout dimension '${layout.name}' is a representation choice, not an enclosure coordinate; use strategy grid or subsample`,
    );
  }
  const objective = objectives[0];
  const constraintNames = decl.subjectTo || [];

  // Enum variants are values in constraints (`cfg.kind == fast`), and an
  // enclosure needs them too, as one-element variant sets.
  const literals = new Map();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') literals.set(k, { t: 'enum', v: new Set([v]) });
  }
  const withLiterals = (map) => {
    const e = new Map(literals);
    for (const [k, v] of map) e.set(k, v);
    if (env.profile) e.set('profile', env.profile);
    return e;
  };

  const encloseObjective = (map) => {
    const v = evalEnclosure(objective.expr, withLiterals(map));
    if (v.t !== 'iv') {
      throw new CertifyError(`search strategy 'certify': objective '${objectiveName(objective, 0)}' does not enclose to a number`);
    }
    return v.v;
  };

  // A constraint is refuted only when one of its body lines is *definitely*
  // false over the whole box. `unknown` keeps the box alive: an enclosure that
  // cannot decide is not evidence against feasibility.
  const refutable = (box) => {
    const map = boxEnv(dims, box);
    for (const name of constraintNames) {
      const c = rt.constraints.get(name);
      if (!c) continue;
      for (const line of c.body) {
        const v = evalEnclosure(line, withLiterals(map));
        if (v.t === 'bool' && v.v === false) return true;
      }
    }
    return false;
  };

  // Constraint propagation narrows a box before anything is sampled in it
  // (src/certify.mjs narrowBox). With no constraint line there is nothing to
  // narrow against, and the loop would spend enclosure work to learn nothing —
  // the emitted backend makes the same decision from the same data, so the
  // certificate stays identical.
  const constraintLines = constraintNames.reduce(
    (n, name) => n + ((rt.constraints.get(name) || { body: [] }).body || []).length, 0);

  // HC4 is an optimization over a deliberately small arithmetic subset.  A
  // predicate outside that subset is omitted here, not approximated: the
  // forward refutation and bisection passes below still cover it.
  // Which constraints have an *inverse rule* and which narrow by bisection only
  // (docs/ESIR-v0.2.md §1.48). This is a static property of the predicate, not a
  // count of how often a rule fired: a constraint whose every line falls outside
  // the HC4 subset is enumerated here as `bisection_only`, in both compiled
  // backends, from their own copy of the same encoder.
  // The profile is a compile-time constant record (docs/ESIR-v0.2.md §1.50), so
  // the encoder is handed its values and sees `profile.alpha * ...` as
  // `0.5 * ...`: the inverse rules then apply to a constraint written in terms of
  // the profile, which is what makes the certificate the same one a program with
  // the literal would carry.
  const profileMap = env.profile ? new Map(Object.entries(env.profile)) : null;
  const encodableByConstraint = constraintNames.map((name) => (rt.constraints.get(name)?.body || [])
    .map((line) => encodeAstPredicate(line, dims, profileMap))
    .filter(Boolean));
  const narrowing = constraintNames.map((name, i) => ({
    constraint: name,
    method: encodableByConstraint[i].length > 0 ? 'inverse_rules' : 'bisection_only',
  }));
  const hc4Predicates = encodableByConstraint.flat();
  const hc4 = hc4Predicates.length > 0
    ? (box) => hc4Box(box, hc4Predicates, dims, HC4_ROUNDS)
    : null;

  const outcome = await branchAndBound(dims, {
    tolerance: strategy.tolerance,
    budget: strategy.budget,
    maximize: objective.dir === 'maximize',
    feasible: (cfg) => isAdmissible(cfg, constraintNames, env, rt),
    value: (cfg) => evaluateObjective(cfg, objective, env, rt),
    enclose: encloseObjective,
    refutable,
    narrowRounds: constraintLines > 0 ? NARROW_ROUNDS : 0,
    hc4,
    // A measured negative result, kept reachable so it stays measured: the axis
    // rule is the widest coordinate unless a caller asks for `bound`
    // (docs/ESIR-v0.2.md §1.66). Nothing in the CLI or either backend sets it.
    splitRule: options.certifySplit ?? 'width',
  });

  // `narrowing` sits directly after `revised` in the record — the two counters
  // are the two passes, and the list says which pass each constraint gets. The
  // three engines agree on key order, so the object is built in order rather
  // than spread and appended.
  const certified = {};
  for (const [key, value] of Object.entries(outcome.certified)) {
    // A certificate with no incumbent has no finite gap, and the record is a JSON
    // artifact: `JSON.stringify` writes a non-finite number as `null`, so the
    // object carries `null` too (docs/ESIR-v0.2.md §1.52). Leaving `Infinity` in
    // memory made the record disagree with its own text, which is exactly what the
    // native backends print.
    certified[key] = key === 'gap' && !Number.isFinite(value) ? null : value;
    if (key === 'revised') certified.narrowing = narrowing;
  }
  return {
    incumbent: outcome.incumbent
      ? { cfg: outcome.incumbent.cfg, value: outcome.incumbent.value }
      : null,
    certified: {
      ...certified,
      objective: objectiveName(objective, 0),
      direction: objective.dir,
      // The claim, in one sentence, so the report cannot be read as stronger
      // than it is. See docs/ESIR-v0.2.md §1.13 for the non-claims.
      claim: claimText(objective, outcome),
    },
  };
}

function claimText(objective, outcome) {
  const { status, gap, tolerance } = outcome.certified;
  const dir = objective.dir === 'maximize' ? 'larger' : 'smaller';
  if (status === 'certified_optimal') {
    return `no configuration in the space is ${dir} than the reported value by more than the ${tolerance} tolerance`;
  }
  if (status === 'certified_gap') {
    return `no configuration in the space is ${dir} than the reported value by more than ${gap} (proven bound, budget exhausted before the ${tolerance} tolerance)`;
  }
  if (status === 'proven_infeasible') {
    return 'the constraints admit no configuration anywhere in the space';
  }
  return 'no configuration satisfying the constraints was found, and the budget ran out before infeasibility was proven';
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

  // 1. Build an *indexable* view of the design space, then decide which points
  //    this strategy actually evaluates. `total` is always the size of the
  //    enumerated space; `considered` is what the strategy looked at, and the
  //    two differ exactly when the strategy is not exhaustive.
  //
  //    The view decodes a configuration from its position, so nothing of size
  //    `total` is allocated: `subsample k` is O(k) in memory, and a space too
  //    large to enumerate can still be sampled.
  const strategy = strategyOf(decl);

  // Collect enum variant names so constraints can reference them as literals
  // (e.g. `cfg.kind == fast`).
  const env = {};
  for (const dim of space.dims) {
    if (dim.type && dim.type.enum) {
      for (const v of dim.type.enum) env[v] = v;
    }
  }
  if (profileValues) env.profile = profileValues;

  // I2 slice 2 (src/node-memo.mjs): a search is the scope in which a pure,
  // scalar subexpression has one value per assignment of the configuration
  // fields it reads, so it can be computed once and reused by every
  // configuration that agrees on those fields. `begin` resets the cache: a new
  // search may name different fields, so a cache carried over would key on
  // names that mean something else.
  //
  // No try/finally: a search that throws (an exhausted budget) aborts the run,
  // and the memo is inert outside a search anyway — `evalExpr` only consults it
  // when the environment carries `cfg`, and only for nodes this plan chose.
  // Every search calls `begin` again, which clears the cache and the counters.
  rt.nodeMemo.begin(options.nodeMemo !== false ? planForSearch(decl, rt, space) : null);

  let grid = null;
  let consideredCount = 0;
  const admissible = [];
  const scored = [];
  let guarantee = null;
  let sample = null;
  let certified = null;
  let narrowing = null;
  let reuseStats = emptyReuseStats();

  if (strategy.name === 'certify' && options.excludeBoxes && options.excludeBoxes.length > 0) {
    // CEGIS narrowing (src/cegis.mjs) is exclusion of sampled configurations;
    // a certified search evaluates no configurations to exclude — it prunes
    // boxes by enclosure instead. Accepting the option silently would claim
    // a narrowing that never happened.
    throw new RuntimeError(
      'cegis narrowing (options.excludeBoxes) is not applied to certify searches: certify prunes boxes internally (src/certify.mjs)',
    );
  }
  if (strategy.name === 'certify') {
    // ---------------------------------------------------------------- certify
    // Branch and bound over interval enclosures (src/certify.mjs). The
    // difference from every other strategy is what happens to the points
    // nobody evaluated: here they are *bounded*, and the search reports the
    // bound instead of silently ranking a sample.
    const outcome = await runCertified(space, decl, objectives, env, rt, strategy, options);
    certified = outcome.certified;
    guarantee = {
      certified_optimal: 'certified_optimal_within_tolerance',
      proven_infeasible: 'proven_infeasible_over_the_whole_space',
      no_feasible_point_found: 'no_feasible_point_found',
    }[outcome.certified.status] || 'certified_gap';
    sample = { tolerance: strategy.tolerance, budget: strategy.budget };
    // `total` is not a count for a possibly-continuous space, and inventing one
    // would be exactly the kind of claim this strategy exists to stop.
    consideredCount = outcome.certified.evaluated;
    if (outcome.incumbent) {
      admissible.push({ cfg: outcome.incumbent.cfg, index: 0 });
      scored.push({ cfg: outcome.incumbent.cfg, values: [outcome.incumbent.value], index: 0 });
    }
  } else {
    // 1. Build an *indexable* view of the design space, then decide which
    //    points this strategy actually evaluates. `total` is always the size of
    //    the enumerated space; `considered` is what the strategy looked at, and
    //    the two differ exactly when the strategy is not exhaustive.
    //
    //    The view decodes a configuration from its position, so nothing of size
    //    `total` is allocated: `subsample k` is O(k) in memory, and a space too
    //    large to enumerate can still be sampled.
    grid = indexSpace(space, resolution);
    const sampleIndices = strategy.name === 'subsample' ? subsampleIndices(grid.total, strategy.k) : null;
    consideredCount = sampleIndices ? sampleIndices.length : grid.total;

    // A `budget` bounds how many configurations this *program* may evaluate,
    // across every search, and both engines count in the same loop order. The
    // counter increments before evaluation, so with a limit of N exactly N
    // configurations are evaluated and the (N+1)-th is where the error names
    // itself. src/codegen/rust.mjs emits the identical check and sentence.
    const budget = effectiveBudget(rt && rt.budgets);

    // CEGIS narrowing (F5 spike, src/cegis.mjs): refuted boxes from
    // discharge are excluded before evaluation. A skipped configuration is
    // not evaluated, spends no budget, and is counted in the evidence
    // record's `narrowing` — exclusion preserves the admissible set by the
    // soundness of the refutation, and `considered` then reports the
    // configurations actually evaluated.
    const excludeBoxes = options.excludeBoxes && options.excludeBoxes.length > 0
      ? options.excludeBoxes : null;
    let evaluatedCount = 0;
    if (excludeBoxes) {
      narrowing = {
        refutedBoxes: excludeBoxes.length,
        skippedConfigurations: 0,
        boxes: excludeBoxes,
      };
    }

    // I2 slice 1: each search owns a separate cache for each pure constraint.
    // Keys contain only the sampled indices of that constraint's transitive
    // cfg read-set; profile constants are part of the search-local namespace.
    // If any dependency is effectful or unknown, retain the original path.
    const cachePlan = options.constraintReuse !== false
      ? constraintReusePlan(decl, space, runtimeReuseAnalysis(rt))
      : null;
    const hasConstraintCache = Boolean(cachePlan?.some((plan) => plan.cacheable));
    const constraintCache = hasConstraintCache ? new Map() : null;
    const constraintPlanByName = hasConstraintCache
      ? new Map(cachePlan.map((plan) => [plan.name, plan]))
      : null;
    if (hasConstraintCache) {
      reuseStats = { enabled: true, hits: 0, misses: 0, evaluations: 0, constraints: {} };
      for (const plan of cachePlan) {
        reuseStats.constraints[plan.name] = { hits: 0, misses: 0, evaluations: 0 };
      }
    }

    // 2. filter by constraints -> admissible set (with enumeration indices, so
    //    diagnostics can name the exact configuration that failed)
    for (let pos = 0; pos < consideredCount; pos++) {
      // `index` is always the position in the *enumerated space*, not in the
      // sample, so diagnostics name the configuration rather than the draw.
      const i = sampleIndices ? sampleIndices[pos] : pos;
      const cfg = grid.configAt(i);
      if (excludeBoxes && inAnyRefutedBox(cfg, excludeBoxes)) {
        narrowing.skippedConfigurations += 1;
        continue;
      }
      evaluatedCount += 1;
      if (budget) {
        rt.budgetUsed = (rt.budgetUsed || 0) + 1;
        if (rt.budgetUsed > budget.limit) {
          const e = new RuntimeError(budgetMessage(budget.name, budget.limit, rt.budgetUsed));
          // An exhausted budget ends the run, in this engine and in the
          // compiled one: continuing would only re-report the same crossing
          // from every later search, and the native backend exits at the first.
          e.budget = true;
          throw e;
        }
      }
      let constraintResults = null;
      let admissibleCfg = false;
      if (hasConstraintCache) {
        constraintResults = [];
        admissibleCfg = true;
        for (const name of decl.subjectTo || []) {
          const plan = constraintPlanByName.get(name);
          if (!plan.cacheable) {
            // Keep the original path for effectful/unknown dependencies. Its
            // evidence pass will evaluate this constraint again as before.
            constraintResults.push(null);
            if (!await isAdmissible(cfg, [plan.name], env, rt)) {
              admissibleCfg = false;
              break;
            }
            continue;
          }
          const constraint = rt.constraints.get(plan.name);
          const result = await evaluateCachedConstraint(
            plan, constraint, cfg, i, env, rt, grid, constraintCache, reuseStats,
          );
          constraintResults.push({
            constraint: plan.name,
            origin: constraint.kind === 'Law' ? 'law' : 'constraint',
            checks: result.checks,
            allSatisfied: result.allSatisfied,
            reused: result.reused,
            evidenceKind: 'runtime_check',
          });
          if (!result.allSatisfied) {
            admissibleCfg = false;
            break;
          }
        }
      } else {
        admissibleCfg = await isAdmissible(cfg, decl.subjectTo, env, rt);
      }
      if (admissibleCfg) admissible.push({ cfg, index: i, constraintResults });
    }

    if (excludeBoxes) consideredCount = evaluatedCount;

    // 3. compute objective values (vector per configuration)
    for (const a of admissible) {
      const values = objectives.length > 0
        ? await evaluateObjectives(a.cfg, objectives, env, rt)
        : [];
      scored.push({ cfg: a.cfg, values, index: a.index, constraintResults: a.constraintResults });
    }

    // S-1 (§8): name the strategy and the guarantee it actually provides.
    // `grid` evaluates the whole enumerated space: optimal over it.
    // `subsample` evaluates k points: best of those k, and no claim beyond.
    guarantee = strategy.name === 'subsample' ? 'best_of_k_sampled_points' : 'optimal_over_sampled_points';
    sample = strategy.name === 'subsample' ? { k: strategy.k } : null;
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
      { total: grid ? grid.total : null, considered: consideredCount, admissible: admissible.length, strategy, reuse: reuseStats }),
    // Epistemic classification (ESIR v0.2): a constraint predicate that
    // returned true here is a runtime result for this run. Never "proven".
    classification: Object.fromEntries((decl.subjectTo || []).map((n) => [n, 'runtime_check'])),
  })));

  // I2 slice 2: read the counters before the memo is disarmed for this search.
  const nodeReuse = rt.nodeMemo.report();
  rt.nodeMemo.end();

  return {
    space: decl.space,
    profile: decl.profile || null,
    mode: decl.mode,
    // `grid`/`subsample` enumerate a finite space, so `total` is its size.
    // `certify` bounds a space that may be continuous: there is no count, and
    // the certification block says what is known instead.
    total: grid ? grid.total : null,
    considered: consideredCount,
    admissible: admissible.length,
    returned: eigenstates.length,
    // S-1 (§8): name the strategy and the guarantee it actually provides.
    // `grid` evaluates the whole enumerated space: optimal over it.
    // `subsample` evaluates k points: best of those k, and no claim beyond.
    // `certify` proves a bound over the *whole* space, or reports the proven
    // gap when its budget runs out (src/certify.mjs).
    strategy: strategy.name,
    guarantee,
    sample,
    certified,
    reuse: reuseStats,
    // I2 slice 2: subexpression reuse. Separate from `reuse` (which is the
    // constraint-level cache of slice 1) because the two are different
    // questions: `reuse` says a whole predicate was not re-evaluated, this says
    // a shared subtree inside a predicate or objective was not.
    nodeReuse,
    // CEGIS narrowing (F5): null unless refuted boxes were applied to this
    // search; the boxes themselves are recorded so the exclusion is auditable
    // against the law that refuted them. Absent from the native record —
    // narrowing is an interpreter-side search option, not program semantics.
    narrowing,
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
    // Declaration lineage (ESIR-v0.2 §1.15): what this result is a function of.
    // `key` is the digest `solve --cache` stores the result under, `closure` is
    // every declaration in it with its own digest. The native backend bakes in
    // the identical block, so the two records stay comparable byte for byte.
    lineage: options.lineage ?? null,
    eigenstates,
  };
}

// Evidence record for one returned candidate.
//
// `constraint_results` — not `proofs`. A boolean predicate that returned true
// on the sampled configuration is a *result for this run*: not a proof, not
// an independent measurement, and not a statement about unsampled points.
// The field was renamed in H0 because the old name asserted an epistemic
// status the engine does not establish (see docs/ESIR-v0.2.md).
async function buildEvidence(e, decl, objectives, rt, env, index, counts) {
  // Cached entries are the exact filtering evidence. A null entry belongs to
  // an effectful/unknown constraint, which deliberately follows the original
  // evidence re-evaluation path so its observable behavior is unchanged.
  const constraintResults = [];
  const names = decl.subjectTo || [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const cached = e.constraintResults?.[i];
    if (cached) {
      constraintResults.push(cached);
      continue;
    }
    const c = rt.constraints.get(name);
    if (!c) continue;
    const ce = { cfg: e.cfg, ...env };
    const checks = await withEvaluationCategory(rt, 'evidence', () => Promise.all(c.body.map(async (expr) => {
      const v = await evalExpr(expr, ce, rt.services, rt);
      return { check: describeExpr(expr), satisfied: truthy(v) };
    })));
    constraintResults.push({
      constraint: name,
      // A law is a named predicate too, and the evidence must not read as if a
      // `constraint` declaration had been checked. `origin` says which one the
      // author wrote; the record below is otherwise identical because the
      // engine's obligation is.
      origin: c.kind === 'Law' ? 'law' : 'constraint',
      checks,
      allSatisfied: checks.every((r) => r.satisfied),
      reused: false,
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
    reuse: counts.reuse || emptyReuseStats(),
    granularity: decl.evidence,
  };
}

