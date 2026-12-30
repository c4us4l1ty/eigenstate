// Crucible corpus workload: 4x4 integer matrix multiply over fixed arrays,
// searched over loop-blocking tile sizes.
//
// The arithmetic is integer and small (|values| <= 16, sums well below
// 2^53), so every partial sum is exact in binary64 and every blocking order
// produces bit-identical results. That is deliberate: this workload exists
// to measure realization costs (time, footprint, search behaviour) under a
// *proven-equivalent* variation, not to litigate floating-point order.
// The tiled and naive products are compared inside the program itself —
// the constraint below is an executable check, not a proof claim.
//
// The work model is declared and uncalibrated (`calibration: "none"`):
// 64 multiply-adds for every tile, plus an abstract loop-overhead charge
// per tile visit (one: 64, two: 16, four: 4). The winner under this model
// (tile quad, 68) is the least-work configuration *under the declared
// model* — not a measured wall-time claim. bench/crucible_corpus.mjs
// measures the actual binaries; this file declares the space.

space tiling {
    tile: enum { single, pair, quad }
}

fn tile_size(tile: tile) -> int {
    if tile == single {
        return 1
    }
    if tile == pair {
        return 2
    }
    return 4
}

fn matmul_naive() -> [int; 16] {
    let a: [int; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
    let b: [int; 16] = [1, 3, 5, 7, 2, 4, 6, 1, 3, 5, 7, 2, 4, 6, 1, 3]
    let c: [int; 16] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    let i: int = 0
    while i < 4 {
        let j: int = 0
        while j < 4 {
            let k: int = 0
            while k < 4 {
                c[i * 4 + j] = c[i * 4 + j] + a[i * 4 + k] * b[k * 4 + j]
                k = k + 1
            }
            j = j + 1
        }
        i = i + 1
    }
    return c
}

fn matmul_tiled(tile: tile) -> [int; 16] {
    let a: [int; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
    let b: [int; 16] = [1, 3, 5, 7, 2, 4, 6, 1, 3, 5, 7, 2, 4, 6, 1, 3]
    let c: [int; 16] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    let ts = tile_size(tile)
    let ii: int = 0
    while ii < 4 {
        let jj: int = 0
        while jj < 4 {
            let kk: int = 0
            while kk < 4 {
                let i: int = ii
                while i < ii + ts {
                    let k: int = kk
                    while k < kk + ts {
                        let j: int = jj
                        while j < jj + ts {
                            c[i * 4 + j] = c[i * 4 + j] + a[i * 4 + k] * b[k * 4 + j]
                            j = j + 1
                        }
                        k = k + 1
                    }
                    i = i + 1
                }
                kk = kk + ts
            }
            jj = jj + ts
        }
        ii = ii + ts
    }
    return c
}

fn checksum(c: [int; 16]) -> int {
    let total: int = 0
    let i: int = 0
    while i < 16 {
        total = total + c[i]
        i = i + 1
    }
    return total
}

fn work(tile: tile) -> int {
    if tile == single {
        return 128
    }
    if tile == pair {
        return 80
    }
    return 68
}

constraint correct {
    checksum(matmul_tiled(cfg.tile)) == checksum(matmul_naive())
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space tiling
    subject to [correct]
    cost ops
    minimize work(cfg.tile) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print checksum(matmul_naive())
    print checksum(matmul_tiled(quad))
}
