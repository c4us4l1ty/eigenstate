// Representation change, "to" side — the candidate payload
// (docs/ARCHITECTURE-v1.md Appendix B): the same orbit held as elements
// (a, e, omega, M0) and advanced by Kepler's equation instead of integrated
// in Cartesian coordinates. No (x, y, vx, vy) state is carried between
// steps; the mean anomaly is, and the Cartesian position is recovered from
// the elements whenever it is observed. Its counterpart is
// examples/representation_cartesian.es. Both print the final position
// (x, y) in km for the case below — the observable the representation
// witness in src/representation.mjs checks over a declared domain. The case
// constants here are that verifier's ORBITAL_CASE; changing them without
// updating the verifier breaks the payload tie-in it performs, loudly.

record State { x: real<km>, y: real<km>, vx: real<km/s>, vy: real<km/s> }

fn mu_earth() -> real<km^3/s^2> { return 398600.4418 }
fn case_a() -> real<km> { return 7200.0 }
fn case_e() -> real { return 0.2 }
fn case_omega() -> real { return 0.7 }
fn case_m0() -> real { return 1.1 }
fn case_time_s() -> real<s> { return 1500.0 }

fn kepler_eccentric_anomaly(m: real, e: real) -> real {
    let ecc_anom: real = m + e * sin(m)
    let iterations: int = 0
    let done: bool = false
    while !done {
        let delta: real = (ecc_anom - e * sin(ecc_anom) - m) / (1.0 - e * cos(ecc_anom))
        ecc_anom = ecc_anom - delta
        iterations = iterations + 1
        if abs(delta) < 0.00000000000001 {
            done = true
        }
        if iterations > 60 {
            done = true
        }
    }
    return ecc_anom
}

fn final_state(a: real<km>, e: real, omega: real, m0: real, t: real<s>) -> State {
    let mu = mu_earth()
    let n: real<1/s> = sqrt(mu / (a * a * a))
    let m: real = m0 + n * t
    let wrapped: real = m - floor(m / (2.0 * PI)) * 2.0 * PI
    let ecc_anom = kepler_eccentric_anomaly(wrapped, e)
    let r: real<km> = a * (1.0 - e * cos(ecc_anom))
    let root_mu_a = sqrt(mu * a)
    let sq = sqrt(1.0 - e * e)
    let xp: real<km> = a * (cos(ecc_anom) - e)
    let yp: real<km> = a * sq * sin(ecc_anom)
    let vxp: real<km/s> = -root_mu_a * sin(ecc_anom) / r
    let vyp: real<km/s> = root_mu_a * sq * cos(ecc_anom) / r
    let cw: real = cos(omega)
    let sw: real = sin(omega)
    return State { x: cw * xp - sw * yp, y: sw * xp + cw * yp, vx: cw * vxp - sw * vyp, vy: sw * vxp + cw * vyp }
}

fn main {
    let f = final_state(case_a(), case_e(), case_omega(), case_m0(), case_time_s())
    print f.x
    print f.y
}
