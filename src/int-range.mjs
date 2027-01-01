// Eigenstate — what a real-to-int conversion does when the result has no int
// value: one rule, three readers.
//
// `floor`, `ceil` and `round` are the only builtins that return an `int`
// (docs/ESIR-v0.2.md §1.31), and an `int` is a 64-bit integer in every engine:
// both compiled backends hold it as `i64`, and the checker refuses an integer
// literal outside ±2^53 because that is the range a double holds exactly. Two
// arguments have no `int` value at all:
//
//   * a NaN — it is not a number, and printing `NaN` for a value of type `int`
//     is a claim the type does not make;
//   * a real outside ±(2^63 − 1) — the widest an `i64` goes. Rust's `as i64`
//     saturates there, C's cast is undefined behaviour, and the interpreter's
//     numbers are doubles, which cannot represent `2^63 − 1` at all. A saturating
//     answer is a value the program did not ask for, and three engines would
//     have to pick the same wrong one.
//
// So all three refuse, with the sentence from this module. `src/contract.mjs`
// sets the precedent and states the reason: a string built in two places drifts.
// The *value* is deliberately absent for the same reason it is absent from a
// contract sentence — formatting a float identically in JavaScript, Rust and C
// is a parity hazard, and which builtin and which of the two causes is the
// useful part.

/**
 * The sentence a real-to-int conversion produces when the result has no `int`
 * value.
 *
 * @param {string} builtin `floor`, `ceil` or `round`
 * @param {'nan'|'range'} reason which of the two has no `int` value
 */
export function intRangeMessage(builtin, reason) {
  const what = reason === 'nan'
    ? 'the value is NaN, which has no int value'
    : 'the value is outside the int range ±(2^53 - 1), so it has no int value';
  return `builtin '${builtin}': ${what}`;
}

/**
 * The sentence integer arithmetic produces when its result leaves the range.
 *
 * The same rule covers both: a value outside ±(2^53 − 1) is not an `int`
 * whether a conversion produced it or `+`/`-`/`*` did, and the operands are
 * absent for the same reason (`src/contract.mjs`).
 *
 * @param {string} op `'+'`, `'-'` or `'*'`
 */
export function intArithmeticMessage(op) {
  return `int arithmetic: '${op}' produced a value outside the int range ±(2^53 - 1)`;
}

/**
 * The sentence integer modulo produces when the divisor is zero.
 *
 * A zero divisor that is a literal is refused by the checker (`ES0301`); one
 * that is a value reaches the engines, and it used to reach three different
 * fates — a reported error in the interpreter, a panic in Rust (exit 101, with
 * a panic frame around the same words) and a `SIGFPE` in C, which prints
 * nothing at all.
 */
export function intModuloMessage() {
  return 'integer modulo by zero';
}
