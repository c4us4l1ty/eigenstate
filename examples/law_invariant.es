// A `law` is a named predicate, and the minimal enforceable one: both engines
// evaluate the invariant for every configuration a search over the named space
// visits, and only configurations that satisfy it can be returned.
//
// The IR also *tries* to prove it (src/discharge.mjs, docs/ESIR-v0.2.md §1.22),
// and here the answer is `open` — honestly so: `payload` may be up to 100 while
// the right-hand side of the invariant never exceeds 60 over this box, so the
// predicate is true for some configurations and false for others. `check` prints
// `proofs: 1 open` and the record names the two enclosures that stopped it. A
// law whose invariant does hold over the whole box comes back `proved`; one that
// holds nowhere comes back `refuted` and warns (ES0406).
space envelope {
  altitude: real in [200.0, 400.0]
  payload: real in [0.0, 100.0]
}

law payload_envelope {
  invariant { cfg.payload <= 60.0 - 0.1 * (cfg.altitude - 200.0) }
}

eigenstate {
  space envelope
  subject to [payload_envelope]
  maximize cfg.altitude
  mode one
}

fn main {
  print "law: checked per configuration in both engines"
}
