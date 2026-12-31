// Static discharge of contract postconditions and law invariants.
//
// Why this exists: until now every contract and every law carried the same
// obligation record — `proof`, status `registered`, discharger `none`, note
// "nothing proves them for all inputs". That note was true, and closing it for
// the fragment that honestly closes is the gap `docs/ARCHITECTURE-v1.md` §8
// calls I3: arithmetic (`+ - *`, division by a nonzero constant, `abs`, `min`,
// `max`, literals, parameters, and `cfg` fields bounded by their space) over
// predicates built from comparisons and boolean connectives, including
// branched bodies: `if`/`else` is analysed path by path, with the subject's
// interval refined by each branch edge and branch environments joined by
// hull at the merge. Loops, calls to user functions, and the other
// unanalysable statements are refused by name, leaving the clause `open`.
//
// The enclosure is of the *float program*, not of an idealised real one. That
// distinction is the whole design:
//
//   Every operation is evaluated with round-to-nearest interval arithmetic and
//   widens its result by one representable float *only when the operation
//   actually rounds*. Widening unconditionally would lose the exact boundaries
//   that clauses are usually written against (`ensures result <= 2.0` for a body
//   with `x + 1.0` over `x ∈ [0, 1]` is decided only because 1 + 1 is exactly
//   2; a blanket ulp of slack turns that into "open"). Exactness is tested, not
//   assumed: `twoSum` for addition, Dekker's `twoProd` for multiplication, and
//   division is never treated as exact.
//
//   Widening is sound because round-to-nearest is monotone and a float is its
//   own rounding: if the exact result lies in [s_lo, s_hi], then the rounded
//   result lies in [s_lo, s_hi] whenever both ends are floats. So an interval
//   with float endpoints that contains the exact result also contains the
//   computed one.
//
// Because the intervals are about the executed arithmetic, a comparison is
// decided exactly the way the machine decides it (`a.hi <= b.lo` on floats), and
// a `proved` verdict means: for every input in the domain, the comparison the
// binary evaluates is true.
//
// Two rules, in this order, plus one honest non-answer:
//
//   monotone_rounding  for one-sided domains, where no interval is bounded:
//                      `result = x + c` with c > 0 is at least `x`, because
//                      round-to-nearest is monotone (see the rule's own note)
//   interval_enclosure everything else, as above
//   open               the analysis could not settle it, and says why: a call,
//                      an array, an unbounded parameter, a loop, or an
//                      enclosure that straddles the comparison
//
// `open` is not a failure of the analysis; it is the analysis refusing to make
// a claim it cannot support. Every clause left `open` keeps exactly the runtime
// check it had before, in both engines: a proof is recorded, never used to
// remove a check.
//
// What is deliberately NOT claimed — `formally_proven` stays in the status
// lattice and stays unused. The argument here is a trusted small kernel
// (round-to-nearest endpoints plus two exactness tests), not a machine-checked
// derivation; calling that "formally proven" would be the exact overclaim this
// project refuses everywhere else.

import {
  iv, add as ivAdd, sub as ivSub, mul as ivMul, divi as ivDiv,
  scale as ivScale, neg as ivNeg, absI, minI, maxI,
  nextUp, nextDown, containsZero,
} from './interval.mjs';
import { foldConstant } from './fold.mjs';
import { describeExpr } from './exprtext.mjs';

export const METHOD = 'interval_arithmetic_with_rounding_bound';

/** A value with no information: both ends unbounded. */
const WHOLE_V = () => ({ lo: -Infinity, hi: Infinity });

/** A literal, parameter or bounded field: exactly representable. */
const exact = (x) => ({ lo: x, hi: x });

/** Thrown for anything outside the analysed fragment; the message is the reason. */
class Outside extends Error {}

function outside(reason) {
  throw new Outside(reason);
}

const isPoint = (v) => v.lo === v.hi;

/** Names whose defining expression is currently being re-evaluated (see 'Ident'). */
const EVALUATING = new Set();

/**
 * Knuth's `twoSum`: the rounding error of `a + b`, exactly.
 *
 * `s + e === a + b` in exact arithmetic, and `e === 0` exactly when the sum is
 * representable — which is the case that matters for a clause written against a
 * boundary.
 */
function twoSum(a, b) {
  const s = a + b;
  const bb = s - a;
  const e = (a - (s - bb)) + (b - bb);
  return { s, e };
}

/**
 * Dekker's `twoProd`: the rounding error of `a * b`, via 26-bit splitting.
 *
 * Valid for |a|, |b| < 2^996 (beyond that the split overflows, and the guard
 * below falls back to "not exact", which costs a ulp of slack rather than
 * soundness).
 */
function split(a) {
  const c = 134217729; // 2^27 + 1
  const t = c * a;
  return t - (t - a);
}

function twoProd(a, b) {
  const p = a * b;
  if (!Number.isFinite(p) || p === 0) return { p, e: p === 0 ? 0 : Infinity };
  if (Math.abs(a) > 2 ** 996 || Math.abs(b) > 2 ** 996) return { p, e: Infinity };
  const ah = split(a);
  const al = a - ah;
  const bh = split(b);
  const bl = b - bh;
  const e = ((ah * bh - p) + ah * bl + al * bh) + al * bl;
  return { p, e };
}

/** One float of slack, or none if the operation was exact. */
const widenDown = (x, exactSum) => (exactSum ? x : nextDown(x));
const widenUp = (x, exactSum) => (exactSum ? x : nextUp(x));

/** Clamp NaN out of an enclosure: a NaN end is no information at all. */
function sane(lo, hi) {
  if (Number.isNaN(lo) || Number.isNaN(hi)) return WHOLE_V();
  return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
}

