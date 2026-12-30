// Representation change, "from" side (docs/ARCHITECTURE-v1.md Appendix B):
// the two-body state as Cartesian (x, y, vx, vy), propagated by fixed-step
// RK4. Its counterpart is examples/representation_elements.es, which holds
// the same orbit as elements (a, e, omega, M0) and advances it analytically.
// Both print the final position (x, y) in km for the case below — the
// observable the representation witness in src/representation.mjs checks
// over a declared domain. The case constants here are that verifier's
// ORBITAL_CASE; changing them without updating the verifier breaks the
// payload tie-in it performs, loudly.

record State { x: real<km>, y: real<km>, vx: real<km/s>, vy: real<km/s> }

fn mu_earth() -> real<km^3/s^2> { return 398600.4418 }
fn case_a() -> real<km> { return 7200.0 }
fn case_e() -> real { return 0.2 }
fn case_omega() -> real { return 0.7 }
fn case_m0() -> real { return 1.1 }
fn case_time_s() -> real<s> { return 1500.0 }
fn case_steps() -> int { return 4000 }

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

// Elements -> Cartesian state at M0 (the map phi^-1 of the witness).
fn initial_state(a: real<km>, e: real, omega: real, m0: real) -> State {
    let mu = mu_earth()
    let ecc_anom = kepler_eccentric_anomaly(m0, e)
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

fn rk4_state(s0: State, t: real<s>, steps: int) -> State {
    let mu = mu_earth()
    let x: real<km> = s0.x
    let y: real<km> = s0.y
    let vx: real<km/s> = s0.vx
    let vy: real<km/s> = s0.vy
    let dt: real<s> = t / steps
    let i: int = 0
    while i < steps {
        let r1 = sqrt(x * x + y * y)
        let c1 = mu / (r1 * r1 * r1)
        let k1x: real<km/s> = vx
        let k1y: real<km/s> = vy
        let k1vx: real<km/s^2> = -c1 * x
        let k1vy: real<km/s^2> = -c1 * y
        let x2: real<km> = x + 0.5 * dt * k1x
        let y2: real<km> = y + 0.5 * dt * k1y
        let r2 = sqrt(x2 * x2 + y2 * y2)
        let c2 = mu / (r2 * r2 * r2)
        let k2x: real<km/s> = vx + 0.5 * dt * k1vx
        let k2y: real<km/s> = vy + 0.5 * dt * k1vy
        let k2vx: real<km/s^2> = -c2 * x2
        let k2vy: real<km/s^2> = -c2 * y2
        let x3: real<km> = x + 0.5 * dt * k2x
        let y3: real<km> = y + 0.5 * dt * k2y
        let r3 = sqrt(x3 * x3 + y3 * y3)
        let c3 = mu / (r3 * r3 * r3)
        let k3x: real<km/s> = vx + 0.5 * dt * k2vx
        let k3y: real<km/s> = vy + 0.5 * dt * k2vy
        let k3vx: real<km/s^2> = -c3 * x3
        let k3vy: real<km/s^2> = -c3 * y3
        let x4: real<km> = x + dt * k3x
        let y4: real<km> = y + dt * k3y
        let r4 = sqrt(x4 * x4 + y4 * y4)
        let c4 = mu / (r4 * r4 * r4)
        let k4x: real<km/s> = vx + dt * k3vx
        let k4y: real<km/s> = vy + dt * k3vy
        let k4vx: real<km/s^2> = -c4 * x4
        let k4vy: real<km/s^2> = -c4 * y4
        x = x + dt * (k1x + 2.0 * k2x + 2.0 * k3x + k4x) / 6.0
        y = y + dt * (k1y + 2.0 * k2y + 2.0 * k3y + k4y) / 6.0
        vx = vx + dt * (k1vx + 2.0 * k2vx + 2.0 * k3vx + k4vx) / 6.0
        vy = vy + dt * (k1vy + 2.0 * k2vy + 2.0 * k3vy + k4vy) / 6.0
        i = i + 1
    }
    return State { x: x, y: y, vx: vx, vy: vy }
}

fn main {
    let f = rk4_state(initial_state(case_a(), case_e(), case_omega(), case_m0()), case_time_s(), case_steps())
    print f.x
    print f.y
}
