// M1 realization-core witness: the same finite search is decoded through
// independent AoS and SoA grid representations in the native backend.
space grid {
    x: int in [0, 2]
    layout: layout { aos, soa }
}

constraint non_negative { cfg.x >= 0 }

eigenstate {
    space grid
    subject to [non_negative]
    minimize cfg.x as x
    strategy grid
    mode all
}
