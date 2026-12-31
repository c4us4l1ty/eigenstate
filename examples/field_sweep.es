// A relaxation sweep over a table of records.
//
// Every step reads a cell's neighbours and writes one field of the cell:
// `rod[i].Q = …` is a write into a *place*, so the table stays one array of
// records instead of being rebuilt each sweep, and the erasure report names
// each field write as its own `field` site at the field's width.
//
// Two boundaries are worth noticing. `relax` takes the rod as a parameter and
// writes into it: because a parameter is a copy, the sweep it runs leaves the
// caller's table untouched — the same digits, an independent place. `sweep`
// below is the in-place version, and the two are compared at the end.
record Cell {
  Q: real<J>,
  k: real
}

fn relax(rod: [Cell; 5], sweeps: int) -> real<J> {
  let s: int = 0
  while s < sweeps {
    let i: int = 1
    while i < 4 {
      rod[i].Q = rod[i].Q + rod[i].k * (rod[i - 1].Q + rod[i + 1].Q - 2.0 * rod[i].Q)
      i = i + 1
    }
    s = s + 1
  }
  return rod[2].Q
}

fn sweep(rod: [Cell; 5], sweeps: int) {
  let s: int = 0
  while s < sweeps {
    let i: int = 1
    while i < 4 {
      rod[i].Q = rod[i].Q + rod[i].k * (rod[i - 1].Q + rod[i + 1].Q - 2.0 * rod[i].Q)
      i = i + 1
    }
    s = s + 1
  }
}

fn rod_at() -> [Cell; 5] {
  return [
    Cell { Q: 100.0 J, k: 0.25 },
    Cell { Q: 20.0 J, k: 0.25 },
    Cell { Q: 20.0 J, k: 0.25 },
    Cell { Q: 20.0 J, k: 0.25 },
    Cell { Q: 0.0 J, k: 0.25 }
  ]
}

fn main {
  let rod: [Cell; 5] = rod_at()
  // In place: each sweep writes one field of each interior cell.
  let s: int = 0
  while s < 4 {
    let i: int = 1
    while i < 4 {
      rod[i].Q = rod[i].Q + rod[i].k * (rod[i - 1].Q + rod[i + 1].Q - 2.0 * rod[i].Q)
      i = i + 1
    }
    s = s + 1
  }
  print rod[0].Q
  print rod[1].Q
  print rod[2].Q
  print rod[4].Q

  // The same four sweeps, run by a function that takes the rod by value: the
  // callee's field writes land in its copy, so the caller's table is untouched.
  let cold: [Cell; 5] = rod_at()
  print relax(cold, 4)
  print cold[2].Q
}