function addV(a, b) {
  const lo = twoSum(a.lo, b.lo);
  const hi = twoSum(a.hi, b.hi);
  if (Number.isNaN(lo.s) || Number.isNaN(hi.s)) return WHOLE_V();
  return sane(widenDown(lo.s, lo.e === 0), widenUp(hi.s, hi.e === 0));
}

function subV(a, b) {
  const lo = twoSum(a.lo, -b.hi);
  const hi = twoSum(a.hi, -b.lo);
  if (Number.isNaN(lo.s) || Number.isNaN(hi.s)) return WHOLE_V();
  return sane(widenDown(lo.s, lo.e === 0), widenUp(hi.s, hi.e === 0));
}

function mulV(a, b) {
  const corners = [
    twoProd(a.lo, b.lo), twoProd(a.lo, b.hi), twoProd(a.hi, b.lo), twoProd(a.hi, b.hi),
  ];
  if (corners.some((c) => Number.isNaN(c.p))) return WHOLE_V();
  const los = corners.map((c) => c.p);
  const loI = Math.min(...los);
  const hiI = Math.max(...los);
  const loExact = corners.some((c) => c.p === loI && c.e === 0);
  const hiExact = corners.some((c) => c.p === hiI && c.e === 0);
  return sane(widenDown(loI, loExact), widenUp(hiI, hiExact));
}

function negV(a) {
  return { lo: -a.hi, hi: -a.lo };
}

/**
 * Multiply by a float constant: a unit conversion, or division by `k`.
 *
 * The exactness test is the multiplication one, so `x / 2.0` over an interval
 * whose ends halve exactly stays exact (and `x / 3.0` does not).
 */
function scaleV(a, k) {
  return mulV(a, exact(k));
}

function divV(a, b) {
  if (!isPoint(b)) outside('the body divides by something other than a constant');
  const k = b.lo;
  if (k === 0) outside('the body divides by zero');
  // Dividing by a power of two is exact (barring underflow, where the value is
  // rounded toward zero — still inside the widened end). Any other divisor
  // takes one ulp of slack: the multiply-back test for exactness has false
  // positives near the subnormal range, and a ulp of slack is cheaper than a
  // wrong proof. `x / 2.0` therefore keeps exact endpoints, `x / 3.0` does not.
  const pow2 = Number.isInteger(Math.log2(Math.abs(k)));
  // 0 / k is exactly 0; a normal end divided by a power of two is exact; a
  // subnormal end may underflow, so it keeps the ulp.
  const exactDiv = (end) => pow2 && (end === 0 || Math.abs(end) >= 2 ** -1022);
  const lo = a.lo / k;
  const hi = a.hi / k;
  if (Number.isNaN(lo) || Number.isNaN(hi)) return WHOLE_V();
  const loE = k > 0 ? lo : hi;
  const hiE = k > 0 ? hi : lo;
  return sane(widenDown(loE, exactDiv(loE)), widenUp(hiE, exactDiv(hiE)));
}

function absV(a) {
  if (a.lo >= 0) return a;
  if (a.hi <= 0) return negV(a);
  return { lo: 0, hi: Math.max(-a.lo, a.hi) };
}

function minmaxV(a, b, pick) {
  return pick === 'min'
    ? sane(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi))
    : sane(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi));
}

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

/**
 * Evaluate a numeric expression to a value triple.
 *
 * `env` maps names to value triples. Keys for structure accessors are written
 * `cfg.x` and `profile.cap`, the same spelling the evidence record uses.
 */
export function evalNumeric(node, env) {
  if (!node || typeof node !== 'object') outside('a malformed expression');
  switch (node.kind) {
    case 'Number': {
      const v = node.value;
      if (typeof v !== 'number' || Number.isNaN(v)) outside('a literal that is not a number');
      return exact(v);
    }
    case 'Bool': outside('a boolean used as a number');
    case 'String': outside('a string used as a number');
    case 'Ident': {
      if (node.name === 'PI') return exact(Math.PI);
      if (env.has(node.name)) {
        const entry = env.get(node.name);
        // A local remembers the expression that bound it, so a branch
        // refinement of its inputs reaches it: `let y = x` under `x <= 10`
        // encloses y by [−∞, 10], not by x's unrefined interval. The memory
        // is dropped the moment any name the expression reads is rebound
        // (`invalidateDependents`): the local holds the copied value, and
        // re-evaluating under a narrower later binding would enclose it by
        // less than it can actually be. Reassignment to an expression
        // mentioning the name itself (`y = y + 1`) likewise falls back to
        // the stored interval — sound (a superset), merely wider.
        if (entry.expr && !EVALUATING.has(node.name)) {
          EVALUATING.add(node.name);
          try {
            return evalNumeric(entry.expr, env);
          } catch (e) {
            if (e instanceof Outside) return entry;
            throw e;
          } finally {
            EVALUATING.delete(node.name);
          }
        }
        return entry;
      }
      outside(`'${node.name}' is not in the analysed domain (only parameters, locals, cfg and profile fields are)`);
    }
    // eslint-disable-next-line no-fallthrough
    case 'Cast': {
      const inner = evalNumeric(node.expr, env);
      if (node.to === 'int') {
        // real -> int truncates toward zero, which an interval enclosure cannot
        // express; only a point survives.
        if (!isPoint(inner)) outside('the body truncates a real to an int');
        return exact(Math.trunc(inner.lo));
      }
      return inner;
    }
    case 'Convert': {
      // A unit conversion the checker inserted: multiply by its factor.
      const inner = evalNumeric(node.expr, env);
      if (typeof node.factor !== 'number') outside('a unit conversion without a factor');
      return scaleV(inner, node.factor);
    }
    case 'Unary': {
      if (node.op === '-') return negV(evalNumeric(node.operand, env));
      outside(`the body applies '${node.op}' to a number`);
    }
    // eslint-disable-next-line no-fallthrough
    case 'Binary': {
      const op = node.op;
      if (['<', '<=', '>', '>=', '==', '!=', '&&', '||'].includes(op)) {
        outside(`the body uses '${op}' where a number is expected`);
      }
      const l = evalNumeric(node.left, env);
      const r = evalNumeric(node.right, env);
      switch (op) {
        case '+': return addV(l, r);
        case '-': return subV(l, r);
        case '*': return mulV(l, r);
        case '/': return divV(l, r);
        case '%': outside("the body uses '%', which is outside the analysed fragment");
        // eslint-disable-next-line no-fallthrough
        default: outside(`the body uses operator '${op}'`);
      }
    }
    // eslint-disable-next-line no-fallthrough
    case 'Field': {
      const obj = node.object;
      if (!obj || obj.kind !== 'Ident' || (obj.name !== 'cfg' && obj.name !== 'profile')) {
        outside('the body reads a field of something other than cfg or profile');
      }
      const key = `${obj.name}.${node.field}`;
      if (env.has(key)) return env.get(key);
      outside(`'${key}' has no declared bounds in this program`);
    }
    // eslint-disable-next-line no-fallthrough
    case 'Call': {
      const callee = node.callee;
      if (!callee || callee.kind !== 'Ident') outside('the body calls something that is not a named function');
      const args = (node.args || []).map((a) => evalNumeric(a, env));
      switch (callee.name) {
        case 'abs': return absV(args[0]);
        case 'min': return minmaxV(args[0], args[1], 'min');
        case 'max': return minmaxV(args[0], args[1], 'max');
        default:
          outside(`the body calls '${callee.name}', which is outside the analysed fragment (only abs, min and max are)`);
      }
    }
    // eslint-disable-next-line no-fallthrough
    case 'Index': outside('the body indexes an array');
    case 'ArrayLit': outside('the body builds an array');
    case 'RecordLit': outside('the body builds a record');
    default:
      outside(`the body contains '${node.kind}', which is outside the analysed fragment`);
  }
}

