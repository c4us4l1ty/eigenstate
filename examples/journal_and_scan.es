// A journal and a scan: the four effect statements that compile, in one file.
//
// `admit` and `refuse` are the journal half (docs/ESIR-v0.2.md §1.11): each
// evaluates its expression and charges one bit, `admit` binds the name and
// `refuse` binds nothing — the value was evaluated and turned down. `race` and
// `par` are the scan half (§1.36): a `par` body runs every branch in source
// order, a `race` body stops *between* branches at the first success (a value
// that is neither `false` nor nothing — `0` wins, void never does), and neither
// preempts anything in flight. Branches are expressions, juxtaposed.
//
// All four lower: the Rust backend writes `{ let _ = e; }` for the journal and a
// braced block per branch for the scan, the C backend the same with `(void)(e);`
// and `__es_win_N`. That is why this program is in `examples/` rather than in
// `bench/workloads/effect_vocabulary.es` (which holds the record-only three:
// `observe`, `fit`, `provide`): this one runs identically in all three engines
// and erases the same bits in each, and the erasure-parity corpus says so.
//
// The `! {…}` lists are declared effect sets (docs/SYNTAX-v0.2.md §4.14): each
// signature states what its body may do, the checker derives the body's effects
// through the call graph and refuses a declaration that omits one (ES0801), and
// both backends erase the annotation — it is a checked claim, not code.
fn miss(n: int) -> bool ! {print} {
  print n
  return false
}

fn hit(n: int) -> bool ! {print} {
  print n
  return true
}

fn main ! {admit, refuse, print, race, par} {
  admit gain = 3
  refuse drift = 7 noise
  print gain

  // `false` is not a success, so the scan continues; `hit(5)` is one, so it
  // stops between that branch and `hit(6)` and `6` is never printed.
  race {
    miss(4)
    hit(5)
    hit(6)
  }

  // Every branch runs, in source order; the values are discarded.
  par {
    miss(6)
    hit(7)
  }
}
