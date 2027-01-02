// A scope body is the one executable top-level block (docs/SYNTAX-v0.2.md
// §4.6b): every declaration is bound first, then the bodies run in source order,
// then `main`. The grant is the checker's rule — a bare `scope` holds nothing,
// and a body may call a gated service only if it declares the capability itself,
// because authority narrows and never inherits (a `fn` with no `requires` list
// does inherit; a scope is the one body that starts from empty).
//
// Both compiled backends refused the declaration by name until
// docs/ESIR-v0.2.md §1.40, while the interpreter ran the same statements. They
// now emit one function per scope and call it from `main` in source order, so
// this program prints `6 7 notes main` and erases the same 65 bits in all three
// engines (one bit for the admission, 64 for the rebinding).
capability net { connect(url) }

service ledger requires [net] {
  fn post(k: int) -> int {
    return k * 2
  }
}

scope audited {
  capability net
  admit opening = ledger.post(3)
  print opening
  let balance: int = opening
  balance = balance + 1
  print balance
}

// No grant clause: this body holds nothing, so it can call only what needs
// nothing. It still runs.
scope notes {
  print "notes"
}

fn main {
  print "main"
}
