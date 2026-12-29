// Snapshot fixture: the two lowering features added with ESIR v0.2 — a declared
// cost model and an explicit subsampling strategy — together in one program.
// tests/codegen_snapshot.test.mjs keeps the emitted Rust byte-stable.
space s {
    kind: enum { fast, exact }
    n: int in [1, 12]
}
constraint sane { cfg.n >= 2 }
cost work_model {
    unit: "iteration_equivalent"
    calibration: "none"
}
eigenstate {
    space s
    subject to [sane]
    cost work_model
    strategy subsample 5
    minimize cfg.n * 1.0 as work
    maximize cfg.n * 2.0 as throughput
    mode pareto
    limit 2
    evidence full
}
fn main {
    print "fixture"
}
