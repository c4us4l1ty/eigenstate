// Eigenstate example: a unit sum that the checker refuses.
//
// `real<km>` and `real<m>` are both dimension `L`, so nothing about the
// dimensions is wrong here — which is exactly why an untyped implementation
// would compile this, add 1 to 500, and print 501. The checker refuses the sum
// and states the fix, because exactly one unit would normally survive it and
// choosing one silently is a guess about what the author meant.
//
// `eigenstate check examples/units_mixed_refused.es` reports:
//
//   operator '+': cannot combine real<km> and real<m> — same dimension,
//   different units; convert one of them first,
//   e.g. 'let b_in_km: real<km> = b'
//
// The repair is the `let` in the comment: converting at a declared type is what
// the language does convert (see examples/units_and_conversion.es), so the
// author's intent is written down rather than inferred.

fn main {
    let a: real<km> = 1.0
    let b: real<m> = 500.0
    let total = a + b // refused: km + m
    // let b_in_km: real<km> = b
    // let total = a + b_in_km
    print total
}