// ---------------------------------------------------------------------------
// Predicates: three-valued, decided against the float enclosure
// ---------------------------------------------------------------------------

const TRUE = { verdict: 'true' };
const FALSE = { verdict: 'false' };
const unknown = (why) => ({ verdict: 'unknown', why });

function negate(v) {
  if (v.verdict === 'true') return FALSE;
  if (v.verdict === 'false') return TRUE;
  return v;
}

/** Structural equality, used for the one case intervals cannot decide: a = a. */
function sameExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'Number': return a.value === b.value && a.unit === b.unit;
    case 'Bool': return a.value === b.value;
    case 'String': return a.value === b.value;
    case 'Ident': return a.name === b.name;
    case 'Field': return a.field === b.field && sameExpr(a.object, b.object);
    case 'Unary': return a.op === b.op && sameExpr(a.operand, b.operand);
    case 'Binary': return a.op === b.op && sameExpr(a.left, b.left) && sameExpr(a.right, b.right);
    case 'Cast': return a.to === b.to && sameExpr(a.expr, b.expr);
    case 'Convert': return a.factor === b.factor && sameExpr(a.expr, b.expr);
    case 'Call':
      return a.callee && b.callee && a.callee.kind === 'Ident' && b.callee.kind === 'Ident'
        && a.callee.name === b.callee.name && (a.args || []).length === (b.args || []).length
        && (a.args || []).every((x, i) => sameExpr(x, (b.args || [])[i]));
    default: return false;
  }
}

/**
 * Decide a boolean expression.
 *
 * `cmp` returns true/false/unknown plus, when it can decide, the margin by
 * which it did — the distance between the two float enclosures, which is the
 * number the proof record reports.
 */
export function evalPredicate(node, env) {
  if (!node || typeof node !== 'object') outside('a malformed predicate');
  switch (node.kind) {
    case 'Bool': return node.value ? TRUE : FALSE;
    case 'Unary':
      if (node.op === '!') return negate(evalPredicate(node.operand, env));
      outside(`the predicate applies '${node.op}' to a boolean`);
      break;
    case 'Binary': {
      const op = node.op;
      if (op === '&&' || op === '||') {
        const l = evalPredicate(node.left, env);
        const r = evalPredicate(node.right, env);
        if (op === '&&') {
          if (l.verdict === 'false') return FALSE;
          if (r.verdict === 'false') return FALSE;
          if (l.verdict === 'true' && r.verdict === 'true') return TRUE;
          return unknown(undecidedReason(l, r));
        }
        if (l.verdict === 'true') return TRUE;
        if (r.verdict === 'true') return TRUE;
        if (l.verdict === 'false' && r.verdict === 'false') return FALSE;
        return unknown(undecidedReason(l, r));
      }
      return compareExpr(op, node, env);
    }
    default:
      // A bare identifier or a call in predicate position: the checker allows
      // only booleans and comparisons, so this is a shape we do not analyse.
      outside(`the predicate is a '${node.kind}', which is outside the analysed fragment`);
  }
}

function undecidedReason(l, r) {
  const a = l.verdict === 'unknown' ? l.why : null;
  const b = r.verdict === 'unknown' ? r.why : null;
  return a || b || 'the enclosure straddles the comparison';
}

