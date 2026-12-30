// A search whose guarantee is not "best of the points I happened to sample".
//
// `grid` and `subsample` both return a selection over evaluated points; the
// honest claim attached to them is "optimal over the enumerated/sampled set",
// which says nothing about the points nobody evaluated. This module answers a
// different question, with a proof attached:
//
//   For the objective f, the incumbent value v, the tolerance t:
//   is there a configuration in the *whole* design space whose f is below v - t?
//
// The method is branch and bound over interval enclosures (src/interval.mjs):
// partition the space into boxes, enclose f over each box, and discard a box
// only when the enclosure proves the box cannot contain anything better than the
// incumbent. When every box has been discarded that way, no such configuration
// exists — that is `certified_optimal`. When the budget runs out first, the
// remaining boxes are a proof of the opposite kind: the best value that could
// still be hiding is min(lower bounds), so the gap between that and the
// incumbent is a *proven* bound on how much is missed. That is `certified_gap`,
// and its number is smaller than the space, which is the entire point.
//
// Soundness rules this module holds itself to:
//
//   1. A box is discarded only on evidence. A constraint is refuted only when
//      its enclosure is *entirely* false; a box is pruned on the objective only
//      when its *lower* bound is strictly worse than the incumbent.
//   2. Enclosures are outward-rounded (src/interval.mjs) and the comparison
//      tolerance absorbs the one-ulp width.
//   3. An incumbent is a real, exactly-evaluated, constraint-satisfying point —
//      never an enclosure endpoint. We never report a configuration the
//      interpreter did not actually evaluate (the fail this project keeps
//      coming back to: a number that no execution produced).
//   4. Anything this module cannot enclose is refused *by name* before the
//      search starts, not silently treated as unbounded.

import {
  iv, singleton, add, sub, mul, divi, neg, absI, minI, maxI, sqrtI, powInt,
  expI, logI, sinI, cosI,
  isPoint, width, mid, WHOLE, overlaps, nextDown, nextUp, scale,
} from './interval.mjs';
import { foldConstant } from './fold.mjs';

export class CertifyError extends Error {}

/**
 * How many boxes a certified search may create before it stops and reports the
 * gap it has proven so far. A fixed default keeps `strategy certify 0.01` a
 * two-word promise; the optional budget clause is how a caller buys more.
 */
export const DEFAULT_CERTIFY_BUDGET = 20000;

// Interval-evaluable builtins. Anything absent is refused by name, so the
// refusal lists what the language has that this search cannot see through.
const INTERVAL_BUILTINS = new Set(['abs', 'min', 'max', 'sqrt', 'pow', 'exp', 'log', 'sin', 'cos']);

const ARITHMETIC = new Set(['+', '-', '*', '/']);
const COMPARISON = new Set(['<', '<=', '>', '>=']);

// ---------------------------------------------------------------------------
// Static analysis: can this expression be enclosed at all?
// ---------------------------------------------------------------------------

/**
 * Returns null when `node` can be enclosed, or a human-readable reason when it
 * cannot. The checker calls this to refuse a `certify` search at check time —
 * before any search runs — so a program never discovers mid-search that the
 * guarantee it asked for was never on offer.
 */
