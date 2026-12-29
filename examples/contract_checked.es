// A `contract` is checked *and*, here, proved. Both engines evaluate `requires`
// at every call and `ensures` on the value the body returns, with the same
// sentence when a clause is false. On top of that, the static analysis
// (src/discharge.mjs, docs/ESIR-v0.2.md §1.22) settles this postcondition for
// every input in the domain the precondition allows: `result >= x` on a body of
// `x + 0.5` follows from round-to-nearest being monotone, so `check` reports
// `proofs: 1 proved` and `module.contracts[].proof.status` is `proved`.
// The runtime check stays — a proof about a domain is not a licence to drop the
// guard for the call that arrives outside it.
contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}

fn step(x: real) -> real {
  return x + 0.5
}

space pacing {
  rate: real in [0.0, 1.0]
}

eigenstate {
  space pacing
  minimize step(cfg.rate) as effort
  mode one
}

fn main {
  print step(0.25)
}
