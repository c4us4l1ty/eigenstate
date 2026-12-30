// Eigenstate example: an orbital design space in the general (.es v0.2)
// language — the general-language counterpart of the v0.1 orbit-lab
// fixtures (legacy/orbit-lab/examples/kepler_period.es). Two independent propagators for the
// same declared two-body case are written in Eigenstate itself:
//
//   * analytic — Kepler's equation solved by Newton iteration, then the
//     closed-form perifocal position/velocity;
//   * rk4      — fixed-step classical Runge–Kutta integration of the
//     two-body equations in the equatorial plane, with `steps` steps.
//
// The design space varies the solver and the RK4 step count. Hard
// constraints are executable evidence, not proofs (the report calls them
// `constraint_results`): specific orbital energy must be conserved to 1e-9
// (relative), and the final position must agree with the analytic trajectory
// to 1e-3 km (one metre). The objective minimizes a declared work model:
// measured Newton iterations for the analytic solver, and 4 acceleration
// evaluations per RK4 step. The search returns the least-work admissible
// configuration; coarse RK4 grids that violate the fidelity bounds are
// rejected but remain counted in the evidence totals.
//
// Two honest limits of that objective, stated because they matter more than
// the number it produces (docs/ESIR-v0.2.md, C-3):
//   * The work model charges 1 unit per Newton iteration and 4 per RK4 step.
//     It therefore asserts "one Newton iteration ≈ one acceleration
//     evaluation". That equivalence is only *ordinally* established: an
//     affine logical-work -> wall-time fit (`bench/orbital_calibration.mjs`,
//     9 rounds, 2026-12-30) was checked on disjoint held-out candidates and
//     later rounds, where its ranking agreed with measured time on 32
//     pairs and contradicted it on none (3 uncertainty ties) — so the
//     declared `work_model` below carries that calibration with its
//     provenance. The claim is scoped to the named machine/backend and to
//     wall time: a Newton iteration still includes transcendental
//     evaluations and a division, no energy is calibrated, and nothing
//     here shows the analytic solver is cheaper on other hardware. The
//     winner is the least-work configuration under this declared model,
//     whose ranking matched measured time on held-out candidates.
//   * `steps` is enumerated for the analytic solver, which does not use it.
//     The 17 analytic configurations are the same computation; the reported
//     `steps = 100` is an artefact of enumeration order, not a decision.
//     (Conditional design spaces are specified in ESIR-v0.1 §8.3, not built.)
//
// `trajectory_fidelity` compares RK4 against this program's own analytic
// solver: a differential test, useful and weak. It is not an independent
// physical reference — if analytic_state were wrong, the constraint would
// still pass. Energy conservation is likewise an invariant check, not a
// proof that the trajectory is correct.
//
// Dimensions are part of the types: lengths are real<km>, times real<s>,
// velocities real<km/s>. Adding a length to a time is a compile-time error
// in this program — the same code in untyped numerical Rust would compile
// silently. (See examples/orbital_wrong_units.es for a refused variant.)
//
//
// The propagator stack is @derive Memo (pure-function memoization): the
// search evaluates each constraint and the objective per configuration, and
// without memoization every RK4 grid would be integrated twice and every
// Kepler solve repeated up to four times. With it, each distinct argument
// is propagated once; hits/misses are recorded as evidence in both the
// interpreter report and the native binary output. Results are unchanged —
// memoization only reuses pure results.

// Scope of this example: planar equatorial two-body motion for one fixed
// case (a = 9800 km, e = 0.30, the v0.1 reference orbit), elapsed time
// 0.37 of a period. It is not a general ephemeris.

record OrbitState {
    x: real<km>,
    y: real<km>,
    vx: real<km/s>,
    vy: real<km/s>
}

record KeplerResult {
    ecc_anom: real,
    iterations: int
}

space orbital {
    solver: enum { analytic, rk4 }
    steps: int in [100, 4000]
}

// Target profiles: the same search declared once, evaluated under different
// fidelity contracts. Bounds are declared constants, readable in
// constraints as profile.<field>. `workstation` is the profile this file
// searches under; `phone` is a looser contract for a resource-constrained
// target (energy bound 100x looser, agreement bound 10x looser — chosen so
// the coarsest RK4 grid, measured energy drift 2.8e-8 and agreement
// 1.7e-3 km at 100 steps, is admissible there but not on workstation).
profile workstation {
    energy_bound: real = 0.000000001
    agreement_bound_km: real<km> = 0.001
}

profile phone {
    energy_bound: real = 0.0000001
    agreement_bound_km: real<km> = 0.01
}

fn mu_earth() -> real<km^3/s^2> {
    return 398600.4418
}

fn case_a() -> real<km> {
    return 9800.0
}

fn case_e() -> real {
    return 0.3
}

fn period_s(a: real<km>) -> real<s> {
    let mu = mu_earth()
    return 2.0 * PI * sqrt(a * a * a / mu)
}

fn case_time_s() -> real<s> {
    let t: real<s> = 0.37 * period_s(case_a())
    return t
}

@derive Memo
fn kepler_solve(a: real<km>, e: real, mu: real<km^3/s^2>, t: real<s>) -> KeplerResult {
    let n = sqrt(mu / (a * a * a))
    let mean_anom = n * t
    let ecc_anom = mean_anom
    let iterations: int = 0
    let done = false
    while !done {
        let f = ecc_anom - e * sin(ecc_anom) - mean_anom
        let fp = 1.0 - e * cos(ecc_anom)
        let delta = f / fp
        ecc_anom = ecc_anom - delta
        iterations = iterations + 1
        if abs(delta) < 0.00000000000001 {
            done = true
        }
        if iterations > 60 {
            done = true
        }
    }
    return KeplerResult { ecc_anom: ecc_anom, iterations: iterations }
}