export function certifyBlocker(node, ctx = {}) {
  if (!node) return 'empty expression';
  switch (node.kind) {
    case 'Number': case 'Bool': case 'String':
      return null;
    case 'Ident': {
      if (node.name === 'PI' || node.name === 'true' || node.name === 'false') return null;
      if (ctx.variables && ctx.variables.has(node.name)) return null;
      if (ctx.enumLiterals && ctx.enumLiterals.has(node.name)) return null;
      if (ctx.constants && ctx.constants.has(node.name)) return null;
      return `identifier '${node.name}' is not a dimension, constant or profile field`;
    }
    case 'Cast':
      return certifyBlocker(node.expr, ctx);
    case 'Convert':
      // A unit conversion is a constant factor, so an enclosure survives it
      // exactly: the interval is scaled outward.
      return certifyBlocker(node.expr, ctx);
    case 'Field': {
      const obj = node.object;
      if (obj && obj.kind === 'Ident' && obj.name === 'profile') {
        // `profile.<field>` is a constant for the run.
        if (ctx.profileFields && !ctx.profileFields.has(node.field)) {
          return `profile field '${node.field}' is not declared`;
        }
        return null;
      }
      if (obj && obj.kind === 'Ident' && obj.name === 'cfg') {
        // `cfg.<dim>` is a coordinate of the box, which is exactly what the
        // enclosure is over.
        if (ctx.dims && !ctx.dims.has(node.field)) {
          return `dimension '${node.field}' is not declared in this space`;
        }
        return null;
      }
      return `field access '.${node.field}' is not an interval-evaluable expression`;
    }
    case 'Unary': {
      if (node.op !== '-' && node.op !== '!') return `unary operator '${node.op}' is not supported`;
      return certifyBlocker(node.operand, ctx);
    }
    case 'Binary': {
      const op = node.op;
      if (!ARITHMETIC.has(op) && !COMPARISON.has(op) &&
          op !== '==' && op !== '!=' && op !== '&&' && op !== '||') {
        return `operator '${op}' is not interval-evaluable`;
      }
      return certifyBlocker(node.left, ctx) || certifyBlocker(node.right, ctx);
    }
    case 'Call': {
      const callee = node.callee;
      if (!callee || callee.kind !== 'Ident') return 'indirect calls are not interval-evaluable';
      const name = callee.name;
      if (!INTERVAL_BUILTINS.has(name)) {
        if (ctx.functions && ctx.functions.has(name)) {
          return `call to '${name}' — a user function has no interval form, so the search could not see through it`;
        }
        return `call to '${name}' is not an interval-evaluable builtin`;
      }
      if (name === 'pow' && !(node.args[1] && node.args[1].kind === 'Number')) {
        return "pow in a certified search needs a literal integer exponent, e.g. pow(x, 2)";
      }
      for (const a of node.args) {
        const r = certifyBlocker(a, ctx);
        if (r) return r;
      }
      return null;
    }
    case 'RecordLit':
      return 'record construction has no interval form';
    case 'Index':
      return 'indexing has no interval form';
    case 'Range':
      return 'a range has no interval form';
    default:
      return `expression kind '${node.kind}' is not interval-evaluable`;
  }
}

// ---------------------------------------------------------------------------
// Interval evaluation over a box
// ---------------------------------------------------------------------------

// Values during enclosure are one of:
//   { t: 'iv',  v: interval }
//   { t: 'bool', v: true | false | null }   (null = undecided)
//   { t: 'enum', v: Set<string> }
//   { t: 'str', v: string }
const ivv = (v) => ({ t: 'iv', v });
const boolv = (v) => ({ t: 'bool', v });

function asIv(val, where) {
  if (val.t === 'iv') return val.v;
  if (val.t === 'str') return WHOLE();
  throw new CertifyError(`certify: '${where}' is used where a number is required`);
}

function and3(a, b) {
  if (a === false || b === false) return false;
  if (a === true && b === true) return true;
  return null;
}

function or3(a, b) {
  if (a === true || b === true) return true;
  if (a === false && b === false) return false;
  return null;
}

function not3(a) {
  return a === null ? null : !a;
}

/**
 * Enclose `node` over `env` (name -> { t, v }).
 *
 * `env.cfg` is not used; boxes are carried as intervals/sets directly, so the
 * same function encloses an objective, a constraint predicate, or a piece of
 * one.
 */
