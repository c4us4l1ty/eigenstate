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

// ---------------------------------------------------------------------------
// The transcendental builtins
// ---------------------------------------------------------------------------
//
// The certified interpreter and the emitted Rust backend use these enclosure
// rules for `exp`, `log`, `sin` and `cos`. The generated Rust embeds the V8
// fdlibm scalar translation as well, so its interval endpoints and exact
// incumbent evaluations do not depend on the host Rust libm.
//
// Two facts make these enclosures cheap and sound:
//
//   * `exp` and `log` are monotone, so the image of a box is the images of its
//     two ends. Widening each end by one float is the whole proof obligation.
//   * `sin` and `cos` are periodic and bounded by 1 in absolute value. Inside
//     one period the image of an interval is the image of its ends *unless* the
//     interval straddles a critical point (a maximum or a minimum), in which
//     case that bound is attained inside the box and must be part of the
//     enclosure. A box wider than a full period contains a critical point of
//     both kinds and is enclosed by [-1, 1].
//
// The rounding is the same discipline as everywhere else in this file: the low
// end goes down, the high end goes up, and an end that is exactly representable
// (0, 1, ±Infinity) is left alone so the enclosure does not grow for nothing.

/** Widen a computed bound outward, unless it is exact by construction. */
const downTo = (x) => (x === 0 || !Number.isFinite(x) ? x : nextDown(x));
const upTo = (x) => (x === 0 || !Number.isFinite(x) ? x : nextUp(x));

const TWO_PI = 2 * Math.PI;

// A phase is an irrational multiple of pi.  Testing `phase + k * period`
// with ordinary floating-point multiplication can therefore miss a critical
// point exactly at a box edge.  Work with an outward enclosure of that point
// instead: if it is not definitely outside the box, retain the corresponding
// +/-1 bound.  The candidate range is padded by two integers, and the
// representable-integer limit makes the padding conservative even when the
// input coordinates are large.  Very large coordinates simply get the full
// [-1, 1] enclosure, which is always sound.
const PHASE_INTEGER_LIMIT = 2 ** 50;

function containsPhase(lo, hi, phase, period) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return true;
  const qLo = (lo - phase) / period;
  const qHi = (hi - phase) / period;
  if (!Number.isFinite(qLo) || !Number.isFinite(qHi)
      || Math.abs(qLo) > PHASE_INTEGER_LIMIT || Math.abs(qHi) > PHASE_INTEGER_LIMIT) return true;
  const first = Math.floor(qLo) - 2;
  const last = Math.ceil(qHi) + 2;
  // A box narrower than a period has only a few candidates.  If rounding or a
  // caller supplied an unusual interval made that assumption fail, widen.
  if (last - first > 16) return true;
  const periodIv = iv(nextDown(period), nextUp(period));
  const phaseIv = phase === 0 ? singleton(0) : iv(nextDown(phase), nextUp(phase));
  for (let k = first; k <= last; k++) {
    // add/scale round outward, so this interval contains the exact real
    // phase + k*period (up to the enclosure of the mathematical constants).
    const point = add(phaseIv, scale(periodIv, k));
    if (!(point.hi < lo || point.lo > hi)) return true;
  }
  return false;
}

/**
 * Enclosure of e^x. Strictly increasing, so the image is [e^lo, e^hi]; a box
 * that reaches -Infinity has image [0, …] exactly.
 */
export function expI(a) {
  if (Number.isNaN(a.lo) || Number.isNaN(a.hi)) return WHOLE();
  return iv(downTo(Math.exp(a.lo)), upTo(Math.exp(a.hi)));
}

/**
 * Enclosure of ln x on the part of the box where it is defined. The real log is
 * undefined at <= 0, so a box that reaches 0 has no lower end at all (−∞); a box
 * entirely at or below 0 carries no information and gets WHOLE, which prunes
 * nothing. Answering with a finite enclosure there would be the one thing an
 * enclosure may never do: exclude a value the expression actually takes.
 */
export function logI(a) {
  if (Number.isNaN(a.lo) || Number.isNaN(a.hi)) return WHOLE();
  if (a.hi <= 0) return WHOLE();
  const hi = upTo(Math.log(a.hi));
  if (a.lo <= 0) return iv(-Infinity, hi);
  return iv(downTo(Math.log(a.lo)), hi);
}

/** Enclosure of sin x over `a` (see the two facts above). */
export function sinI(a) {
  if (Number.isNaN(a.lo) || Number.isNaN(a.hi)) return WHOLE();
  if (!Number.isFinite(a.lo) || !Number.isFinite(a.hi) || a.hi - a.lo >= TWO_PI) return iv(-1, 1);
  let lo = Math.sin(a.lo);
  let hi = Math.sin(a.hi);
  let min = Math.min(lo, hi);
  let max = Math.max(lo, hi);
  if (containsPhase(a.lo, a.hi, Math.PI / 2, TWO_PI)) max = 1;
  if (containsPhase(a.lo, a.hi, -Math.PI / 2, TWO_PI)) min = -1;
  return iv(downTo(min), upTo(max));
}

/** Enclosure of cos x over `a` (maximum at 0 modulo 2pi, minimum at pi). */
export function cosI(a) {
  if (Number.isNaN(a.lo) || Number.isNaN(a.hi)) return WHOLE();
  if (!Number.isFinite(a.lo) || !Number.isFinite(a.hi) || a.hi - a.lo >= TWO_PI) return iv(-1, 1);
  const ends = [Math.cos(a.lo), Math.cos(a.hi)];
  let min = Math.min(ends[0], ends[1]);
  let max = Math.max(ends[0], ends[1]);
  if (containsPhase(a.lo, a.hi, 0, TWO_PI)) max = 1;
  if (containsPhase(a.lo, a.hi, Math.PI, TWO_PI)) min = -1;
  return iv(downTo(min), upTo(max));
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
