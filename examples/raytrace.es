// Crucible corpus workload: a tiny recursive ray tracer over fixed arrays,
// searched over (reflection bounces, samples per pixel).
//
// The scene is three spheres; every pixel casts a primary ray from a fixed
// camera, and `trace` shades the nearest hit (simple diffuse term) plus,
// per bounce depth, a reflected ray shaded recursively. The search asks
// the quality-ladder question every renderer asks: what is the cheapest
// configuration whose image still matches the reference render (double
// bounce, 4 samples — computed in-program by the fidelity constraint)
// within the profile tolerance?
//
// The work model is declared and uncalibrated (`calibration: "none"`):
// one primary ray per pixel-sample, each bounce costing two more primary
// rays (a reflected ray plus its shading), so
// work = 64 * samples * (2 * depth + 1). The winner is least-work
// admissible *under that model*; bench/crucible_corpus.mjs measures the
// actual binaries against a hand-written Rust counterpart.
//
// Measured over the 12 (bounces × samples) configurations at the profile
// tolerance 0.08: flat shading deviates from the reference by at least
// 0.101 at every sample count and is inadmissible throughout; the
// cheapest faithful render is one bounce with 2 samples (deviation
// 0.062, work 384). 6 of 12 configurations are admissible; the winner is
// {"bounces":"single","samples":2} at objective 384.

space render {
    bounces: enum { flat, single, double }
    samples: int in [1, 4]
}

profile quality {
    tol: real = 0.08
}

fn depth_of(bounces: bounces) -> int {
    if bounces == flat {
        return 0
    }
    if bounces == single {
        return 1
    }
    return 2
}

fn trace(ox: real, oy: real, oz: real, dx: real, dy: real, dz: real, depth: int) -> real {
    let cx: [real; 3] = [0.0, -1.8, 1.9]
    let cy: [real; 3] = [0.0, -0.6, 0.9]
    let cz: [real; 3] = [2.0, 3.0, 4.0]
    let rad: [real; 3] = [1.2, 0.8, 0.7]
    let closest_t: real = 1000000000.0
    let hit_i: int = -1
    let s: int = 0
    while s < 3 {
        let ocx = ox - cx[s]
        let ocy = oy - cy[s]
        let ocz = oz - cz[s]
        let b = ocx * dx + ocy * dy + ocz * dz
        let cc = ocx * ocx + ocy * ocy + ocz * ocz - rad[s] * rad[s]
        let disc = b * b - cc
        if disc >= 0.0 {
            let sq = sqrt(disc)
            let t = -b - sq
            if t >= 0.01 && t < closest_t {
                closest_t = t
                hit_i = s
            }
            if t < 0.01 {
                let t2 = -b + sq
                if t2 >= 0.01 && t2 < closest_t {
                    closest_t = t2
                    hit_i = s
                }
            }
        }
        s = s + 1
    }
    if hit_i < 0 {
        return 0.35 + 0.3 * (dy * 0.5 + 0.5)
    }
    let hx = ox + dx * closest_t
    let hy = oy + dy * closest_t
    let hz = oz + dz * closest_t
    let nx = (hx - cx[hit_i]) / rad[hit_i]
    let ny = (hy - cy[hit_i]) / rad[hit_i]
    let nz = (hz - cz[hit_i]) / rad[hit_i]
    let diff = nx * -0.5 + ny * -0.8 + nz * -0.6
    let local = 0.25 + 0.75 * max(0.0, diff)
    if depth <= 0 {
        return local
    }
    let d2 = dx * nx + dy * ny + dz * nz
    let rx = dx - 2.0 * d2 * nx
    let ry = dy - 2.0 * d2 * ny
    let rz = dz - 2.0 * d2 * nz
    let refl = trace(hx + nx * 0.001, hy + ny * 0.001, hz + nz * 0.001, rx, ry, rz, depth - 1)
    return local * 0.6 + refl * 0.4
}

fn pixel_brightness(depth: int, samples: int, px: int, py: int) -> real {
    let total: real = 0.0
    let s: int = 0
    while s < samples {
        let off = ((s + 0.5) / samples) - 0.5
        let dx0 = (px - 3.5) * 0.25 + off * 0.25
        let dy0 = (py - 3.5) * 0.25 - off * 0.25
        let len = sqrt(dx0 * dx0 + dy0 * dy0 + 1.0)
        total = total + trace(0.0, 0.0, -6.0, dx0 / len, dy0 / len, 1.0 / len, depth)
        s = s + 1
    }
    return total / samples
}

fn checksum(depth: int, samples: int) -> real {
    let total: real = 0.0
    let py: int = 0
    while py < 8 {
        let px: int = 0
        while px < 8 {
            total = total + pixel_brightness(depth, samples, px, py)
            px = px + 1
        }
        py = py + 1
    }
    return total
}

fn work(bounces: bounces, samples: int) -> int {
    return 64 * samples * (2 * depth_of(bounces) + 1)
}

constraint reference_match {
    abs(checksum(depth_of(cfg.bounces), cfg.samples) - checksum(2, 4)) <= profile.tol
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space render
    profile quality
    subject to [reference_match]
    cost ops
    minimize work(cfg.bounces, cfg.samples) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print checksum(0, 1)
    print checksum(2, 4)
}
