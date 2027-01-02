// A service, its capability gate, and the fact that both engines run the same
// method bodies.
//
// `service` groups methods under a capability gate (docs/SYNTAX-v0.2.md §4.6):
// `telemetry requires [net]` means every call to one of its methods must come
// from a body that holds `net` — a `fn ... requires [net]` list or a `scope`
// grant. That gate is the *checker's*, decided at the call site (`ES0502`)
// before either engine runs, so at run time a method call is a call to a body
// defined exactly once: there is no dispatch, and nothing is replaceable
// (`provide` records an intent and returns).
//
// Until docs/ESIR-v0.2.md §1.39 both native backends refused the declaration by
// name, while the interpreter ran the same bodies — a divergence, not a
// boundary. Both now emit each method under a mangled name and call it
// directly, so this program prints `2 8 10` and erases the same bits in all
// three engines (the `admit` inside `telemetry.sample` is charged once, where
// it runs).
capability net { connect(url) }

service clock {
  fn tick(k: int) -> int {
    return k + 1
  }
}

service telemetry requires [net] {
  fn reading(k: int) -> int {
    return clock.tick(k)
  }
  // A method may call a sibling by its bare name; the interpreter resolves it
  // inside the method's own environment before any global function, so the IR
  // lowering does the same and the call is still a direct call to one function.
  fn sample(k: int) -> int {
    admit observed = reading(k)
    return observed * 2
  }
}

// A body that holds `net` may call the gated service; `main` holds the
// program's whole authority, so it may too.
fn poll(k: int) -> int requires [net] {
  return telemetry.sample(k)
}

fn main {
  print clock.tick(1)
  print poll(3)
  print telemetry.sample(4)
}
