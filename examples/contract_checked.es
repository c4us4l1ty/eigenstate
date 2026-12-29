// A `contract` is checked, not proved. Both engines evaluate `requires` at
// every call and `ensures` on the value the body returns, with the same
// sentence when a clause is false — and the IR keeps a `proof` obligation open,
// because a clause checked on the values that occurred is evidence, not a
// theorem about every input.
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
