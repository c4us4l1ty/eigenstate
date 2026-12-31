// I2 slice 2 — subexpression memoization for design-space search.
//
// Slice 1 (`src/constraint-reuse.mjs`) caches one thing: a whole constraint
// predicate, keyed by the configuration fields that predicate transitively
// reads. That is a good unit and a coarse one — it cannot help an *objective*
// (which is not re-evaluated for the same configuration), and it cannot help a
// subexpression shared between an objective and a constraint, or between two
// objectives of a pareto search.
//
// This module memoizes one level down: an expression *subtree*. A subtree whose
// free `cfg` reads are `D` has one value per assignment of `D`, so every
// configuration that agrees on `D` can reuse it. For `cfg.t * cfg.t * cfg.t`
// over a grid of (t, w), that is 17 evaluations instead of 289; a constraint
// that names the same product then reuses the objective's value.
//
// Two rules make this safe rather than clever:
//
//   1. **A subtree is eligible only if it is pure.** `replay`, a service-method
//      call and any kind this module does not walk are barriers: nothing
//      containing one is memoized. A `Call` is decided per callee — cacheable
//      only when the callee is a user function the purity fixed point proves
//      pure (`analyzeFunctionPurity`, the same analysis slice 1 trusts) or a
//      value-returning builtin. An unknown callee is a barrier, never a guess:
//      a memo that assumes "probably pure" is how a cache becomes a
//      correctness bug.
//   2. **Only scalar values are cached.** A record or array value is an object
//      in the interpreter; handing the same object to two configurations would
//      alias them. Scalars (int, real, bool, string, enum variant) are values
//      the language copies, so reuse is invisible. This is decided from the
//      *value* at store time rather than from a static type: a plan is built
//      from whatever AST the caller has, and `evaluateProgram` can be driven
//      without the checker, so a syntactic type may simply not be there.
//
// The counter that measures the result is the one that already exists:
// `evaluateProgram(ast, { countEvaluatedNodes: true })` counts actual
// `evalExpr` entries, and a cache hit never reaches `evalExpr` — so the number
// is work done, not work skipped (`tests/node_memo.test.mjs`).
//
// The measured outcome is a negative one worth keeping: over the twelve
// Crucible corpus workloads and the canonical controls the median reduction is
// 1.00x, because a real cost model reads every design variable and its subterms
// therefore differ in every configuration. The reuse that exists in real
// searches is mostly *within* one configuration (Pareto thermal: 1.71x). See
// `bench/node_memo.mjs` and ARCHITECTURE-v1 §8.
import { analyzeFunctionPurity } from './constraint-reuse.mjs';
import { BUILTIN_NAMES } from './esir-expr.mjs';

/** Expression kinds this module is willing to walk. Unknown kinds are barriers. */
const WALKABLE = new Set([
  'Number', 'String', 'Bool', 'Ident', 'Unary', 'Binary', 'Field', 'Cast',
  'Convert', 'Index',
]);

/**
 * Kinds that make the enclosing subtree ineligible (impure or opaque).
 * `Call` is decided separately, because a call to a *pure* function is a pure
 * subtree — that is the whole difference between an optimizer that works on
 * real programs and one that only works on arithmetic.
 */
const BARRIER = new Set(['Replay', 'Range']);

/** Builtins that are values of their arguments. `print`/`push` are not. */
const IMPURE_BUILTINS = new Set(['print', 'push']);

function childNodes(node) {
  switch (node.kind) {
    case 'Unary': return [node.operand];
    case 'Binary': return [node.left, node.right];
    case 'Field': return [node.object];
    case 'Cast': return [node.expr];
    case 'Convert': return [node.expr];
    case 'Index': return [node.object, node.index];
    case 'Call': return [node.callee, ...(node.args || [])];
    default: return [];
  }
}

/**
 * A structural key for one node, ignoring anything starting with `_` (the
 * checker's annotations). Two nodes with the same key are the same expression
 * written twice, which is the only way a subtree that reads *every* dimension
 * can still be reused: not across configurations, but within one.
 *
 * Results are cached per node, so a plan costs one pass over the search's
 * expressions rather than one pass per candidate subtree — the difference
 * between a planner that is invisible in a profile and one that is quadratic in
 * the size of a workload's objective.
 */
function shapeOfFactory() {
  const cache = new Map();
  const shapeOf = (value) => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    const cached = cache.get(value);
    if (cached !== undefined) return cached;
    let out;
    if (Array.isArray(value)) {
      out = `[${value.map(shapeOf).join(',')}]`;
    } else {
      const parts = [];
      for (const key of Object.keys(value).sort()) {
        if (key.startsWith('_')) continue;
        parts.push(`${key}=${shapeOf(value[key])}`);
      }
      out = `${value.kind || ''}{${parts.join(',')}}`;
    }
    cache.set(value, out);
    return out;
  };
  return shapeOf;
}

