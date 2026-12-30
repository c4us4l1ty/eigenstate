// Hand-written Rust counterpart for examples/simulation.es (Crucible corpus).
//
// Same declared inputs (8x8 grid, bump initial condition
// 1 / (1 + di^2 + dj^2) about the centre at 3.5, Dirichlet boundary
// pinned to 0), same explicit update and the same floating-point
// operation order (u + r * (up + down + left + right - 4.0 * u),
// cells row-major, steps sequential), same fixed physical time
// T = 1.2 with r = T / steps, same fine-step reference (48 steps at
// r = 0.025), same pointwise fidelity tolerance (0.008), same work
// model (36 * steps), resolution-16 sampled grid over steps in
// [2, 24], and the same selection rule (least work among faithful
// configurations, first grid order wins ties). Kept out of
// examples/ so Cargo does not autodiscover it as a target; compiled
// directly by bench/crucible_corpus.mjs via the same rustc driver the
// Eigenstate backend uses. No speedup claim is made from this file —
// result parity is the comparison that matters.

const RESOLUTION: i64 = 16;
const TOL: f64 = 0.008;

fn initial(i: i64, j: i64) -> f64 {
    if i == 0 || i == 7 || j == 0 || j == 7 {
        return 0.0;
    }
    let di = i as f64 - 3.5;
    let dj = j as f64 - 3.5;
    1.0 / (1.0 + di * di + dj * dj)
}

fn run(steps: i64, r: f64) -> [f64; 64] {
    let mut u: [f64; 64] = [0.0; 64];
    for i in 0..8 {
        for j in 0..8 {
            u[(i * 8 + j) as usize] = initial(i, j);
        }
    }
    let mut s = 0;
    while s < steps {
        let mut w: [f64; 64] = [0.0; 64];
        let mut i = 1;
        while i < 7 {
            let mut j = 1;
            while j < 7 {
                let c = (i * 8 + j) as usize;
                w[c] = u[c] + r * (u[c - 8] + u[c + 8] + u[c - 1] + u[c + 1] - 4.0 * u[c]);
                j += 1;
            }
            i += 1;
        }
        u = w;
        s += 1;
    }
    u
}

fn max_deviation(steps: i64) -> f64 {
    let u = run(steps, 1.2 / steps as f64);
    let r = run(48, 0.025);
    let mut m: f64 = 0.0;
    for k in 0..64 {
        let d = (u[k] - r[k]).abs();
        if d > m {
            m = d;
        }
    }
    m
}

fn main() {
    // Resolution-16 sampled grid over steps in [2, 24], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (2.0f64 + 22.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let mut total = 0usize;
    let mut admissible = 0usize;
    // (steps, work)
    let mut best: Option<(i64, i64)> = None;
    for &steps in &sample_values {
        total += 1;
        if max_deviation(steps) <= TOL {
            admissible += 1;
            let w = 36 * steps;
            let replace = match best {
                None => true,
                Some((_, bw)) => w < bw,
            };
            if replace {
                best = Some((steps, w));
            }
        }
    }

    let (steps, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"steps\":{}}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        steps, work, total, admissible
    );
}
