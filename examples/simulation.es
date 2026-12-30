// Crucible corpus workload: explicit heat diffusion on an 8x8 grid
// searched over the step count to a fixed physical time T = 1.2.
//
// The initial condition is a smooth bump, u0 = 1 / (1 + di^2 + dj^2)
// about the centre (boundary pinned to 0, Dirichlet). Each step
// applies the explicit update
//   u' = u + r * (up + down + left + right - 4u),   r = T / steps,
// so fewer steps means a larger r — cheaper, but less accurate, and
// past r = 1/4 the explicit scheme is formally unstable. The search
// asks the simulation question: what is the cheapest step count
// whose final field is still pointwise faithful?
//
// The executable constraint is `faithful`: the maximum pointwise
// deviation from a fine-step reference field (48 steps, r = 0.025,
// computed in-program) must stay within the profile tolerance.
// (Measured first: a blow-up check would be vacuous here — the
// final max |u| stays below 0.40 at every step count, coarse ones
// included, because the bump is smooth and T is short; accuracy
// binds long before stability does.) Work counts interior
// cell-updates under the declared cost model
// (`calibration: "none"`): 36 * steps.
//
// Measured pointwise deviation vs the reference by step count
// (2, 3, 5, 6, 8, 9, ...): 0.171, 0.051, 0.0145, 0.0118, 0.00844,
// 0.00733, ... decreasing monotonically to 0.00170 at 24 steps.
// At tolerance 0.008 the cheapest faithful sampled count is
// {"steps":9} at work 324; 12 of the 17 sampled configurations are
// admissible.

space diffusion {
    steps: int in [2, 24]
}

profile quality {
    tol: real = 0.008
}

fn initial(i: int, j: int) -> real {
    if i == 0 || i == 7 || j == 0 || j == 7 {
        return 0.0
    }
    let di: real = i - 3.5
    let dj: real = j - 3.5
    return 1.0 / (1.0 + di * di + dj * dj)
}

fn run(steps: int, r: real) -> [real; 64] {
    let u: [real; 64] = [
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    ]
    let i0: int = 0
    while i0 < 8 {
        let j0: int = 0
        while j0 < 8 {
            u[i0 * 8 + j0] = initial(i0, j0)
            j0 = j0 + 1
        }
        i0 = i0 + 1
    }
    let s: int = 0
    while s < steps {
        let w: [real; 64] = [
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    ]
        let i: int = 1
        while i < 7 {
            let j: int = 1
            while j < 7 {
                let c: int = i * 8 + j
                w[c] = u[c] + r * (u[c - 8] + u[c + 8] + u[c - 1] + u[c + 1] - 4.0 * u[c])
                j = j + 1
            }
            i = i + 1
        }
        u = w
        s = s + 1
    }
    return u
}

fn field_sum(u: [real; 64]) -> real {
    let total: real = 0.0
    let k: int = 0
    while k < 64 {
        total = total + u[k]
        k = k + 1
    }
    return total
}

fn reference_field() -> [real; 64] {
    return run(48, 0.025)
}

fn max_deviation(steps: int) -> real {
    let u: [real; 64] = run(steps, 1.2 / steps)
    let r: [real; 64] = reference_field()
    let m: real = 0.0
    let k: int = 0
    while k < 64 {
        let d: real = abs(u[k] - r[k])
        if d > m {
            m = d
        }
        k = k + 1
    }
    return m
}

fn work(steps: int) -> int {
    return 36 * steps
}

constraint faithful {
    max_deviation(cfg.steps) <= profile.tol
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space diffusion
    profile quality
    subject to [faithful]
    cost ops
    minimize work(cfg.steps) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print max_deviation(2)
    print max_deviation(9)
    print max_deviation(24)
}
