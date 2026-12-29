// A store: a chained log both engines keep, in the same file, with the same rule.
//
// `src/store.mjs` owns the encoding and the chain (docs/SYNTAX-v0.2.md §4.10):
// a record's value is an int, a bool or a string — a real is refused with a
// reason, because `1e21`, `1e-7` and `0.1` have no text form JavaScript and Rust
// agree on, and a digest over a drifting rendering is a chain that breaks for no
// reason. The digest is FNV-1a over `prev|name|type|payload`, written as
// `<digest> <prev> <name-hex> <type> <payload>` — one record per line.
//
// With `--store <dir>` the log is a file (`<dir>/log.log`) that outlives the
// run: the interpreter and the compiled binary write byte-identical lines, a
// second run reads the same head, and an edit or a deletion is refused at the
// next replay with one sentence. Without the flag the log lives for the length
// of the run, and the status note says exactly that rather than implying
// durability it does not have.
//
// `replay log` is a statement *and* a value: as a value it yields the chain head
// as an int, which is what this program prints.
store log chained {
  record boot = 1
  record rate = 8
  record label = "orbital"
}

fn main {
  print replay log
}
