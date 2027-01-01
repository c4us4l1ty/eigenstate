// Reading a table instead of rebuilding it.
//
// Before this slice a container could be filled and indexed, and that was all:
// there was no way to say "how long is this" (`len`), "give me each element"
// (`for x in xs`), or "show me the table" (`print xs`) — printing was refused
// because the three engines had no agreed text form. Now they do: `[a, b, c]`,
// with each element written exactly as a scalar is, so the digits are the same
// in the interpreter, the Rust binary and the C binary.
//
// `len` is not a runtime call for an array: the length is in the type, so it is
// folded where the type is known and the programs below carry a constant. For a
// string it is a real call, and it counts UTF-8 bytes in every engine.
record Sample {
  t: real<J>,
  k: real
}

fn mean(xs: [real; 4]) -> real {
  let total: real = 0.0
  // A parameter is a copy, and the loop binds one copy per iteration: summing it
  // cannot disturb the caller's table.
  for v in xs { total = total + v }
  return total / (len(xs) * 1.0)
}

fn main {
  let ts: [real; 4] = [0.5, 1.25, 2.0, 3.5]
  print ts
  print len(ts)
  print mean(ts)

  // Iteration is over a snapshot, and each element is a value: a body that
  // writes the loop variable changes the copy, not the table.
  let peak: real = 0.0
  for v in ts { if v > peak { peak = v } }
  print peak

  // A table of rows prints row by row: an array of arrays has no single text
  // form (refused by name), and its rows are arrays of scalars, which do.
  let grid: [[int; 3]; 2] = [[1, 2, 3], [4, 5, 6]]
  for row in grid { print row }

  // A record still has no text form; its fields do.
  let ss: [Sample; 2] = [Sample { t: 12 J, k: 0.5 }, Sample { t: 30 J, k: 0.25 }]
  for s in ss {
    print s.t
    print s.k
  }
  print len("bytes, not code units: héllo")
}
