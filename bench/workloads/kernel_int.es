// Fixed-point (integer-only) kernel case for the footprint
// kernel-class measurement (ARCHITECTURE-v1 §12): an integer search
// with no functions, records, or stores — the subset both backends
// lower — measured with evidence compiled out (`--evidence none`),
// so the binary is a pure numeric kernel with no I/O.
//
// This file is a measurement fixture for bench/footprint.mjs, not a
// corpus workload: it lives with bench/workloads/ like
// damping_feasibility.es.

space taps {
    depth: int in [1, 8]
    width: int in [1, 8]
}

constraint bounded {
    cfg.depth * cfg.width <= 32
}

eigenstate {
    space taps
    subject to [bounded]
    minimize cfg.depth * cfg.depth * cfg.width as taps_cost
    mode one
    limit 1
}
