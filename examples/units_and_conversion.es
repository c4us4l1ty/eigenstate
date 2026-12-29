// Eigenstate example: units — what the checker converts, and what it refuses.
//
// A dimension says what a number *is*; a unit says what it is measured in.
// `real<km>` and `real<m>` are both dimension `L`, and the checker will not
// pretend they are the same number. There are exactly two outcomes when the
// two meet:
//
//   * somewhere the author already wrote the unit down — a `let` annotation,
//     an argument, a return, a record field, a space bound, either side of a
//     comparison — the checker inserts **one multiplication by a compile-time
//     constant** (an explicit `Convert` node, ESIR-v0.2 §1.14). Both engines,
//     and the certified search's intervals, execute that same constant, so
//     they cannot disagree about the value;
//   * anywhere else — `+` and `-` — the program is **refused**, with the fix
//     in the message. Exactly one unit normally survives a sum, so choosing
//     one silently is a guess about what the author meant.
//
// `examples/units_mixed_refused.es` is the refused variant of the sum below.
//
// What is *not* claimed here: the conversions are exact multiplications by
// decimal constants (`60`, `1000`, `0.001`), which are not exactly
// representable in binary floating point in general; both engines perform the
// identical f64 operation, and the parsed values agree bit for bit, which is
// what the parity test in `tests/units.test.mjs` measures. Offset units
// (`degC`) and a conversion *function* to call explicitly are not built.
//
// The search below uses the default `grid` strategy over two unit-typed
// dimensions, so the whole file — conversions included — lowers to Rust and the
// compiled binary reproduces the interpreter's evidence. `strategy certify`
// also handles conversions — each converted interval is scaled outward, so the
// enclosure stays sound — and `tests/units.test.mjs` checks a two-dimension
// space with a converted constraint under `certify 0.001` (reported as
// `certified_optimal`, gap 0). It is not the strategy used here because branch
// and bound is the interpreter's alone (ESIR-v0.2 §3), and this file is meant to
// compile. Run it by hand: add `strategy certify 0.001` to the eigenstate block
// below and `node bin/eigenstate.mjs solve` reports the same winner, proven.

// A function whose parameter and return types each carry a unit: the argument
// `1 km` is converted to metres on the way in (x1000), and the result in m/s is
// converted to km/s on the way out (x0.001).
fn average_speed(d: real<m>, t: real<s>) -> real<km/s> {
    return d / t
}

// `km * km * km / (km^3/s^2)` = s^2, and `sqrt` halves every exponent, so this
// is the two-body period in seconds. The units are what make the formula
// checkable: passing a time where `mu` belongs is a compile-time error.
fn period_s(a: real<km>, mu: real<km^3/s^2>) -> real<s> {
    return 2.0 * PI * sqrt(a * a * a / mu)
}

space cruise {
    distance: real<km> in [0.5, 2.0]
    time: real<min> in [0.1, 1.0]
}

// The right-hand side is a literal in km/min; the left is km/min as well,
// spelled `km` and `min` separately. Nothing here needs to be rescaled — the
// dimension and the spelling agree — but the same constraint written as
// `>= 0.0166... km/s` would also work, through an inserted conversion.
constraint fast_enough {
    cfg.distance / cfg.time >= 1.0 km/min
}

// A second constraint whose right-hand side *is* in different units than the
// left: `cfg.distance` is `real<km>`, the bound is written in metres, and the
// checker converts it by inserting one multiplication (x0.001) before the
// comparison. Both engines and the certified search's intervals use that same
// constant.
constraint long_enough {
    cfg.distance >= 600.0 m
}

eigenstate {
    space cruise
    subject to [fast_enough, long_enough]
    minimize cfg.time as time
    mode one
}

fn main {
    print "units: the checker converts where a unit is declared, and refuses where it is not"
    let a: real<km> = 12.5
    let b: real<m> = a // x1000: 12500 m
    let c: real<km> = b // x0.001: back to 12.5 km
    let t: real<s> = 1.5 min // x60: 90 s
    print b
    print c
    print t
    print average_speed(1.0 km, 2.0 min)
    print period_s(9800.0, 398600.4418)
    // A unit suffix is only read on the same line and only for a known unit, so
    // the next statement stays a statement.
    let s = 0
    s = s + 1
    print s
}