@derive Memo
fn analytic_state(a: real<km>, e: real, mu: real<km^3/s^2>, t: real<s>) -> OrbitState {
    let sol = kepler_solve(a, e, mu, t)
    let ecc_anom = sol.ecc_anom
    let r: real<km> = a * (1.0 - e * cos(ecc_anom))
    let root_mua = sqrt(mu * a)
    let sq = sqrt(1.0 - e * e)
    let x: real<km> = a * (cos(ecc_anom) - e)
    let y: real<km> = a * sq * sin(ecc_anom)
    let vx: real<km/s> = -root_mua * sin(ecc_anom) / r
    let vy: real<km/s> = root_mua * sq * cos(ecc_anom) / r
    return OrbitState { x: x, y: y, vx: vx, vy: vy }
}

fn initial_state(a: real<km>, e: real, mu: real<km^3/s^2>) -> OrbitState {
    let rp: real<km> = a * (1.0 - e)
    let vp: real<km/s> = sqrt(mu * (2.0 / rp - 1.0 / a))
    return OrbitState { x: rp, y: 0.0, vx: 0.0, vy: vp }
}

@derive Memo
fn rk4_state(a: real<km>, e: real, mu: real<km^3/s^2>, t: real<s>, steps: int) -> OrbitState {
    let rp: real<km> = a * (1.0 - e)
    let vp: real<km/s> = sqrt(mu * (2.0 / rp - 1.0 / a))
    let x: real<km> = rp
    let y: real<km> = 0.0
    let vx: real<km/s> = 0.0
    let vy: real<km/s> = vp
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
    return OrbitState { x: x, y: y, vx: vx, vy: vy }
}

fn energy(s: OrbitState) -> real<km^2/s^2> {
    let mu = mu_earth()
    let r = sqrt(s.x * s.x + s.y * s.y)
    return (s.vx * s.vx + s.vy * s.vy) / 2.0 - mu / r
}

@derive Memo
fn final_state(solver: solver, steps: int) -> OrbitState {
    let a = case_a()
    let e = case_e()
    let mu = mu_earth()
    let t = case_time_s()
    if solver == analytic {
        return analytic_state(a, e, mu, t)
    }
    return rk4_state(a, e, mu, t, steps)
}

@derive Memo
fn energy_drift_relative(solver: solver, steps: int) -> real {
    let e0 = energy(initial_state(case_a(), case_e(), mu_earth()))
    let e1 = energy(final_state(solver, steps))
    return abs(e1 - e0) / abs(e0)
}

@derive Memo
fn position_agreement_km(solver: solver, steps: int) -> real<km> {
    let fs = final_state(solver, steps)
    let exact = analytic_state(case_a(), case_e(), mu_earth(), case_time_s())
    let dx = fs.x - exact.x
    let dy = fs.y - exact.y
    return sqrt(dx * dx + dy * dy)
}

fn work(solver: solver, steps: int) -> int {
    if solver == analytic {
        return kepler_solve(case_a(), case_e(), mu_earth(), case_time_s()).iterations
    }
    return steps * 4
}

constraint energy_fidelity {
    energy_drift_relative(cfg.solver, cfg.steps) <= profile.energy_bound
}

constraint trajectory_fidelity {
    position_agreement_km(cfg.solver, cfg.steps) <= profile.agreement_bound_km
}

// Conservation as law, not just as profile tuning: whatever profile a search
// over this space is declared under, a returned configuration must conserve
// orbital energy to 1e-9 relative drift. Both engines evaluate the invariant
// for every configuration (runtime_checked); the prover records it `open`
// because the invariant calls a user function, which has no interval form —
// the obligation stays visible in `check` rather than being discharged away.
law energy_conservation {
    invariant { energy_drift_relative(cfg.solver, cfg.steps) <= 0.000000001 }
}

// The declared cost model for the objective below. It names what the number
// counts and carries its calibration provenance: an affine logical-work ->
// wall-time fit measured by `bench/orbital_calibration.mjs` (9 rounds,
// 2026-12-30, native Rust opt-level 2) whose predicted ranking matched
// held-out measurement (32 agreements, 0 contradictions, 3 uncertainty
// ties); `uncertainty` is the fit's residual standard deviation in ms.
// The calibration is scoped to the named machine/backend and to wall
// time — it is not an energy model and not a portability claim
// (ESIR-v0.2.md, C-3). Reproduce with:
//   npm run calibrate:orbital -- --runs 9 --out /tmp/orbital-calibration.json
cost work_model {
    unit: "newton_iteration_equivalent"
    calibration: "affine-held-out"
    measured_on: "linux x64, Intel Xeon(R) Processor @ 2.60GHz, node v22.22.3, rustc 1.88.0 via @rustbin opt-level=2 (bench/orbital_calibration.mjs, 9 rounds)"
    method: "affine logical_work -> median_ms (slope 0.000012562108286281833, intercept 0.0015302610689053725, r_squared 0.950516217930236) fitted on calibration candidates; ranking checked on disjoint held-out candidates and later rounds (32 agreements, 0 contradictions)"
    samples: 297
    uncertainty: 0.015907380566953677
}

eigenstate {
    space orbital
    profile workstation
    subject to [energy_fidelity, trajectory_fidelity, energy_conservation]
    cost work_model
    minimize work(cfg.solver, cfg.steps) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print "orbital design space: analytic Kepler solver vs fixed-step RK4"
    print period_s(case_a())
    print case_time_s()
}