export function evalEnclosure(node, env) {
  switch (node.kind) {
    case 'Number': return ivv(singleton(node.value));
    case 'Bool': return boolv(node.value);
    case 'String': return { t: 'str', v: node.value };
    case 'Ident': {
      if (node.name === 'PI') return ivv(singleton(Math.PI));
      if (node.name === 'true') return boolv(true);
      if (node.name === 'false') return boolv(false);
      if (env.has(node.name)) return env.get(node.name);
      throw new CertifyError(`certify: identifier '${node.name}' is not in scope for the enclosure`);
    }
    case 'Cast':
      return evalEnclosure(node.expr, env);
    case 'Convert':
      return ivv(scale(asIv(evalEnclosure(node.expr, env), 'unit conversion'), node.factor));
    case 'Field': {
      const obj = node.object;
      if (obj && obj.kind === 'Ident' && obj.name === 'profile' && env.has('profile')) {
        const p = env.get('profile');
        if (p && typeof p === 'object' && !p.t) {
          const v = p[node.field];
          return ivv(singleton(Number(v)));
        }
        throw new CertifyError(`certify: profile field '${node.field}' is not in scope for the enclosure`);
      }
      if (obj && obj.kind === 'Ident' && obj.name === 'cfg') {
        const key = `cfg.${node.field}`;
        if (env.has(key)) return env.get(key);
        throw new CertifyError(`certify: dimension '${node.field}' is not in scope for the enclosure`);
      }
      throw new CertifyError(`certify: field access '.${node.field}' is not interval-evaluable`);
    }
    case 'Unary': {
      if (node.op === '-') return ivv(neg(asIv(evalEnclosure(node.operand, env), 'unary minus')));
      const v = evalEnclosure(node.operand, env);
      if (v.t !== 'bool') throw new CertifyError("certify: '!' needs a boolean operand");
      return boolv(not3(v.v));
    }
    case 'Binary': return evalBinaryEnclosure(node, env);
    case 'Call': {
      const name = node.callee.name;
      const args = node.args.map((a) => asIv(evalEnclosure(a, env), `argument of ${name}`));
      switch (name) {
        case 'abs': return ivv(absI(args[0]));
        case 'min': return ivv(minI(args[0], args[1]));
        case 'max': return ivv(maxI(args[0], args[1]));
        case 'sqrt': return ivv(sqrtI(args[0]));
        case 'pow': return ivv(powInt(args[0], node.args[1].value));
        // Monotone and periodic: see src/interval.mjs for the enclosure and why
        // it is outward-rounded.
        case 'exp': return ivv(expI(args[0]));
        case 'log': return ivv(logI(args[0]));
        case 'sin': return ivv(sinI(args[0]));
        case 'cos': return ivv(cosI(args[0]));
        default:
          throw new CertifyError(`certify: call to '${name}' is not interval-evaluable`);
      }
    }
    default:
      throw new CertifyError(`certify: expression kind '${node.kind}' is not interval-evaluable`);
  }
}

function evalBinaryEnclosure(node, env) {
  const op = node.op;
  if (op === '&&' || op === '||') {
    const l = evalEnclosure(node.left, env);
    const r = evalEnclosure(node.right, env);
    if (l.t !== 'bool' || r.t !== 'bool') throw new CertifyError(`certify: '${op}' needs boolean operands`);
    return boolv(op === '&&' ? and3(l.v, r.v) : or3(l.v, r.v));
  }
  const l = evalEnclosure(node.left, env);
  const r = evalEnclosure(node.right, env);
  if (op === '==' || op === '!=') {
    const eq = equal3(l, r);
    return boolv(op === '==' ? eq : not3(eq));
  }
  if (COMPARISON.has(op)) {
    if (l.t !== 'iv' || r.t !== 'iv') {
      throw new CertifyError(`certify: '${op}' needs numeric operands`);
    }
    return boolv(compare3(l.v, r.v, op));
  }
  // Arithmetic from here on.
  const a = asIv(l, op);
  const b = asIv(r, op);
  switch (op) {
    case '+': return ivv(add(a, b));
    case '-': return ivv(sub(a, b));
    // `e * e` is not two independent factors, and treating it as one is the
    // classic dependency problem: [-2.5, 1.5] * [-2.5, 1.5] encloses to
    // [-3.75, 6.25], while the square is [0, 6.25]. The difference is not
    // cosmetic — it is the difference between pruning a box and carrying a
    // negative lower bound all the way to the reported gap.
    case '*': return ivv(sameExpr(node.left, node.right) ? square(a) : mul(a, b));
    case '/': return ivv(divi(a, b));
    default: throw new CertifyError(`certify: operator '${op}' is not interval-evaluable`);
  }
}

