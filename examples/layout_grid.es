// M1 realization-core witness: the same finite search is decoded through
// independent AoS and SoA grid representations, in both compiled backends
// (docs/ESIR-v0.2.md §1.41). One decoder walks the position forwards from
// compile-time strides, the other backwards from the sample lists; the search
// evaluates through the representation each configuration selected, and the two
// decoders are compared on every evaluated position before any of them runs.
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