/**
 * The monotone-rounding rule.
 *
 * IEEE round-to-nearest is monotone: x <= y implies fl(x) <= fl(y), and a float
 * is its own rounding. So if the computed expression is the rounding of an exact
 * expression that is *pointwise at least* (`R`) the other side, the rounded
 * value is at least the rounding of that side — and when that side is a float
 * input, it is at least the input. Concretely, for a finite float constant c:
 *
 *     result = x + c,  c >= 0   =>   result >= x      (x + c >= x exactly)
 *     result = x - c,  c >= 0   =>   result <= x      (x - c <= x exactly)
 *     result = x * k,  x >= 0, k >= 1  =>  result >= x  (x*k >= x exactly)
 *     result = x / k,  x >= 0, 0 < k <= 1 => result >= x
 *
 * Overflow does not break it: fl(x + c) = +Infinity is still >= x. Underflow
 * breaks nothing either: a rounded-to-zero value is <= any non-negative x.
 *
 * This is what makes the unbounded one-sided contract provable. Interval
 * arithmetic alone cannot do it: `x` in [0, ∞) has unbounded magnitude, so the
 * absolute rounding error of `x + 0.5` is unbounded, and the enclosure of
 * `result - x` is all of R even though the difference is 0.5 everywhere.
 *
 * The rule only ever concludes *true*. `x >= result` for `result = x + 0.5` is
 * not refuted by it — and must not be, since at large magnitudes fl(x + 0.5)
 * is exactly x.
 */
