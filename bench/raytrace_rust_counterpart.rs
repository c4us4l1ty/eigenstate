// Hand-written Rust counterpart for examples/raytrace.es (Crucible corpus).
//
// Same declared inputs (8x8 image, camera at (0,0,-6), three spheres),
// same ray/sphere intersection and diffuse shading, same recursive
// reflection (depth 0/1/2 for flat/single/double), same diagonal
// sub-pixel sample offsets, same checksum accumulation order (rows outer,
// pixels inner, samples innermost), same reference render (depth 2,
// 4 samples), same profile tolerance (0.08), same abstract work model
// (64 * samples * (2*depth + 1)), and the same selection rule (least
// work among configurations within tolerance of the reference, first
// grid order wins ties). Kept out of examples/ so Cargo does not
// autodiscover it as a target; compiled directly by
// bench/crucible_corpus.mjs via the same rustc driver the Eigenstate
// backend uses. No speedup claim is made from this file — result parity
// is the comparison that matters.

const CX: [f64; 3] = [0.0, -1.8, 1.9];
const CY: [f64; 3] = [0.0, -0.6, 0.9];
const CZ: [f64; 3] = [2.0, 3.0, 4.0];
const RAD: [f64; 3] = [1.2, 0.8, 0.7];
const TOL: f64 = 0.08;
const RESOLUTION: i64 = 16;

fn trace(ox: f64, oy: f64, oz: f64, dx: f64, dy: f64, dz: f64, depth: i64) -> f64 {
    let mut closest_t = 1000000000.0f64;
    let mut hit_i: i64 = -1;
    for s in 0..3 {
        let ocx = ox - CX[s];
        let ocy = oy - CY[s];
        let ocz = oz - CZ[s];
        let b = ocx * dx + ocy * dy + ocz * dz;
        let cc = ocx * ocx + ocy * ocy + ocz * ocz - RAD[s] * RAD[s];
        let disc = b * b - cc;
        if disc >= 0.0 {
            let sq = disc.sqrt();
            let t = -b - sq;
            if t >= 0.01 && t < closest_t {
                closest_t = t;
                hit_i = s as i64;
            }
            if t < 0.01 {
                let t2 = -b + sq;
                if t2 >= 0.01 && t2 < closest_t {
                    closest_t = t2;
                    hit_i = s as i64;
                }
            }
        }
    }
    if hit_i < 0 {
        return 0.35 + 0.3 * (dy * 0.5 + 0.5);
    }
    let hi = hit_i as usize;
    let hx = ox + dx * closest_t;
    let hy = oy + dy * closest_t;
    let hz = oz + dz * closest_t;
    let nx = (hx - CX[hi]) / RAD[hi];
    let ny = (hy - CY[hi]) / RAD[hi];
    let nz = (hz - CZ[hi]) / RAD[hi];
    let diff = nx * -0.5 + ny * -0.8 + nz * -0.6;
    let local = 0.25 + 0.75 * diff.max(0.0);
    if depth <= 0 {
        return local;
    }
    let d2 = dx * nx + dy * ny + dz * nz;
    let rx = dx - 2.0 * d2 * nx;
    let ry = dy - 2.0 * d2 * ny;
    let rz = dz - 2.0 * d2 * nz;
    let refl = trace(
        hx + nx * 0.001, hy + ny * 0.001, hz + nz * 0.001,
        rx, ry, rz, depth - 1,
    );
    local * 0.6 + refl * 0.4
}

fn pixel_brightness(depth: i64, samples: i64, px: i64, py: i64) -> f64 {
    let mut total = 0.0f64;
    for s in 0..samples {
        let off = ((s as f64 + 0.5) / samples as f64) - 0.5;
        let dx0 = (px as f64 - 3.5) * 0.25 + off * 0.25;
        let dy0 = (py as f64 - 3.5) * 0.25 - off * 0.25;
        let len = (dx0 * dx0 + dy0 * dy0 + 1.0).sqrt();
        total += trace(0.0, 0.0, -6.0, dx0 / len, dy0 / len, 1.0 / len, depth);
    }
    total / samples as f64
}

fn checksum(depth: i64, samples: i64) -> f64 {
    let mut total = 0.0f64;
    for py in 0..8 {
        for px in 0..8 {
            total += pixel_brightness(depth, samples, px, py);
        }
    }
    total
}

fn main() {
    // Resolution-16 sampled grid over samples in [1, 4], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (1.0f64 + 3.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let reference = checksum(2, 4);
    let bounces: [(&str, i64); 3] = [("flat", 0), ("single", 1), ("double", 2)];
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (bounces name, samples, work)
    let mut best: Option<(&str, i64, i64)> = None;
    for &(name, depth) in &bounces {
        for &samples in &sample_values {
            total += 1;
            if (checksum(depth, samples) - reference).abs() <= TOL {
                admissible += 1;
                let w = 64 * samples * (2 * depth + 1);
                let replace = match best {
                    None => true,
                    Some((_, _, bw)) => w < bw,
                };
                if replace {
                    best = Some((name, samples, w));
                }
            }
        }
    }

    let (bounces_name, samples, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"bounces\":\"{}\",\"samples\":{}}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        bounces_name, samples, work, total, admissible
    );
}
