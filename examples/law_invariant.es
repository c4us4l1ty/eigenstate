// A `law` is a named predicate, and the minimal enforceable one: both engines
// evaluate the invariant for every configuration a search over the named space
// visits, and only configurations that satisfy it can be returned. What the
// engines do *not* do is prove it — the IR records the invariant as
// `runtime_checked` and the proof obligation as `registered`, so a reader can
// tell a checked predicate from a theorem.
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
