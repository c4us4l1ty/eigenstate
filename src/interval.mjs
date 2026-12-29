// Interval arithmetic with outward rounding.
//
// Why this exists: `grid` and `subsample` both answer "which of the points I
// looked at was best", and neither can say anything about the points it did not
// look at. A search that claims more than that needs an *enclosure*: a pair of
// numbers that is guaranteed to contain every value the expression takes over a
// whole box of configurations. Branch and bound (§ src/certify.mjs) discards a
// box only when the enclosure says nothing inside it can beat the best point
// found so far, so the enclosure must err outward, always.
//
// Rounding discipline: every operation rounds its lower end *down* and its
// upper end *up* by one representable float, so the result contains the exact
// real-arithmetic image. That is the standard and the only affordable choice;
// it is conservative, and a 1-ulp error in the enclosure's width costs pruning
// power, never soundness.
//
// What this does NOT do is bound the accumulated rounding of a chain of
// floating-point operations. See docs/ESIR-v0.2.md §1.13 for the exact claim and
// the exact non-claim.

const f64 = new Float64Array(1);
const u64 = new BigUint64Array(f64.buffer);

/** The next float strictly greater than `x` (IEEE-754 total order, no NaN). */
export function nextUp(x) {
  if (Number.isNaN(x)) return NaN;
  if (x === Infinity) return Infinity;
  if (x === -Infinity) return -Number.MAX_VALUE;
  if (x === 0) return Number.MIN_VALUE; // nextafter(±0, +Infinity)
  f64[0] = x;
  u64[0] = x > 0 ? u64[0] + 1n : u64[0] - 1n;
  return f64[0];
}

/** The next float strictly less than `x`. */
export function nextDown(x) {
  if (Number.isNaN(x)) return NaN;
  if (x === -Infinity) return -Infinity;
  if (x === Infinity) return Number.MAX_VALUE;
  if (x === 0) return -Number.MIN_VALUE;
  f64[0] = x;
  u64[0] = x > 0 ? u64[0] - 1n : u64[0] + 1n;
  return f64[0];
}

/**
 * An interval [lo, hi], inclusive.
 *
 * A point (lo === hi) is a legitimate interval: that is how a box of zero width,
 * a literal and a `profile` field are carried. `WHOLE` is the honest answer
 * whenever an operation cannot be enclosed tightly; it prunes nothing, which is
 * the correct behaviour for "I do not know".
 */
export function iv(lo, hi) {
  return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
}

export const WHOLE = () => iv(-Infinity, Infinity);
export const singleton = (x) => iv(x, x);

export const isEmpty = (a) => a.lo > a.hi;
export const isPoint = (a) => a.lo === a.hi;
export const containsZero = (a) => a.lo <= 0 && a.hi >= 0;
export const contains = (a, x) => a.lo <= x && x <= a.hi;
export const width = (a) => (Number.isFinite(a.hi - a.lo) ? a.hi - a.lo : Infinity);
export const mid = (a) => (Number.isFinite(a.lo) && Number.isFinite(a.hi) ? a.lo + (a.hi - a.lo) / 2 : a.lo);

export function add(a, b) {
  return iv(nextDown(a.lo + b.lo), nextUp(a.hi + b.hi));
}

export function sub(a, b) {
  return iv(nextDown(a.lo - b.hi), nextUp(a.hi - b.lo));
}

export function neg(a) {
  return iv(-a.hi, -a.lo);
}

/** Multiply an interval by a constant (unit conversion: a positive factor). */
export function scale(a, k) {
  const p = a.lo * k;
  const q = a.hi * k;
  if (Number.isNaN(p) || Number.isNaN(q)) return WHOLE();
  return k >= 0 ? iv(nextDown(p), nextUp(q)) : iv(nextDown(q), nextUp(p));
}

export function mul(a, b) {
  // Enclose the four corner products, then widen. Fast paths avoid the
  // nextDown/nextUp cost for the common case of a point operand.
  const p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
  let lo = Math.min(...p);
  let hi = Math.max(...p);
  if (Number.isNaN(lo) || Number.isNaN(hi)) return WHOLE();
  // 0 * ±Infinity is NaN; the true image of a box containing 0 times an
  // unbounded box is unbounded, which WHOLE already represents.
  lo = nextDown(lo);
  hi = nextUp(hi);
  return iv(lo, hi);
}

export function divi(a, b) {
  if (containsZero(b)) return WHOLE(); // division by an interval spanning 0 is unbounded
  const p = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
  let lo = Math.min(...p);
  let hi = Math.max(...p);
  if (Number.isNaN(lo) || Number.isNaN(hi)) return WHOLE();
  return iv(nextDown(lo), nextUp(hi));
}

export function absI(a) {
  if (a.lo >= 0) return a;
  if (a.hi <= 0) return neg(a);
  return iv(0, Math.max(-a.lo, a.hi));
}

export function minI(a, b) {
  return iv(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi));
}

export function maxI(a, b) {
  return iv(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi));
}

export function sqrtI(a) {
  // The real square root is only defined on [0, ∞). A box that reaches
  // negative values has no image to enclose (the interpreter yields NaN), so
  // the only sound answer is "no information".
  if (a.lo < 0) return WHOLE();
  if (a.hi < 0) return WHOLE();
  return iv(nextDown(Math.sqrt(a.lo)), nextUp(Math.sqrt(a.hi)));
}

export function powInt(a, n) {
  if (n === 0) return singleton(1);
  if (n < 0) return divi(singleton(1), powInt(a, -n));
  // Repeated multiplication is sound but loose for even powers of boxes that
  // span 0; the even case is tightened from below because x^2 >= 0.
  let acc = singleton(1);
  for (let i = 0; i < n; i++) acc = mul(acc, a);
  if (n % 2 === 0 && acc.lo < 0) acc = iv(0, acc.hi);
  return acc;
}

/** True when every element of `a` is strictly less than every element of `b`. */
export const strictlyBelow = (a, b) => a.hi < b.lo;
/** True when the intervals share at least one point. */
export const overlaps = (a, b) => a.lo <= b.hi && b.lo <= a.hi;