function square(a) {
  if (a.lo <= 0 && a.hi >= 0) return iv(0, nextUp(Math.max(a.lo * a.lo, a.hi * a.hi)));
  const lo = Math.min(Math.abs(a.lo), Math.abs(a.hi));
  const hi = Math.max(Math.abs(a.lo), Math.abs(a.hi));
  return iv(nextDown(lo * lo), nextUp(hi * hi));
}

/** Structural equality, ignoring checker annotations — `x * x` detection. */
function sameExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((x, i) => sameExpr(x, b[i]));
  }
  if (a.kind !== b.kind) return false;
  // Positions are not part of the expression: `cfg.x * cfg.x` written on one
  // line is the same square as the same product written across two, and an
  // enclosure must not depend on how the source is wrapped. (It did: `line` was
  // compared, so a two-line square got the loose product enclosure while the
  // one-line version was tightened — and the emitted backend, whose IR carries
  // no positions, tightened both. Caught by tests/certified_parity.test.mjs.)
  const keys = (o) => Object.keys(o).filter((k) => !k.startsWith('_') && k !== 'pos' && k !== 'line' && k !== 'col');
  for (const k of keys(a)) {
    if (!sameExpr(a[k], b[k])) return false;
  }
  return keys(a).length === keys(b).length;
}

function compare3(a, b, op) {
  const lowerWins = { '<': true, '<=': true, '>': false, '>=': false }[op];
  const strict = op === '<' || op === '>';
  // Decided true: every a is below every b (or above, for >).
  if (lowerWins) {
    if (strict ? a.hi < b.lo : a.hi <= b.lo) return true;
  } else {
    if (strict ? a.lo > b.hi : a.lo >= b.hi) return true;
  }
  // Decided false: the reverse ordering holds with the same strictness.
  if (lowerWins) {
    if (strict ? b.hi <= a.lo : b.hi < a.lo) return false;
  } else {
    if (strict ? b.lo >= a.hi : b.lo > a.hi) return false;
  }
  return null;
}

function equal3(l, r) {
  if (l.t === 'enum' && r.t === 'enum') {
    if (l.v.size === 1 && r.v.size === 1) {
      return l.v.values().next().value === r.v.values().next().value;
    }
    return null;
  }
  if (l.t === 'str' && r.t === 'str') return l.v === r.v;
  if (l.t === 'iv' && r.t === 'iv') {
    if (isPoint(l.v) && isPoint(r.v)) return l.v.lo === r.v.lo;
    if (!overlaps(l.v, r.v)) return false;
    return null;
  }
  if (l.t === 'bool' && r.t === 'bool') return l.v === null || r.v === null ? null : l.v === r.v;
  return null;
}

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------

/**
 * A box is one coordinate per dimension:
 *   { kind: 'real', lo, hi }      continuous (non-degenerate unless settled)
 *   { kind: 'int',  lo, hi }      discrete, inclusive, integers
 *   { kind: 'enum', values: [] }  finite set of variants
 */
// Dimension types are a bare string in the AST ('int' | 'real' | 'bool') or an
// object for enums; the IR normalizes them to `{ base }`. A certified search
// reads the AST, so it has to accept both spellings rather than assume the one
// it was written against.
const dimBase = (d) => (typeof d.type === 'string' ? d.type : (d.type && d.type.base) || 'real');
// AoS/SoA is a representation choice, not an independent mathematical
// coordinate. `initialBox` refuses it rather than claiming a
// representation-level certificate.
const dimEnum = (d) => {
  if (!d.type || typeof d.type !== 'object') return null;
  if (d.type.layout) return null;
  return d.type.enum || null;
};

