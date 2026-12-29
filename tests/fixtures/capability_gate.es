// Snapshot fixture: a `requires` clause is a check-time property, so it must
// not change a single byte of the emitted Rust. tests/codegen_snapshot.test.mjs
// pins that, which is the only way to know the clause stays a check.
capability net { connect(url) }
capability disk { read(path) }

fn audited(k: int) requires [net] -> int {
    return k * 2
}

fn main {
    print audited(3)
}
