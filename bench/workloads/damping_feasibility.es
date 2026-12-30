// I2 regime-A feasibility workload, derived from examples/budgeted_search.es.
//
// The physical space and the stable predicate are unchanged. This search is an
// objective-free full-grid feasibility scan: it reports every admissible
// (gain, damping) pair instead of optimizing one objective. That makes the
// constraint's damping-only dependency visible without charging unrelated
// objective work to the constraint-reuse measurement. It is not a wall-clock
// speedup claim; the companion benchmark counts evaluated expression nodes.

space sweep {
    gain: real in [0.5, 1.5]
    damping: real in [0.05, 0.5]
}

constraint stable {
    cfg.damping >= 0.1
}

eigenstate {
    space sweep
    subject to [stable]
    mode all
    strategy grid
}