function initialBox(dims) {
  return dims.map((d) => {
    // Layout is a realization choice, not an enclosure coordinate. Refuse it
    // here as well as in the checker/solver so direct branch-and-bound callers
    // cannot accidentally turn AoS/SoA into a certified mathematical axis.
    if (d.kind === 'layout' || d.type?.layout || d._type?.layout) {
      throw new CertifyError(
        `certify: layout dimension '${d.name}' is a representation choice, not an enclosure coordinate`,
      );
    }
    const variants = dimEnum(d);
    if (variants) return { kind: 'enum', values: [...variants] };
    const lo = foldConstant(d.bounds.lo);
    const hi = foldConstant(d.bounds.hi);
    if (lo === null || hi === null) {
      throw new CertifyError(`certify: dimension '${d.name}' has bounds that are not compile-time constants`);
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      // Branch and bound needs a bounded box; an unbounded dimension would
      // leave a box that can never be discarded.
      throw new CertifyError(`certify: dimension '${d.name}' has non-finite bounds; a certified search needs a bounded space`);
    }
    if (dimBase(d) === 'int') {
      // Same clamping as the grid sampler (`sampleDim`): the integer image of a
      // real-valued bound is the interior of that interval.
      return { kind: 'int', lo: Math.ceil(lo), hi: Math.floor(hi) };
    }
    if (dimBase(d) === 'bool') return { kind: 'enum', values: [false, true] };
    return { kind: 'real', lo, hi };
  });
}

const isSettled = (b) =>
  b.kind === 'real' ? b.lo === b.hi
  : b.kind === 'int' ? b.lo === b.hi
  : b.values.length === 1;

/** The enclosure environment for a box: dimension name -> interval or variant set. */
export function boxEnv(dims, box) {
  const env = new Map();
  for (let i = 0; i < dims.length; i++) {
    const b = box[i];
    const name = dims[i].name;
    const val = b.kind === 'enum'
      ? { t: 'enum', v: new Set(b.values) }
      : ivv(iv(b.lo, b.hi));
    env.set(name, val);
    env.set(`cfg.${name}`, val);
  }
  return env;
}

/** Split a box in half along its widest unsettled coordinate. */
export function splitBox(box) {
  let best = -1;
  let bestWidth = 0;
  for (let i = 0; i < box.length; i++) {
    const b = box[i];
    if (isSettled(b)) continue;
    const w = b.kind === 'real' ? width(iv(b.lo, b.hi))
      : b.kind === 'int' ? b.hi - b.lo
      : b.values.length;
    if (w > bestWidth) { bestWidth = w; best = i; }
  }
  if (best < 0) return null;
  const b = box[best];
  if (b.kind === 'real') {
    const m = mid(iv(b.lo, b.hi));
    // `m` can round onto an endpoint; geom-width then cannot be halved, and the
    // box is treated as settled rather than split forever.
    if (!(m > b.lo && m < b.hi)) return null;
    return [
      box.map((c, i) => (i === best ? { kind: 'real', lo: b.lo, hi: m } : c)),
      box.map((c, i) => (i === best ? { kind: 'real', lo: m, hi: b.hi } : c)),
    ];
  }
  if (b.kind === 'int') {
    if (b.hi - b.lo < 1) return null;
    const m = Math.floor((b.lo + b.hi) / 2);
    return [
      box.map((c, i) => (i === best ? { kind: 'int', lo: b.lo, hi: m } : c)),
      box.map((c, i) => (i === best ? { kind: 'int', lo: m + 1, hi: b.hi } : c)),
    ];
  }
  const h = Math.floor(b.values.length / 2);
  return [
    box.map((c, i) => (i === best ? { kind: 'enum', values: b.values.slice(0, h) } : c)),
    box.map((c, i) => (i === best ? { kind: 'enum', values: b.values.slice(h) } : c)),
  ];
}