function monotoneVerdict(cmpOp, left, right, env) {
  const constOf = (n) => {
    const v = foldConstant(n);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  /** The pair (subject, constant) for `subject OP constant`, either order. */
  const plusShape = (n) => {
    if (!n || n.kind !== 'Binary') return null;
    if (n.op === '+' || n.op === '-') {
      const c = constOf(n.right);
      if (c !== null) return { subject: n.left, c: n.op === '+' ? c : -c, linear: true };
      return null;
    }
    if (n.op === '*') {
      const c = constOf(n.right);
      if (c !== null) return { subject: n.left, c, kind: 'mul' };
      const c2 = constOf(n.left);
      if (c2 !== null) return { subject: n.right, c: c2, kind: 'mul' };
      return null;
    }
    if (n.op === '/') {
      const c = constOf(n.right);
      if (c !== null && c > 0) return { subject: n.left, c: 1 / c, kind: 'mul' };
      return null;
    }
    return null;
  };
  const nonNegative = (n) => {
    try {
      const v = evalNumeric(n, env);
      return v.lo >= 0;
    } catch {
      return false;
    }
  };

  // `left >= right` (i.e. cmpOp '>='): left = right + c with c >= 0.
  if (cmpOp === '>=' || cmpOp === '>') {
    const sh = plusShape(left);
    if (sh && sameExpr(sh.subject, right)) {
      if (sh.kind === 'mul') {
        if (sh.c >= 1 && nonNegative(right)) {
          return { verdict: 'true', margin: null, rule: 'monotone_rounding', because: `'${describeExpr(left)}' is '${describeExpr(right)}' times a constant >= 1 and '${describeExpr(right)}' is never negative, so rounding cannot make it smaller` };
        }
        return null;
      }
      if (sh.c > 0) {
        return { verdict: 'true', margin: null, rule: 'monotone_rounding', because: `'${describeExpr(left)}' is '${describeExpr(right)}' plus a positive constant, and round-to-nearest is monotone, so the rounded value is still at least '${describeExpr(right)}'` };
      }
      if (sh.c === 0) return { verdict: 'true', margin: 0, rule: 'same_value' };
    }
    return null;
  }
  // `left <= right` (cmpOp '<='): left = right + c with c <= 0.
  if (cmpOp === '<=' || cmpOp === '<') {
    const sh = plusShape(left);
    if (sh && sameExpr(sh.subject, right)) {
      if (sh.kind === 'mul') {
        if (sh.c >= 0 && sh.c <= 1 && nonNegative(right)) {
          return { verdict: 'true', margin: null, rule: 'monotone_rounding', because: `'${describeExpr(left)}' is '${describeExpr(right)}' times a constant in [0, 1] with a non-negative operand, so rounding cannot make it larger` };
        }
        return null;
      }
      if (sh.c < 0) {
        return { verdict: 'true', margin: null, rule: 'monotone_rounding', because: `'${describeExpr(left)}' is '${describeExpr(right)}' minus a positive constant, and round-to-nearest is monotone, so the rounded value is still at most '${describeExpr(right)}'` };
      }
    }
  }
  return null;
}

function compareExpr(op, node, env) {
  // The monotone rule reads the comparison in the orientation the author wrote
  // it, before the normalisation below turns `>` into `<` with the sides
  // swapped.
  const mono = monotoneVerdict(op, node.left, node.right, env);
  if (mono) return mono;

  let left = node.left;
  let right = node.right;
  let flip = false;
  if (op === '>') { [left, right] = [right, left]; flip = true; }
  if (op === '>=') { [left, right] = [right, left]; flip = true; }
  const cmpOp = op === '>' ? '<' : op === '>=' ? '<=' : op;
  void flip;

  if (sameExpr(left, right)) {
    // `a <= a`, `a >= a`, `a == a` hold; `a < a` and `a != a` do not. No
    // interval is needed and none can do better: the two sides are the same
    // computation, so they are the same float.
    return ['<=', '>=', '=='].includes(cmpOp) ? TRUE : FALSE;
  }

  const fa = evalNumeric(left, env);
  const fb = evalNumeric(right, env);

  switch (cmpOp) {
    case '<': {
      if (fa.hi < fb.lo) return { verdict: 'true', margin: fb.lo - fa.hi };
      if (fa.lo >= fb.hi) return { verdict: 'false', margin: fa.lo - fb.hi };
      return unknown(enclosureReason(left, right, fa, fb, '<'));
    }
    case '<=': {
      if (fa.hi <= fb.lo) return { verdict: 'true', margin: fb.lo - fa.hi };
      if (fa.lo > fb.hi) return { verdict: 'false', margin: fa.lo - fb.hi };
      return unknown(enclosureReason(left, right, fa, fb, '<='));
    }
    case '==': {
      if (isPoint(fa) && isPoint(fb)) {
        return fa.lo === fb.lo ? { verdict: 'true', margin: 0 } : { verdict: 'false', margin: Math.abs(fa.lo - fb.lo) };
      }
      if (fa.hi < fb.lo || fb.hi < fa.lo) return { verdict: 'false', margin: Math.max(fb.lo - fa.hi, fa.lo - fb.hi) };
      return unknown(enclosureReason(left, right, fa, fb, '=='));
    }
    case '!=': {
      const eq = compareExpr('==', { left, right }, env);
      if (eq.verdict === 'true') return FALSE;
      if (eq.verdict === 'false') return { verdict: 'true', margin: eq.margin };
      return eq;
    }
    default:
      outside(`the predicate uses operator '${op}'`);
  }
}

function enclosureReason(left, right, fa, fb, op) {
  const L = describeExpr(left);
  const R = describeExpr(right);
  const fmt = (x) => (x === Infinity ? '∞' : x === -Infinity ? '−∞' : String(x));
  if (!Number.isFinite(fa.lo) && !Number.isFinite(fa.hi) && !Number.isFinite(fb.lo) && !Number.isFinite(fb.hi)) {
    return `'${L}' and '${R}' are unbounded, so '${L} ${op} ${R}' is undecided`;
  }
  return `'${L}' encloses [${fmt(fa.lo)}, ${fmt(fa.hi)}] and '${R}' encloses [${fmt(fb.lo)}, ${fmt(fb.hi)}], `
    + `which is not enough to decide '${L} ${op} ${R}'`;
}

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

function fmtBound(x) {
  if (x === Infinity) return '∞';
  if (x === -Infinity) return '−∞';
  return Object.is(x, -0) ? '0' : String(x);
}

function domainText(entries) {
  if (entries.length === 0) return 'no declared domain (the inputs are unbounded)';
  return entries.map(({ name, lo, hi }) => `${name} ∈ [${fmtBound(lo)}, ${fmtBound(hi)}]`).join(', ');
}

const INT = (v) => Number.isInteger(v);

/**
 * Narrow a parameter's domain with one `requires` conjunct.
 *
 * Only `name OP constant` (either order) is understood. A conjunct this does
 * not parse is skipped: it means the proof assumes *less* than the contract
 * does, which can only cost proofs, never soundness.
 */
function narrow(name, isInt, cmp, c) {
  const cur = { lo: -Infinity, hi: Infinity };
  const lo = isInt ? (x) => Math.ceil(x) : (x) => x;
  const hi = isInt ? (x) => Math.floor(x) : (x) => x;
  switch (cmp) {
    case '>=': cur.lo = lo(c); break;
    case '>': cur.lo = isInt ? lo(c) + 1 : nextUp(c); break;
    case '<=': cur.hi = hi(c); break;
    case '<': cur.hi = isInt ? hi(c) - 1 : nextDown(c); break;
    case '==': cur.lo = c; cur.hi = c; break;
    default: return null;
  }
  void name;
  return cur;
}

function conjuncts(node, out = []) {
  if (!node) return out;
  if (node.kind === 'Binary' && node.op === '&&') {
    conjuncts(node.left, out);
    conjuncts(node.right, out);
  } else {
    out.push(node);
  }
  return out;
}

/**
 * Build the entry environment for analysing `fn`'s body under `requires`.
 *
 * The statement being proved is `requires ⇒ ensures`, which is what a contract
 * means: a call whose precondition is false is refused at run time, so the
 * postcondition is only ever asserted for calls that satisfy it.
 */
function entryEnvFor(fn, requires) {
  const env = new Map();
  const domain = [];
  const types = new Map((fn.params || []).map((p) => [p.name, typeof p.type === 'string' ? p.type : 'real']));
  for (const p of fn.params || []) {
    const isInt = types.get(p.name) === 'int';
    env.set(p.name, { lo: -Infinity, hi: Infinity, isInt });
    domain.push({ name: p.name, lo: -Infinity, hi: Infinity });
  }
  for (const c of conjuncts(requires)) {
    if (!c || c.kind !== 'Binary') continue;
    let name = null;
    let op = c.op;
    let constSide = null;
    if (c.left && c.left.kind === 'Ident' && types.has(c.left.name)) {
      name = c.left.name;
      constSide = c.right;
    } else if (c.right && c.right.kind === 'Ident' && types.has(c.right.name)) {
      name = c.right.name;
      constSide = c.left;
      op = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' }[op] ?? op;
    }
    if (!name || !constSide) continue;
    const v = foldConstant(constSide);
    if (v === null || Number.isNaN(v)) continue;
    const isInt = types.get(name) === 'int';
    const nm = narrow(name, isInt, op, v);
    if (!nm) continue;
    const cur = env.get(name);
    cur.lo = Math.max(cur.lo, nm.lo);
    cur.hi = Math.min(cur.hi, nm.hi);
    if (cur.lo > cur.hi) {
      // The precondition is unsatisfiable in this domain; nothing to prove, and
      // the run-time check will refuse every call.
      outside(`the precondition is unsatisfiable for '${name}'`);
    }
    const d = domain.find((x) => x.name === name);
    d.lo = cur.lo;
    d.hi = cur.hi;
  }
  return { env, domain: domainText(domain.filter((d) => Number.isFinite(d.lo) || Number.isFinite(d.hi))) };
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

const UNANALYSABLE_STATEMENTS = {
  While: 'the body loops',
  For: 'the body loops',
  Admit: 'the body calls admit',
  Refuse: 'the body calls refuse',
  Observe: 'the body calls observe',
  Fit: 'the body calls fit',
  Replay: 'the body calls replay',
  Provide: 'the body provides a value',
  Race: 'the body races branches',
  Par: 'the body runs branches in parallel',
  Scope: 'the body opens a scope',
  PathAssign: 'the body writes through an index or a field',
  Eigenstate: 'the body runs a search',
};

function cloneEnv(env) {
  const out = new Map();
  for (const [k, v] of env) out.set(k, { ...v });
  return out;
}

/** Interval hull of two environments: the sound join after an `if`. */
function hullEnv(a, b) {
  // Join *effective* intervals: a local's stored interval was computed under
  // the unrefined environment, so re-evaluate its defining expression under
  // the branch environment it actually arrives with (falling back to the
  // stored interval if the expression is outside the fragment).
  const effective = (env, key) => {
    const entry = env.get(key);
    if (!entry) return null;
    if (entry.expr) {
      try {
        return evalNumeric({ kind: 'Ident', name: key }, env);
      } catch (e) {
        if (!(e instanceof Outside)) throw e;
      }
    }
    return entry;
  };
  const out = new Map();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const va = effective(a, key);
    const vb = effective(b, key);
    if (va && vb) {
      out.set(key, {
        lo: Math.min(va.lo, vb.lo), hi: Math.max(va.hi, vb.hi),
        isInt: Boolean(va.isInt),
      });
    } else {
      const v = va || vb;
      out.set(key, { lo: -Infinity, hi: Infinity, isInt: Boolean(v.isInt) });
    }
  }
  return out;
}

const NEGATED_CMP = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };

/**
 * Refine `env` with the assumption that `cond` has polarity `want` (true for
 * the then-branch, false for the else-branch).
 *
 * Returns a refined clone, `null` when the condition's shape cannot refine
 * anything (the caller then analyses the branch under the unrefined clone —
 * sound, merely less precise), or the string `'infeasible'` when the refined
 * domain is empty, meaning no input reaches that branch.
 *
 * Only `subject OP constant` comparisons refine (the same shape `requires`
 * narrowing understands), plus the boolean combinations that distribute over
 * refinement: `a && b` on the true side, `a || b` on the false side, and `!`.
 */
function refineEnv(env, cond, want) {
  if (!cond || typeof cond !== 'object') return null;
  if (cond.kind === 'Unary' && cond.op === '!') return refineEnv(env, cond.operand, !want);
  if (cond.kind === 'Binary' && cond.op === '&&' && want) {
    const l = refineEnv(env, cond.left, true);
    if (l === 'infeasible') return 'infeasible';
    const mid = l === null ? env : l;
    const r = refineEnv(mid, cond.right, true);
    if (r === 'infeasible') return 'infeasible';
    return r === null ? l : r;
  }
  if (cond.kind === 'Binary' && cond.op === '||' && !want) {
    const l = refineEnv(env, cond.left, false);
    if (l === 'infeasible') return 'infeasible';
    const mid = l === null ? env : l;
    const r = refineEnv(mid, cond.right, false);
    if (r === 'infeasible') return 'infeasible';
    return r === null ? l : r;
  }
  if (cond.kind !== 'Binary' || !['<', '<=', '>', '>=', '=='].includes(cond.op)) return null;

  const subjectOf = (n) => {
    if (!n || typeof n !== 'object') return null;
    if (n.kind === 'Ident' && env.has(n.name)) return n.name;
    if (n.kind === 'Field' && n.object && n.object.kind === 'Ident'
      && (n.object.name === 'cfg' || n.object.name === 'profile')) {
      const key = `${n.object.name}.${n.field}`;
      if (env.has(key)) return key;
    }
    return null;
  };
  let name = null;
  let op = cond.op;
  let c = null;
  const leftName = subjectOf(cond.left);
  const rightName = subjectOf(cond.right);
  if (leftName !== null) {
    c = foldConstant(cond.right);
    name = leftName;
  } else if (rightName !== null) {
    c = foldConstant(cond.left);
    name = rightName;
    op = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==' }[cond.op];
  }
  if (name === null || c === null || !Number.isFinite(c)) return null;
  if (!want) {
    op = NEGATED_CMP[op];
    if (op === undefined) return null; // `==` negated is `!=`: not an interval
  }
  const cur = env.get(name);
  if (cur.isInt && op === '==' && !Number.isInteger(c)) return 'infeasible';
  const nm = narrow(name, Boolean(cur.isInt), op, c);
  if (!nm) return null;
  const lo = Math.max(cur.lo, nm.lo);
  const hi = Math.min(cur.hi, nm.hi);
  if (lo > hi) return 'infeasible';
  const out = cloneEnv(env);
  out.set(name, { lo, hi, isInt: Boolean(cur.isInt) });
  return out;
}

/**
 * Analyse an `if` statement. Returns the fallthrough environment after the
 * `if`, or null when every path through it returns (each return is recorded
 * in `returns` with the environment its path reached it under).
 *
 * Three soundness rules, in order:
 *   1. a condition the enclosure decides outright prunes the other branch;
 *   2. a branch whose refined domain is empty is not analysed at all;
 *   3. a branch that cannot be refined is analysed under the unrefined
 *      environment — a superset of its real inputs, so a proof there is a
 *      proof on the branch, and only precision is lost.
 * Fallthroughs from both branches join by interval hull.
 */
