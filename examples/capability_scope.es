// A scope: a body that runs with the authority its grant names — and no more.
//
// `src/check.mjs` type-checks the body with `held` narrowed to the grant, so a
// gated call the grant does not cover is refused at check time, with the scope
// named in the message. `src/runtime.mjs` builds the body's service registry
// from the services whose `requires` list the grant covers, so the interpreter
// executes the body with exactly the authority the checker proved it has — the
// body is statically checked, not merely registered.
//
// Authority narrows, never widens. A scope cannot grant a capability the
// program does not declare, and cannot hand authority back out. Delegation by
// value and revocation are not implemented (docs/ESIR-v0.2.md §3).
//
// Both compiled backends run it (docs/ESIR-v0.2.md §1.40): the body is emitted
// as one function, `eig_scope_narrow`, called before the user's `main`, in
// source order. The grant needs nothing at run time because the checker decided
// every call in the body already — the interpreter's narrowed registry is the
// second answer to the same question, for a program run unchecked.
capability net { connect(url) }
capability disk { read(path) }

service db requires [net] {
  fn get(k: int) -> int {
    return k * 2
  }
}

scope narrow {
  capability net
  print db.get(2)
}

fn main {
  print "scope done"
}
