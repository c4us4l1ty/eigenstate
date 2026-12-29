// Eigenstate example: a design-space search with constraints, an objective,
// and thermodynamic accounting. This is the capability Rust cannot express
// without hand-writing each candidate: declare the space once, and the
// compiler searches it for admissible eigenstates with evidence.

// A design space: the dimensions of variation for a simple thermal system.
space thermal {
    conductivity: real in [0.1, 2.0]
    thickness: real in [0.01, 0.5]
    area: real in [0.5, 4.0]
}

// A constraint: the thermal resistance must not exceed a bound.
// R = thickness / (conductivity * area)
constraint reasonable {
    cfg.thickness / (cfg.conductivity * cfg.area) <= 2.0
}

// A constraint: all dimensions must be positive (always true here, but
// demonstrates composable constraints).
constraint positive {
    cfg.conductivity > 0 && cfg.thickness > 0 && cfg.area > 0
}

// Search the space: minimize thermal resistance (best insulation).
eigenstate {
    space thermal
    subject to [reasonable, positive]
    minimize cfg.thickness / (cfg.conductivity * cfg.area)
    mode pareto
    limit 3
    evidence full
}

fn main {
    print "eigenstate thermal design-space search"
}