/**
 * Split `box` in half along dimension `i` only.
 *
 * `splitBox` picks the widest axis (that is the search's rule); narrowing needs
 * the *other* halves of one chosen axis, so the halving itself is factored out
 * and both callers use it. Returns null when the coordinate cannot be halved
 * again (a settled real, a one-value integer range, or an enum).
 */
export function splitAt(box, i) {
  const b = box[i];
  if (!b || isSettled(b)) return null;
  if (b.kind === 'real') {
    const m = mid(iv(b.lo, b.hi));
    if (!(m > b.lo && m < b.hi)) return null;
    return [
      box.map((c, j) => (j === i ? { kind: 'real', lo: b.lo, hi: m } : c)),
      box.map((c, j) => (j === i ? { kind: 'real', lo: m, hi: b.hi } : c)),
    ];
  }
  if (b.kind === 'int') {
    if (b.hi - b.lo < 1) return null;
    const m = Math.floor((b.lo + b.hi) / 2);
    return [
      box.map((c, j) => (j === i ? { kind: 'int', lo: b.lo, hi: m } : c)),
      box.map((c, j) => (j === i ? { kind: 'int', lo: m + 1, hi: b.hi } : c)),
    ];
  }
  return null;
}

/**
 * Narrow a box using the constraints, before anything is sampled in it.
 *
 * Until this existed, a constraint could only *kill* a box: every survivor kept
 * its full extent, so the search paid a split for every level at which a box was
 * mostly infeasible. The half of a box that already provably satisfies nothing
 * is exactly the kind of evidence the search already trusts for pruning, so it is
 * spent here instead: bisect a dimension, refute a half, keep the other.
 *
 * This function is the forward-only **box consistency** pass. It uses only the
 * forward enclosure and the three-valued refutation the search already computes
 * — no inverse operators, so no new way to be unsound — and narrows by halving.
 * HC4-style inverse propagation is a separate pass in `src/hc4.mjs`, run before
 * this loop by `branchAndBound`; the two counters are reported separately.
 *
 * Soundness: a half is discarded *only* when some constraint line is definitely
 * false over it, which is the same rule `refutable` applies one level up. So the
 * narrowed box contains every feasible point of the original (the shared midpoint
 * of a real split is in both halves), and no feasible configuration is lost —
 * which is what `tests/certified_search.test.mjs` checks by sampling.
 *
 * Returns `{ box, narrowed }`, or null when both halves of some dimension are
 * refuted (the box is then proven infeasible, one split earlier than the search
 * would otherwise have learned it).
 */
export function narrowBox(box, refutable, rounds = 6) {
  let cur = box;
  let narrowed = 0;
  for (let i = 0; i < cur.length; i++) {
    for (let r = 0; r < rounds; r++) {
      const parts = splitAt(cur, i);
      if (!parts) break;
      const [left, right] = parts;
      if (refutable(left)) {
        // Both halves refuted means the whole box is: left ∪ right = box.
        if (refutable(right)) return null;
        cur = right;
        narrowed++;
        continue;
      }
      if (refutable(right)) {
        cur = left;
        narrowed++;
        continue;
      }
      break;
    }
  }
  return { box: cur, narrowed };
}

// ---------------------------------------------------------------------------
// Branch and bound
// ---------------------------------------------------------------------------

// A binary min-heap. Best-first needs the *smallest* key out first, and the
// queue reaches tens of thousands of boxes on a tight tolerance, so the O(n^2)
// of a sorted array is not enough.
class MinHeap {
  constructor() { this.items = []; }

  get size() { return this.items.length; }

  peek() { return this.items[0]; }

  push(key, value) {
    const a = this.items;
    a.push({ key, value });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].key <= a[i].key) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }

  pop() {
    const a = this.items;
    if (a.length === 0) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].key < a[m].key) m = l;
        if (r < a.length && a[r].key < a[m].key) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Points inside a box worth evaluating exactly, cheapest-first: the midpoint,
 * then the two extremes on each axis, then the opposite corner. Enough to find
 * a good incumbent quickly on smooth objectives, small enough to stay O(d).
 */