/**
 * Plan memoization for one search: which subtrees are eligible, and on which
 * configuration fields each one depends.
 *
 * `functions` is `analyzeFunctionPurity(...)` from `src/constraint-reuse.mjs`:
 * a call site is a barrier unless the callee is a pure user function or a pure
 * builtin. `dimensionCount` is how many configuration fields the space has; a
 * subtree that reads all of them can only be reused *within* one configuration,
 * so it is planned only when the same expression appears more than once among
 * the search's objectives and constraints.
 *
 * Returns `{ eligible: Map<node, string[]>, stats, minSize }`. `eligible` maps
 * an AST node to its sorted dependency list; the memo class turns a node plus a
 * configuration into a key.
 */
export function planNodeMemo({
  objectives = [], constraints = [], functions = new Map(),
  dimensionCount = Infinity, minSize = 4,
} = {}) {
  const eligible = new Map();
  const stats = {
    visited: 0, eligible: 0, barriers: 0, tooSmall: 0, reusedWithinConfig: 0, noDependencySubset: 0,
  };
  const candidates = [];
  const shape = shapeOfFactory();
  const callPurity = (name) => {
    // A user function answers for itself: `analyzeFunctionPurity` already took
    // the transitive fixed point. Everything else must be a builtin that
    // returns a value; an unknown callee is *not* assumed pure, because a memo
    // that guesses "probably pure" is how a cache becomes a correctness bug.
    const facts = functions.get(name);
    if (facts) return facts.pure === true;
    return BUILTIN_NAMES.has(name) && !IMPURE_BUILTINS.has(name);
  };

  const visit = (node) => {
    if (!node || typeof node !== 'object') return { deps: new Set(), size: 0, barrier: false };
    stats.visited += 1;
    const deps = new Set();
    let size = 1;
    let barrier = false;
    const kind = node.kind;

    if (kind === 'Call') {
      const callee = node.callee;
      const pure = callee && callee.kind === 'Ident' && callPurity(callee.name);
      const argResults = [];
      for (const arg of node.args || []) argResults.push(visit(arg));
      for (const sub of argResults) {
        for (const d of sub.deps) deps.add(d);
        size += sub.size;
        if (sub.barrier) barrier = true;
      }
      if (pure) {
        // A pure callee can still read a configuration field directly; carry
        // those reads up so the caller's key includes them.
        const facts = functions.get(callee.name);
        for (const field of facts?.cfgReads || []) deps.add(field);
      } else {
        barrier = true;
      }
      if (barrier) { stats.barriers += 1; return { deps, size, barrier: true }; }
    } else if (BARRIER.has(kind) || !WALKABLE.has(kind)) {
      // Visit the children anyway: `f(cfg.x * cfg.x)` must still let the
      // argument be memoized even though the call itself is not.
      for (const child of childNodes(node)) {
        const sub = visit(child);
        for (const d of sub.deps) deps.add(d);
        size += sub.size;
      }
      stats.barriers += 1;
      return { deps, size, barrier: true };
    } else {
      // `cfg.<field>` is the dependency this whole module is about.
      if (kind === 'Field' && node.object && node.object.kind === 'Ident' && node.object.name === 'cfg') {
        deps.add(node.field);
      }
      for (const child of childNodes(node)) {
        if (kind === 'Field' && node.object === child && child.kind === 'Ident' && child.name === 'cfg') continue;
        const sub = visit(child);
        for (const d of sub.deps) deps.add(d);
        size += sub.size;
        if (sub.barrier) barrier = true;
      }
      if (barrier) { stats.barriers += 1; return { deps, size, barrier: true }; }
    }

    if (size < minSize) { stats.tooSmall += 1; return { deps, size, barrier: false }; }
    candidates.push({ node, deps, size });
    return { deps, size, barrier: false };
  };

  for (const objective of objectives) visit(objective.expr ?? objective);
  for (const constraint of constraints) for (const expr of constraint.body || []) visit(expr);

  // Reuse needs either a dependency set smaller than the space — one value per
  // assignment of *some* fields, reused by every configuration that agrees on
  // them — or the same expression written a second time in this search, which
  // is the only reuse available to a subterm that reads every field (it still
  // pays off within one configuration, and whenever a configuration is
  // re-examined for evidence).
  //
  // Structurally identical subtrees share one cache slot, so writing
  // `cfg.t * cfg.t` in two objectives is one cache with two readers rather than
  // two caches that each miss. Equal shape implies equal dependency sets (the
  // shape contains the field names), so the slot's key is the same question for
  // both nodes.
  const byShape = new Map();
  for (const candidate of candidates) {
    if (candidate.deps.size < dimensionCount) {
      eligible.set(candidate.node, { deps: [...candidate.deps].sort(), slot: {} });
      stats.eligible += 1;
    } else {
      candidate.shape = shape(candidate.node);
      const group = byShape.get(candidate.shape);
      if (group) group.push(candidate);
      else byShape.set(candidate.shape, [candidate]);
    }
  }
  for (const group of byShape.values()) {
    if (group.length < 2) {
      stats.noDependencySubset += group.length;
      continue;
    }
    const slot = {};
    for (const candidate of group) {
      eligible.set(candidate.node, { deps: [...candidate.deps].sort(), slot });
      stats.eligible += 1;
      stats.reusedWithinConfig += 1;
    }
  }

  return { eligible, stats, minSize };
}

