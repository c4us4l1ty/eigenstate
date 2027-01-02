// A certified recipe under a profile's standard (docs/ESIR-v0.2.md §1.54).
//
// A two-part mix is described by its fractions `a` and `b` of two ingredients.
// The batch has to meet a *purity* floor, and the floor is a property of the
// grade being produced — so it is a profile field, not a literal. The cost is
// linear in the fractions, which leaves the optimum on the constraint and gives
// the search something with a closed form to check itself against:
//
//   minimize 2a + 3b  subject to  a*b >= 0.15,  a, b in [0, 1]
//
// The minimum sits *on* the hyperbola, not at a corner: substituting b = 0.15/a
// gives 2a + 0.45/a, whose derivative 2 - 0.45/a² vanishes at a = sqrt(0.225) =
// 0.4743…, so b = 0.3162… and the cost is 1.8973666… — an irrational number no
// sample will ever land on, which is why the search has to narrow rather than
// sample. `tests/known_optima.test.mjs` pins it against this closed form in three
// engines.
//
// Two things this program exists to state:
//
//   * `certify` bounds the *whole* square, not the sampled points, so the answer
//     comes with a proven gap rather than with the sentence "over the points I
//     looked at" — and it proves it in three engines (interpreter, Rust, C).
//   * `profile.min_product` is a compile-time constant, so the constraint carries
//     an inverse rule (`a*b >= 0.15` is in the HC4 subset) and the record says so:
//     `narrowing: purity(inverse_rules)`. Written before §1.50 the same program
//     reported `bisection_only`.
//   * This is the program that found §1.55: before that fix the search returned
//     (0.5, 0.3) — cost 1.9, which is 2.6e-3 above the true optimum — and
//     certified it as optimal, because the pruning rule discarded exactly the
//     boxes that were entirely better than the incumbent. `npm run run examples/
//     certified_mixer.es` now prints 1.8973681…, and the gap it quotes is a bound
//     on every configuration in the square rather than on the boxes that survived.
profile grade_b { min_product: real = 0.15 }

space mix {
  a: real in [0.0, 1.0]
  b: real in [0.0, 1.0]
}

constraint purity {
  cfg.a * cfg.b >= profile.min_product
}

eigenstate {
  space mix
  profile grade_b
  subject to [purity]
  minimize 2.0 * cfg.a + 3.0 * cfg.b as expense
  strategy certify 0.0001
  mode one
}

fn main {
  print "mix certified"
}
