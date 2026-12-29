// Refused example: dimensionally inconsistent orbital arithmetic.
//
// This program is the v0.2 counterpart of a classic silent bug — adding a
// length to a gravitational parameter. In plain untyped f64 arithmetic
// (C, Rust, TypeScript) this computes a number with no complaint. The
// Eigenstate checker refuses it at compile time:
//
//   eigenstate check examples/orbital_wrong_units.es
//   -> CHECK FAILED ... dimension mismatch — real<L> and real<L^3*T^-2>
//
// The correct statement is dimensionally homogeneous: the orbital period
// is 2*pi*sqrt(a^3/mu), a length cubed divided by km^3/s^2, whose square
// root is seconds. See period_s in examples/orbital_design.es.

fn broken_period(a: real<km>) -> real<s> {
    let mu: real<km^3/s^2> = 398600.4418
    return a + mu
}

fn main {
    print broken_period(9800.0)
}
