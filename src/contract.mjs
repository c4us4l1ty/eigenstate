// Eigenstate — contract violation messages.
//
// One owner for the two sentences a failed contract produces, for the same
// reason `src/budget.mjs` owns the budget sentence: the interpreter and the
// emitted binary must be unable to disagree about *which* clause failed, and a
// string built in two places drifts.
//
// The sentence quotes the clause text the checker recorded (`decl.contract`),
// so what a reader sees is the predicate the author wrote — not a re-rendering
// of it, and not a value. Argument and result values are deliberately absent:
// formatting a float identically in JavaScript and Rust is a parity hazard, and
// the failing clause is the useful part.

/**
 * @param {'requires'|'ensures'} kind which clause failed
 * @param {string} contract the contract's name
 * @param {string} fn the function the contract is attached to
 * @param {string} clause the clause text, as written
 */
export function contractMessage(kind, contract, fn, clause) {
  if (kind === 'requires') {
    return `contract '${contract}': requires '${clause}' is false at a call to '${fn}'`;
  }
  return `contract '${contract}': ensures '${clause}' is false for the value '${fn}' returned`;
}
