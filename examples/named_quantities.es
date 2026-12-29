// Named quantities: a dimension stated once, and constants that carry it.
//
// A `quantity` declares ONE dimension by naming a unit of it, and may declare
// constants of that dimension:
//
//   quantity delta_v {
//       dimension speed: km/s
//       escape = 11.2 km/s
//   }
//
// What enforcement this buys, concretely:
//
//   * `real<delta_v>` is a type. It means `real<km/s>` — the same dimension,
//     the same canonical unit — so a value written as `m/s` in that position is
//     converted by the checker, exactly as `real<km/s>` would be, and a value
//     of another dimension is refused with the dimension named.
//   * A fact is a constant, not a variable: it is foldable at check time, it
//     lowers to a number in both engines (so the two cannot disagree), and a
//     fact whose unit has the wrong dimension is refused where it is written.
//   * An unknown unit (here `furlong`) is refused against the unit table; the
//     declaration cannot quietly mean nothing.
//
// What is deliberately NOT here: quantities do not introduce new arithmetic
// (units already do that), do not carry tolerances, and are not usable as
// values (`delta_v` alone is a type, not a number). A quantity is an alias plus
// checked constants — no more, because anything more would need semantics that
// no engine in this repository implements.

quantity delta_v {
    dimension speed: km/s
    escape = 11.2 km/s
    leo = 7.8 km/s
}

fn burn_time(dv: real<delta_v>, accel: real<m/s^2>) -> real<s> {
    return dv / accel
}

fn main {
    // The constant carries its unit: assigning it into `real<delta_v>` needs no
    // conversion, and into `real<m/s>` the checker inserts one.
    let v_escape: real<delta_v> = escape
    print v_escape

    let escape_ms: real<m/s> = escape
    print escape_ms

    // A value written in another unit of the same dimension converts.
    print burn_time(1000 m/s, 10.0 m/s^2)

    // Arithmetic keeps the dimension: `delta_v / acceleration` is time.
    print burn_time(leo, 9.81 m/s^2)
}