/** A stable key for one configuration's values on one dependency list. */
function keyOf(deps, cfg) {
  if (deps.length === 0) return '';
  let key = '';
  for (const dep of deps) {
    const value = cfg[dep];
    // Type-tagged so `1` and `"1"` cannot collide. Fields have one type per
    // space, so this is belt and braces — but a cache key that relies on that
    // staying true is a key that breaks when the type system grows.
    key += typeof value === 'number' ? `n${value}` : typeof value === 'boolean' ? `b${value}` : `s${value}`;
    key += '\u0001';
  }
  return key;
}

/**
 * The memo itself: a cache per eligible node, live for one search.
 *
 * `begin(plan, { space })` starts a search's cache (a new space has different
 * fields, so a stale cache would key on names that mean something else),
 * `end()` stops it. Outside a search the object is inert, so `evalExpr` pays one
 * property read per node.
 */
export class NodeMemo {
  constructor() {
    this.active = false;
    this.plan = null;
    this.caches = new Map();     // slot -> Map<key, value>
    this.stats = { enabled: false, eligible: 0, hits: 0, misses: 0 };
  }

  begin(plan) {
    if (!plan || plan.eligible.size === 0) {
      this.active = false;
      this.plan = null;
      this.stats = { enabled: false, eligible: 0, hits: 0, misses: 0 };
      return;
    }
    this.active = true;
    this.plan = plan;
    this.caches = new Map();
    this.stats = { enabled: true, eligible: plan.eligible.size, hits: 0, misses: 0 };
  }

  end() {
    this.active = false;
    this.plan = null;
    this.caches = new Map();
  }

  /** Is this node one the plan chose? (Cheap: one Map lookup.) */
  tracking(node) {
    return this.active && this.plan.eligible.has(node);
  }

  /** The cached value, or the sentinel `undefined` when there is no entry. */
  get(node, cfg) {
    const entry = this.plan.eligible.get(node);
    const cache = this.caches.get(entry.slot);
    if (!cache) return undefined;
    const found = cache.get(keyOf(entry.deps, cfg));
    if (found !== undefined) {
      this.stats.hits += 1;
      return found;
    }
    return undefined;
  }

  /**
   * Store one evaluation. Called only on a miss.
   *
   * An object value (a record, an array) is *not* stored: the interpreter
   * represents those as JS objects, so a second configuration holding the same
   * object could observe a write through the first. Scalars are copied by the
   * language's own semantics, so caching them cannot be observed at all.
   */
  set(node, cfg, value) {
    if (value !== null && typeof value === 'object') return;
    const entry = this.plan.eligible.get(node);
    let cache = this.caches.get(entry.slot);
    if (!cache) { cache = new Map(); this.caches.set(entry.slot, cache); }
    cache.set(keyOf(entry.deps, cfg), value);
    this.stats.misses += 1;
  }

  /** The evidence record: what was eligible, and what was actually reused. */
  report() {
    const { enabled, eligible, hits, misses } = this.stats;
    return {
      enabled,
      eligible,
      hits,
      misses,
      // A miss is an evaluation; a hit is one that did not happen. Stated so a
      // reader does not have to infer it from the two numbers.
      evaluations: misses,
      minSize: this.plan ? this.plan.minSize : null,
    };
  }
}

/**
 * Build a plan for a search declaration and its resolved constraints.
 *
 * `constraints` are runtime constraint declarations (`{ name, body }`), which is
 * what `rt.constraints` holds; a name the search does not subject itself to is
 * still worth planning, because an objective and a constraint can share a
 * subtree and both are evaluated per configuration.
 */
export function planForSearch(decl, rt, space) {
  const constraints = [];
  for (const c of rt.constraints.values()) constraints.push(c);
  for (const law of rt.laws ? rt.laws.values() : []) constraints.push(law);
  const objectives = (decl.objectives || []).map((o) => ({ expr: o.expr }));
  return planNodeMemo({
    objectives,
    constraints,
    functions: rt.functionPurity || analyzeFunctionPurity([]),
    dimensionCount: space?.dims?.length ?? Infinity,
  });
}
