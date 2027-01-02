// A certified search over a transcendental objective, in every engine
// (docs/ESIR-v0.2.md §1.42). What `certify` proves here is not "we sampled the
// grid and this looked smallest": it is a bound with a gap, over enclosures that
// are the same three times — the interpreter's, the emitted Rust binary's and the
// emitted C binary's — because the transcendental *enclosure* rules wrap fdlibm's
// endpoints, which all three engines share (the scalar functions since §1.29).
//
// The objective is intentionally one whose minimum is interior and whose
// enclosure needs the phase rule: `sin` has a critical point inside the box, so a
// naive "images of the two ends" enclosure would be unsound rather than merely
// loose, and the rule that retains ±1 when the box straddles a critical point is
// what makes the bound a bound.
space span { x: real in [0.5, 2.5] }

eigenstate {
    space span
    minimize exp(-cfg.x) + sin(cfg.x) as f
    strategy certify 0.001
    mode one
}