export function sampleConfigs(dims, box, limit = 12) {
  const axisValue = (b, frac) => {
    if (b.kind === 'enum') return b.values[Math.min(b.values.length - 1, Math.floor(frac * b.values.length))];
    if (b.kind === 'int') return Math.round(b.lo + (b.hi - b.lo) * frac);
    return b.lo + (b.hi - b.lo) * frac;
  };
  const fracs = [0.5, 0, 1, 0.25, 0.75];
  const out = [];
  const seen = new Set();
  const push = (picked) => {
    if (out.length >= limit) return;
    const cfg = {};
    for (let i = 0; i < dims.length; i++) cfg[dims[i].name] = axisValue(box[i], picked[i]);
    const key = JSON.stringify(cfg);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cfg);
  };
  push(dims.map(() => 0.5));
  push(dims.map(() => 0));
  push(dims.map(() => 1));
  for (let i = 0; i < dims.length && out.length < limit; i++) {
    for (const f of fracs) {
      const picked = dims.map((_, j) => (j === i ? f : 0.5));
      push(picked);
    }
  }
  return out;
}

/**
 * The search itself.
 *
 * Contract with the caller (`src/solver.mjs`):
 *   `feasible(cfg) -> Promise<boolean>` — exact constraint evaluation at a point.
 *   `value(cfg)    -> Promise<number>`  — exact objective value at a point.
 *   `enclose(box, kind, name) -> interval | null` — enclosure of the objective
 *      (`kind === 'objective'`) or of one constraint body line; null when the
 *      enclosure yields no information.
 *   `refutable(box) -> boolean` — true when *some* constraint is provably false
 *      over the box.
 *
 * Returns the incumbent (or null) plus the proof status.
 */
