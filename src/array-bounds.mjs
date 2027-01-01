// One sentence for an index that is not in the array (docs/ESIR-v0.2.md §1.33).
//
// The same failure had three fates: the interpreter reported the sentence and
// exited 1; Rust detected it and `panic!`ed, so the same words arrived wrapped
// in a panic frame with exit 101; C did not check at all, read past the end of
// the struct and printed whatever memory held — undefined behaviour that
// happened to print `0` and exit 0 on this machine. An out-of-range index is a
// program that stops, not a value, and not a signal.
//
// The index and the length are interpolated: both are `int`s, and §1.28 already
// guarantees that three engines spell an integer identically, so the values are
// safe in the sentence (unlike a float, which is why `src/contract.mjs` omits
// them). The emitters pass format placeholders instead of numbers —
// `indexBoundsMessage('{}', '{}')` gives the Rust `format!` template and
// `indexBoundsMessage('%lld', '%lld')` the C one — so the wording has exactly
// one owner and each engine only supplies the shape it needs.

/**
 * The sentence an out-of-range index produces, in every engine.
 *
 * @param {number|string} index the index that was used
 * @param {number|string} length the array's length
 */
export function indexBoundsMessage(index, length) {
  return `index ${index} is out of bounds for an array of length ${length}`;
}
