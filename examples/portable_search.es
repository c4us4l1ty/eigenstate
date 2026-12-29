// Eigenstate example: a program with no functions, no records and no stores —
// the subset the second backend (C) lowers.
//
// The Rust backend is not the point of the language; ESIR is. `compile
// --backend c` reads the same IR and emits C99, and the binary prints the same
// evidence record: same sampled grid, same admissibility counts, same chosen
// configuration, same lineage digest. `tests/backend_conformance.test.mjs` runs
// one table of obligations against every backend, so "a backend can be written
// against ESIR alone" is checked rather than asserted.
//
// The search: a bracket plate 0.05..0.30 m thick and 0.02..0.15 m wide, cost
// proportional to thickness^2 * width, with a stiffness floor of 1e-3. Two
// objectives (price and mass) give a small Pareto front rather than a single
// winner — the mode the C backend has to reduce correctly, not just enumerate.

profile bench {
    margin: real = 0.005
}

space plate {
    thickness: real in [0.05, 0.30]
    width: real in [0.02, 0.15]
}

constraint stiff {
    cfg.thickness * cfg.thickness * cfg.thickness * cfg.width >= 0.001
}

constraint wide_enough {
    cfg.width - profile.margin >= 0.02
}

eigenstate {
    space plate
    profile bench
    subject to [stiff, wide_enough]
    minimize cfg.thickness * cfg.thickness * cfg.width as price
    maximize cfg.thickness * cfg.thickness * cfg.thickness * cfg.width as stiffness
    strategy grid
    mode pareto
    limit 4
}