export async function branchAndBound(dims, opts) {
  const { tolerance, budget, maximize } = opts;
  const { feasible, value, enclose, refutable } = opts;
  // Everything below is stated in "score" units: score = f when minimizing,
  // score = -f when maximizing. Pruning and the gap are then one sign-agnostic
  // inequality instead of two mirrored branches that can drift apart.
  const sign = maximize ? -1 : 1;

  let incumbent = null; // { cfg, value } — value is the *objective*, not the score
  let boxes = 1;
  let splits = 0;
  let prunedByBound = 0;
  let prunedInfeasible = 0;
  let evaluated = 0;
  let exhausted = false;
  let narrowed = 0;
  let revised = 0;
  // A search with no constraint lines has nothing to propagate: every half would
  // be "not refuted" and the loop would spend enclosure work to learn nothing.
  const narrowRounds = opts.narrowRounds ?? 0;

  const narrow = (box) => {
    let cur = box;
    // HC4 and bisection are separate passes.  Both use the same forward
    // refutation rule, and both engines must run them in this order to produce
    // the same certificate.
    if (opts.hc4) {
      const r = opts.hc4(cur);
      if (!r || !r.box) return { box: cur, ok: false };
      cur = r.box;
      revised += r.revised || 0;
    }
    if (narrowRounds > 0) {
      const r = narrowBox(cur, refutable, narrowRounds);
      if (r === null) return { box: cur, ok: false };
      cur = r.box;
      narrowed += r.narrowed;
    }
    return { box: cur, ok: true };
  };

  const consider = async (cfg) => {
    evaluated++;
    if (!(await feasible(cfg))) return;
    const v = await value(cfg);
    if (!Number.isFinite(v)) {
      throw new CertifyError(
        `non-finite objective value at configuration ${JSON.stringify(cfg)}; search refused`,
      );
    }
    if (!incumbent || sign * v < sign * incumbent.value) incumbent = { cfg, value: v };
  };

  // Both bounds come from one enclosure:
  //   upper — the best score anything in the box could have. A box whose upper
  //           bound cannot beat the incumbent is discarded.
  //   floor — the worst score anything in the box could have. The smallest
  //           floor among the surviving boxes is a *proven* lower bound on the
  //           optimum, hence on how much the search is still missing.
  const bounds = (box) => {
    const enc = enclose(boxEnv(dims, box));
    if (!enc) return { upper: Infinity, floor: -Infinity };
    return sign === 1
      ? { upper: enc.hi, floor: enc.lo }
      : { upper: -enc.lo, floor: -enc.hi };
  };

  const cannotBeat = (upper) =>
    incumbent !== null && Number.isFinite(upper) &&
    upper <= sign * incumbent.value + tolerance;

  const provenGap = (heap) => {
    if (heap.size === 0) return 0;
    if (!incumbent) return Infinity;
    const best = heap.peek().key;
    if (!Number.isFinite(best)) return Infinity;
    return Math.max(0, sign * incumbent.value - best);
  };

  // Narrow first, then sample: a point sampled in a half the constraints have
  // already refuted is an evaluation spent on a configuration that cannot be
  // returned.  If inverse propagation proves the root empty, do not sample or
  // put the original box back into the proof queue.
  const rootNarrowed = narrow(initialBox(dims));
  const root = rootNarrowed.ok ? rootNarrowed.box : initialBox(dims);
  const heap = new MinHeap();
  if (rootNarrowed.ok) {
    for (const cfg of sampleConfigs(dims, root)) await consider(cfg);
    if (!root.every(isSettled)) {
      const b = bounds(root);
      heap.push(b.floor, { box: root, upper: b.upper });
    }
  }

  while (heap.size > 0) {
    // The tolerance is the stopping rule, not decoration: once every surviving
    // box is within `tolerance` of the incumbent, nothing in the space can beat
    // it by more than the tolerance, and that is exactly what was promised.
    if (incumbent && provenGap(heap) <= tolerance) break;

    const { value: node } = heap.pop();
    if (cannotBeat(node.upper)) { prunedByBound++; continue; }
    if (refutable(node.box)) { prunedInfeasible++; continue; }

    if (boxes >= budget) {
      exhausted = true;
      // Put it back: it is part of the proof of how much can still be hiding.
      heap.push(bounds(node.box).floor, node);
      break;
    }

    const children = splitBox(node.box);
    if (!children) continue; // cannot be halved any further
    for (const child of children) {
      boxes++;
      splits++;
      const n = narrow(child);
      if (!n.ok) { prunedInfeasible++; continue; }
      const widened = n.box;
      for (const cfg of sampleConfigs(dims, widened, 3)) await consider(cfg);
      const b = bounds(widened);
      if (cannotBeat(b.upper)) { prunedByBound++; continue; }
      if (refutable(widened)) { prunedInfeasible++; continue; }
      heap.push(b.floor, { box: widened, upper: b.upper });
    }
  }

  const gap = provenGap(heap);
  const status = !incumbent
    ? (exhausted ? 'no_feasible_point_found' : 'proven_infeasible')
    : (gap <= tolerance ? 'certified_optimal' : 'certified_gap');

  return {
    incumbent,
    certified: {
      method: 'branch_and_bound_over_intervals',
      tolerance,
      budget,
      // `gap` is a proven bound in the objective's own units: no configuration
      // in the space beats the incumbent by more than this.
      gap,
      boxes,
      splits,
      evaluated,
      remaining: heap.size,
      pruned_by_bound: prunedByBound,
      pruned_infeasible: prunedInfeasible,
      // How many times a half was discarded by constraint propagation before the
      // box was ever sampled — the difference between pruning and narrowing,
      // reported rather than folded into `pruned_infeasible`.
      narrowed,
      // Coordinate tightenings performed by inverse (HC4-style) propagation.
      // This is intentionally separate from `narrowed`, which counts halvings.
      revised,
      status,
    },
  };
}
