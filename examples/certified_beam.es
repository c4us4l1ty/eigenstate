// Eigenstate example: a search that proves something about the points it did
// not evaluate.
//
// Every other strategy in this repository answers "which of the points I looked
// at was best". At resolution 16 the beam space below is 17 x 17 = 289 grid
// points, and a grid run would report the best of those 289 — with nothing said
// about the other configurations in the box, which are uncountably many, since
// both dimensions are real.
//
// `strategy certify` answers a different question. It partitions the space into
// boxes, encloses the objective over each box with outward-rounded interval
// arithmetic, and discards a box only when the enclosure proves nothing inside
// it can beat the best point found so far. When no box survives, no
// configuration in the entire space beats the reported one by more than the
// tolerance — and the report carries that bound, not a claim about 289 samples.
//
// The optimum here is on a constraint boundary, which is exactly where a grid
// is weakest. The section is a rectangle h x w with stiffness proportional to
// h^3 w; the constraint demands h^3 w >= 2e-4. Minimizing area h*w subject to
// that pushes w down to its floor of 0.02 and then h to the point where
// h^3 * 0.02 = 2e-4, i.e. h = 0.01^(1/3) = 0.215443... The analytic answer is
// 0.0043088...; the search reports a point just above it together with a proven
// gap of at most 1e-5, in ~100 boxes and ~330 exact evaluations, none of which
// is a sample of a grid the search was restricted to.
//
// Run it with `eigenstate solve examples/certified_beam.es`. The native backend
// refuses this program by name: branch and bound is a search algorithm, not a
// sampler knob, and `eigenstate compile --support` says so before any Rust
// toolchain is involved.

space beam {
    // Section dimensions, in metres.
    h: real in [0.05, 0.30]
    w: real in [0.02, 0.15]
}

// Bending stiffness, taken proportional to h^3 w (a rectangular section's
// second moment of area is h^3 w / 12, and the constant is folded into the
// bound so the constraint reads as a requirement rather than a formula).
constraint stiff_enough {
    cfg.h * cfg.h * cfg.h * cfg.w >= 0.0002
}

eigenstate {
    space beam
    subject to [stiff_enough]
    minimize cfg.h * cfg.w as area
    // Tolerance 1e-5: the report promises that nothing in the space is smaller
    // than the reported area by more than this, and checks that promise.
    strategy certify 0.00001
    mode one
}
