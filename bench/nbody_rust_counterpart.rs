// Hand-written Rust counterpart for examples/nbody.es (Crucible corpus).
//
// Same declared inputs (8 unit masses on a line, vy pattern
// [0, .4, -.3, .2, -.4, .3, -.2, .1]), same softened force law
// (r^2 + 1.0), same euler / leapfrog (kick-drift-kick) integrators at
// dt = 0.05, same relative-energy-drift bound (3e-5), same abstract work
// model (euler 64, leapfrog 96 per step), same resolution-16 sampled step
// grid over [10, 100], and the same selection rule (least work among
// drift-admissible configurations, first enum order wins ties). Kept out
// of examples/ so Cargo does not autodiscover it as a target; compiled
// directly by bench/crucible_corpus.mjs via the same rustc driver the
// Eigenstate backend uses. No speedup claim is made from this file —
// result parity is the comparison that matters.

const DT: f64 = 0.05;
const ENERGY_BOUND: f64 = 0.00003;
const RESOLUTION: i64 = 16;

type Vec8 = [f64; 8];

fn accel_x(px: &Vec8, py: &Vec8, i: usize) -> f64 {
    let mut total = 0.0f64;
    for j in 0..8 {
        if j != i {
            let dx = px[j] - px[i];
            let dy = py[j] - py[i];
            let r2 = dx * dx + dy * dy + 1.0;
            total += dx / (r2 * r2.sqrt());
        }
    }
    total
}

fn accel_y(px: &Vec8, py: &Vec8, i: usize) -> f64 {
    let mut total = 0.0f64;
    for j in 0..8 {
        if j != i {
            let dx = px[j] - px[i];
            let dy = py[j] - py[i];
            let r2 = dx * dx + dy * dy + 1.0;
            total += dy / (r2 * r2.sqrt());
        }
    }
    total
}

fn energy(px: &Vec8, py: &Vec8, vx: &Vec8, vy: &Vec8) -> f64 {
    let mut ke = 0.0f64;
    for i in 0..8 {
        ke += 0.5 * (vx[i] * vx[i] + vy[i] * vy[i]);
    }
    let mut pe = 0.0f64;
    for a in 0..8 {
        for b in a + 1..8 {
            let dx = px[b] - px[a];
            let dy = py[b] - py[a];
            let r2 = dx * dx + dy * dy + 1.0;
            pe -= 1.0 / r2.sqrt();
        }
    }
    ke + pe
}

#[derive(Clone, Copy, PartialEq)]
enum Integrator {
    Euler,
    Leapfrog,
}

fn drift(integrator: Integrator, steps: i64) -> f64 {
    let mut px: Vec8 = [0.0, 3.0, 6.0, 9.0, 12.0, 15.0, 18.0, 21.0];
    let mut py: Vec8 = [0.0; 8];
    let mut vx: Vec8 = [0.0; 8];
    let mut vy: Vec8 = [0.0, 0.4, -0.3, 0.2, -0.4, 0.3, -0.2, 0.1];
    let e0 = energy(&px, &py, &vx, &vy);
    let mut s = 0i64;
    while s < steps {
        if integrator == Integrator::Euler {
            let mut ax = [0.0f64; 8];
            let mut ay = [0.0f64; 8];
            for i in 0..8 {
                ax[i] = accel_x(&px, &py, i);
                ay[i] = accel_y(&px, &py, i);
            }
            for m in 0..8 {
                vx[m] += ax[m] * DT;
                vy[m] += ay[m] * DT;
                px[m] += vx[m] * DT;
                py[m] += vy[m] * DT;
            }
        } else {
            let mut ax = [0.0f64; 8];
            let mut ay = [0.0f64; 8];
            for i in 0..8 {
                ax[i] = accel_x(&px, &py, i);
                ay[i] = accel_y(&px, &py, i);
            }
            for m in 0..8 {
                vx[m] += ax[m] * DT * 0.5;
                vy[m] += ay[m] * DT * 0.5;
                px[m] += vx[m] * DT;
                py[m] += vy[m] * DT;
            }
            for n in 0..8 {
                vx[n] += accel_x(&px, &py, n) * DT * 0.5;
                vy[n] += accel_y(&px, &py, n) * DT * 0.5;
            }
        }
        s += 1;
    }
    let e1 = energy(&px, &py, &vx, &vy);
    (e1 - e0).abs() / e0.abs()
}

fn work(integrator: Integrator, steps: i64) -> i64 {
    if integrator == Integrator::Euler {
        steps * 64
    } else {
        steps * 96
    }
}

fn main() {
    // Resolution-16 sampled step grid over [10, 100], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut step_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (10.0f64 + 90.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if step_values.last() != Some(&v) {
            step_values.push(v);
        }
    }

    let integrators = [Integrator::Euler, Integrator::Leapfrog];
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (integrator, steps, work)
    let mut best: Option<(Integrator, i64, i64)> = None;
    for &integrator in &integrators {
        for &steps in &step_values {
            total += 1;
            if drift(integrator, steps) <= ENERGY_BOUND {
                admissible += 1;
                let w = work(integrator, steps);
                let replace = match best {
                    None => true,
                    Some((_, _, bw)) => w < bw,
                };
                if replace {
                    best = Some((integrator, steps, w));
                }
            }
        }
    }

    let (integrator, steps, work) = best.expect("no admissible candidate");
    let name = if integrator == Integrator::Euler { "euler" } else { "leapfrog" };
    println!(
        "{{\"chosen\":{{\"integrator\":\"{}\",\"steps\":{}}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        name, steps, work, total, admissible
    );
}
