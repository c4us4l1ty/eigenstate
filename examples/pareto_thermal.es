// Eigenstate example: multi-objective Pareto search over a design space
// with a target profile.
//
// The thermal space from examples/design_space.es, searched under the
// `phone` profile (resistance bound read from the profile). Two objectives
// genuinely trade off here: minimizing thermal resistance favors large
// area, while minimizing material (area) favors small area — no single
// configuration is best at both, so mode pareto returns the non-dominated
// front instead of a scalarized winner. At resolution 8 the front has
// nine points, one per sampled area: the least-resistance configuration
// for that area. Raising area lowers resistance until the material cost
// dominates the trade; the front makes that exchange rate explicit
// instead of hiding it inside a weighted sum.
//
// Compare with design_space.es, which scalarizes to a single objective
// (minimize resistance) and returns the single extremal point.

space thermal {
    conductivity: real in [0.1, 2.0]
    thickness: real in [0.01, 0.5]
    area: real in [0.5, 4.0]
}

// Target profile: the resistance bound this search runs under.
profile phone {
    max_resistance: real = 2.0
}

constraint reasonable {
    cfg.thickness / (cfg.conductivity * cfg.area) <= profile.max_resistance
}

constraint positive {
    cfg.conductivity > 0 && cfg.thickness > 0 && cfg.area > 0
}

eigenstate {
    space thermal
    profile phone
    subject to [reasonable, positive]
    minimize cfg.thickness / (cfg.conductivity * cfg.area) as resistance
    minimize cfg.area as material
    mode pareto
    limit 32
    evidence full
}

fn main {
    print "pareto thermal design-space search (resistance vs material)"
}