function analyseIf(stmt, env, returns) {
  let verdict = { verdict: 'unknown' };
  try {
    verdict = evalPredicate(stmt.test, env);
  } catch (e) {
    // A bare boolean identifier (or literal) is an undecidable-but-harmless
    // condition: both branches stay. Anything else the enclosure refuses
    // (a call, an index) is a refusal of the analysis, named as before.
    const harmless = stmt.test && (stmt.test.kind === 'Ident' || stmt.test.kind === 'Bool');
    if (!(e instanceof Outside) || !harmless) throw e;
  }
  const fallthroughs = [];
  const runBranch = (stmts, polarity) => {
    let branchEnv = refineEnv(env, stmt.test, polarity);
    if (branchEnv === 'infeasible') return;
    if (branchEnv === null) branchEnv = cloneEnv(env);
    const fall = analyseList(stmts || [], branchEnv, returns);
    if (fall) fallthroughs.push(fall);
  };
  if (verdict.verdict !== 'false') runBranch(stmt.then, true);
  if (verdict.verdict !== 'true') runBranch(stmt.else_ || [], false);
  if (fallthroughs.length === 0) return null;
  if (fallthroughs.length === 1) return fallthroughs[0];
  return hullEnv(fallthroughs[0], fallthroughs[1]);
}

/**
 * The names an expression reads, transitively through the dependencies
 * recorded when those bindings were made. Used to invalidate a local's
 * remembered defining expression when any name it (transitively) reads is
 * rebound: `let y = x + 1.0` copies a value, so `x = 0.0` afterwards
 * re-encloses nothing about y — re-evaluating y's expression under the new
 * binding would claim y's copy had changed with it.
 */
function exprDeps(expr, env) {
  const direct = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.kind === 'Ident' && typeof n.name === 'string') direct.add(n.name);
    if (n.kind === 'Field' && n.object && n.object.kind === 'Ident'
      && (n.object.name === 'cfg' || n.object.name === 'profile')) {
      direct.add(`${n.object.name}.${n.field}`);
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(expr);
  const deps = new Set(direct);
  const queue = [...direct];
  while (queue.length) {
    const key = queue.pop();
    const entry = env.get(key);
    if (entry && Array.isArray(entry.deps)) {
      for (const d of entry.deps) {
        if (!deps.has(d)) { deps.add(d); queue.push(d); }
      }
    }
  }
  return [...deps];
}

/** Drop the remembered expression of every entry that reads `name`. */
function invalidateDependents(env, name) {
  for (const [key, entry] of env) {
    if (key !== name && entry && entry.expr && Array.isArray(entry.deps) && entry.deps.includes(name)) {
      delete entry.expr;
    }
  }
}

/**
 * Walk a statement list, recording every `return` reached and the environment
 * its path carried. Returns the fallthrough environment, or null when no
 * path falls through (every path returned).
 */
function analyseList(stmts, envIn, returns) {
  let env = cloneEnv(envIn);
  const body = stmts || [];
  for (let i = 0; i < body.length; i += 1) {
    const s = body[i];
    if (!s || typeof s !== 'object') outside('a malformed statement');
    if (Object.hasOwn(UNANALYSABLE_STATEMENTS, s.kind)) outside(UNANALYSABLE_STATEMENTS[s.kind]);
    switch (s.kind) {
      case 'Let':
      case 'Assign': {
        const v = evalNumeric(s.expr, env);
        const deps = exprDeps(s.expr, env);
        // Rebinding `s.name` invalidates the remembered expressions of
        // locals that read it (they keep their bind-time interval, a
        // superset of every later refinement, because they hold copies).
        invalidateDependents(env, s.name);
        env.set(s.name, { ...v, expr: s.expr, deps });
        break;
      }
      case 'Return': {
        returns.push({ value: evalNumeric(s.expr, env), expr: s.expr, env: cloneEnv(env) });
        return null;
      }
      case 'If': {
        const fall = analyseIf(s, env, returns);
        if (!fall) return null;
        env = fall;
        break;
      }
      // A statement whose value nothing reads cannot change a numeric
      // interval; its effect on the *program* is not this analysis's concern.
      case 'PrintStmt':
      case 'ExprStmt':
      case 'Dim':
        break;
      default:
        outside(`the body uses '${s.kind}', which is outside the analysed fragment`);
    }
  }
  return env;
}

/**
 * Walk a body statement by statement, splitting at every `if` (nested
 * included): each edge refines the subject variable's interval, infeasible
 * and decided edges are pruned, and branch environments join by hull at the
 * merge. Returns every path's return value with the environment that path
 * reached it under. A postcondition is proved exactly when it is proved on
 * every path and refuted exactly when it fails on every path; the caller
 * decides, and a mixture stays `open`.
 */
function analyseBody(body, env) {
  const returns = [];
  analyseList(body, env, returns);
  if (returns.length === 0) outside('the body does not end with a return');
  return returns;
}

/**
 * Replace every `result` in a postcondition with the expression the body
 * returns.
 *
 * The substitution is what makes the predicate analysable: `ensures result >= x`
 * on `return x + 0.5` is the statement `x + 0.5 >= x` about the *program's*
 * expression, and the monotone-rounding rule needs the shape, not a value. It
 * is also what an interval analysis wants — the dependency between the two
 * sides survives substitution and is destroyed by reducing the body to one
 * number first.
 */
function substituteResult(node, expr) {
  if (!node || typeof node !== 'object') return node;
  if (node.kind === 'Ident' && node.name === 'result') return expr;
  switch (node.kind) {
    case 'Unary': return { ...node, operand: substituteResult(node.operand, expr) };
    case 'Binary': return { ...node, left: substituteResult(node.left, expr), right: substituteResult(node.right, expr) };
    case 'Cast': return { ...node, expr: substituteResult(node.expr, expr) };
    case 'Convert': return { ...node, expr: substituteResult(node.expr, expr) };
    case 'Call': return { ...node, args: (node.args || []).map((a) => substituteResult(a, expr)) };
    case 'Index': return { ...node, object: substituteResult(node.object, expr), index: substituteResult(node.index, expr) };
    default: return node;
  }
}

