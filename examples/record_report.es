// A record is a value with a text form (docs/ESIR-v0.2.md §1.27).
//
// `print` writes a record as `{ field: value, … }`, and the recursion is the same
// one an array already used: a record inside a record and an array of records are
// the same rule applied twice, and every leaf goes through the printer a scalar
// already had. Nothing here has its own number format, so these lines are
// identical in the interpreter, the Rust binary and the C binary.
//
// Two claims are worth reading off the source rather than the prose:
//
//   * `reading(...)` spells the fields of `Reading` in a different order from the
//     declaration. The order is a property of the *type*, not of the literal, so
//     both spellings print the same bytes.
//   * There is no type name in the text. A name only one engine could agree to
//     print is exactly the divergence the contract exists to prevent.
record Window {
    lo: real,
    hi: real,
    samples: int
}

record Reading {
    label: string,
    window: Window,
    points: [real; 3],
    ok: bool
}

fn reading(label: string, base: real) -> Reading {
    return Reading {
        points: [base, base * 2.0, base * 0.5],
        ok: base > 0.0,
        window: Window { lo: base - 1.0, hi: base + 1.0, samples: 12 },
        label: label
    }
}

fn main {
    let tower: Reading = reading("tower", 2.5)
    print tower
    let gate: Reading = reading("gate", 0.25)
    print gate
    let pair: [Reading; 2] = [tower, gate]
    print pair
    // Reading one row of a table of records: the loop binds a value, so the body
    // can print the row without touching the table.
    for row in pair { print row.window }
}