// ---------------------------------------------------------------------------
// The two entry points
// ---------------------------------------------------------------------------

function record(kind, subject, status, fields) {
  return { kind, subject, status, method: METHOD, ...fields };
}

/**
 * Discharge the postcondition of `contract` on `fn`.
 *
 * Returns a record with `status` in `proved`/`refuted`/`open` and, when the
 * verdict is not settled, a `reason` naming what stood in the way.
 */
export function provePostcondition(fn, contract) {
  const clause = contract.ensures;
  if (!clause) {
    return record('postcondition', null, 'open', { reason: 'the contract has no postcondition' });
  }
  const subject = describeExpr(clause);
  try {
    const { env, domain } = entryEnvFor(fn, contract.requires);
    const paths = analyseBody(fn.body, env);
    // A branched body returns along several paths; the postcondition is
    // proved exactly when every path proves it, and refuted exactly when
    // every path refutes it ("false for every input" means every path, not
    // one path). Each path is judged under the environment its branch
    // refinement reached, with the same substituted-then-plain order as the
    // straight-line fragment (the substitution is an equality, not an
    // approximation).
    const verdictOf = (path) => {
      const withResult = new Map(path.env);
      withResult.set('result', path.value);
      const substituted = substituteResult(clause, path.expr);
      let v = evalPredicate(substituted, withResult);
      if (v.verdict === 'unknown') {
        const plain = evalPredicate(clause, withResult);
        if (plain.verdict !== 'unknown') v = plain;
      }
      return v;
    };
    const verdicts = paths.map(verdictOf);
    const settled = (want) => verdicts.every((v) => v.verdict === want);
    if (settled('true')) {
      const margins = verdicts.map((v) => v.margin);
      const rules = new Set(verdicts.map((v) => v.rule).filter(Boolean));
      const becauses = new Set(verdicts.map((v) => v.because).filter(Boolean));
      return record('postcondition', subject, 'proved', {
        domain,
        margin: margins.every((m) => typeof m === 'number') ? Math.min(...margins) : null,
        rule: rules.size === 1 ? [...rules][0] : 'interval_enclosure',
        because: becauses.size === 1 ? [...becauses][0] : null,
        paths: verdicts.length,
      });
    }
    if (settled('false')) {
      return record('postcondition', subject, 'refuted', {
        domain, reason: 'false for every input in the analysed domain', paths: verdicts.length,
      });
    }
    const unknownVerdict = verdicts.find((v) => v.verdict === 'unknown');
    return record('postcondition', subject, 'open', {
      domain,
      reason: unknownVerdict
        ? unknownVerdict.why
        : 'the postcondition holds on some paths and fails on others',
      paths: verdicts.length,
    });
  } catch (e) {
    if (e instanceof Outside) return record('postcondition', subject, 'open', { reason: e.message });
    throw e;
  }
}

/**
 * Discharge a law's invariant over the spaces whose searches name it.
 *
 * A law is a predicate over `cfg`, so its domain is the declared box of the
 * space it is checked in — no body walk. Proving it means: for *every*
 * configuration in the box, not only the sampled ones, the invariant holds.
 */
export function proveInvariant(law, spaces) {
  if (!law.invariant) return record('invariant', null, 'open', { reason: 'the law has no invariant' });
  const subject = describeExpr(law.invariant);
  if (!spaces || spaces.length === 0) {
    return record('invariant', subject, 'open', {
      reason: 'no space declares a configuration for this law, so it has no domain to be true over',
    });
  }
  const verdicts = [];
  for (const space of spaces) {
    try {
      const env = new Map();
      const dims = [];
      for (const d of space.dims || []) {
        const lo = foldConstant(d.bounds?.lo);
        const hi = foldConstant(d.bounds?.hi);
        const isInt = typeof d.type === 'string' ? d.type === 'int' : d.type?.base === 'int';
        if (lo === null || hi === null) {
          outside(`'${d.name}' has bounds that are not compile-time constants`);
        }
        env.set(`cfg.${d.name}`, { lo, hi, isInt });
        dims.push({ name: `cfg.${d.name}`, lo, hi });
      }
      const v = evalPredicate(law.invariant, env);
      verdicts.push({ space: space.name, ...v, domain: domainText(dims) });
    } catch (e) {
      if (!(e instanceof Outside)) throw e;
      verdicts.push({ space: space.name, verdict: 'unknown', why: e.message, domain: `space '${space.name}'` });
    }
  }
  const statuses = new Set(verdicts.map((v) => v.verdict));
  const domains = verdicts.map((v) => `${v.space}: ${v.domain}`).join('; ');
  if (statuses.size === 1 && statuses.has('true')) {
    const margins = verdicts.map((v) => v.margin).filter((m) => typeof m === 'number');
    const settled = verdicts.every((v) => v.rule) && new Set(verdicts.map((v) => v.rule)).size === 1;
    return record('invariant', subject, 'proved', {
      domain: domains,
      margin: margins.length === verdicts.length ? Math.min(...margins) : null,
      rule: settled ? verdicts[0].rule : 'interval_enclosure',
      because: verdicts[0].because ?? null,
    });
  }
  if (statuses.size === 1 && statuses.has('false')) {
    return record('invariant', subject, 'refuted', {
      domain: domains, reason: 'false for every configuration in the analysed box',
    });
  }
  const open = verdicts.find((v) => v.verdict === 'unknown');
  return record('invariant', subject, 'open', {
    domain: domains,
    reason: open ? open.why : 'the invariant is true for some configurations in the box and false for others',
  });
}
