// Crucible corpus workload: a tiled 5-point stencil searched over
// (tile shape, loop order) under a simulated cache.
//
// The kernel evaluates, for every cell of a 16x16 formula-defined
// grid A, the clamped-neighbour sum
//   B[i][j] = A[i][j] + A[i-1][j] + A[i+1][j] + A[i][j-1] + A[i][j+1]
// (indices clamped at the edges). Each output
// touches six simulated words: five reads of A (centre, up, down,
// left, right) and one write of B, through a fixed direct-mapped
// cache (16 sets x 4-word lines, write-allocate; 64 words resident:
// A at words 0..255, B at 256..511). The cache is executable
// in-program: `touch` carries tag/valid/miss state in one packed
// array (Eigenstate arrays are values, so state threads through the
// return). Misses are a *simulated* cost model, declared and
// uncalibrated (`calibration: "none"`) — not a hardware measurement;
// the corpus harness measures the compiled binaries separately.
//
// The search asks the locality question: which loop structure keeps
// the stencil's row reuse resident? The objective is the simulated
// miss count; `correct` requires the tiled stencil to reproduce the
// naive reference checksum exactly (weighted, so any misplaced
// output is caught), and `miss_budget` caps simulated misses.
//
// Measured over the 6 (tile x order) configurations (compulsory
// floor: 128 lines): row-major order wins everywhere and keeps its
// three live rows resident in the 64-word cache — none/ij 575,
// block8/ij 607, block4/ij 608 misses — while tiling only re-reads
// halo rows and column-major order thrashes (block4/ji 716,
// none/ji 848, block8/ji 862). The 650 budget admits exactly the
// three ij configurations; the winner is {"tile":"none","order":"ij"}
// at 575 misses. 3 of 6 configurations are admissible.

space locality {
    tile: enum { none, block4, block8 }
    order: enum { ij, ji }
}

fn tile_h_of(tile: tile) -> int {
    if tile == block4 {
        return 4
    }
    if tile == block8 {
        return 8
    }
    return 16
}

fn tile_w_of(tile: tile) -> int {
    if tile == block4 {
        return 4
    }
    if tile == block8 {
        return 8
    }
    return 16
}

fn aval(i: int, j: int) -> int {
    return (((i * 16 + j) * 7) % 13) - 6
}

fn clamp16(v: int) -> int {
    if v < 0 {
        return 0
    }
    if v > 15 {
        return 15
    }
    return v
}

fn fresh_cache() -> [int; 129] {
    let st: [int; 129] = [
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
        -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0
    ]
    return st
}

fn touch(st0: [int; 129], addr: int) -> [int; 129] {
    let st: [int; 129] = st0
    let line: int = floor(addr / 4)
    let set: int = line % 16
    let tag: int = floor(line / 16)
    if st[64 + set] == 1 && st[set] == tag {
        return st
    }
    st[set] = tag
    st[64 + set] = 1
    st[128] = st[128] + 1
    return st
}

fn misses(tile: tile, order: order) -> int {
    let st: [int; 129] = fresh_cache()
    let th: int = tile_h_of(tile)
    let tw: int = tile_w_of(tile)
    let bi: int = 0
    while bi < 16 {
        let bj: int = 0
        while bj < 16 {
            if order == ij {
                let i: int = bi
                while i < bi + th {
                    let j: int = bj
                    while j < bj + tw {
                        st = touch(st, i * 16 + j)
                        st = touch(st, clamp16(i - 1) * 16 + j)
                        st = touch(st, clamp16(i + 1) * 16 + j)
                        st = touch(st, i * 16 + clamp16(j - 1))
                        st = touch(st, i * 16 + clamp16(j + 1))
                        st = touch(st, 256 + i * 16 + j)
                        j = j + 1
                    }
                    i = i + 1
                }
            } else {
                let j: int = bj
                while j < bj + tw {
                    let i: int = bi
                    while i < bi + th {
                        st = touch(st, i * 16 + j)
                        st = touch(st, clamp16(i - 1) * 16 + j)
                        st = touch(st, clamp16(i + 1) * 16 + j)
                        st = touch(st, i * 16 + clamp16(j - 1))
                        st = touch(st, i * 16 + clamp16(j + 1))
                        st = touch(st, 256 + i * 16 + j)
                        i = i + 1
                    }
                    j = j + 1
                }
            }
            bj = bj + tw
        }
        bi = bi + th
    }
    return st[128]
}

fn stencil_sum(b: [int; 256]) -> int {
    let total: int = 0
    let k: int = 0
    while k < 256 {
        total = total + (k + 1) * b[k]
        k = k + 1
    }
    return total
}

fn stencil_val(i: int, j: int) -> int {
    return aval(i, j) + aval(clamp16(i - 1), j) + aval(clamp16(i + 1), j) + aval(i, clamp16(j - 1)) + aval(i, clamp16(j + 1))
}

fn stenciled(tile: tile, order: order) -> [int; 256] {
    let b: [int; 256] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    ]
    let th: int = tile_h_of(tile)
    let tw: int = tile_w_of(tile)
    let bi: int = 0
    while bi < 16 {
        let bj: int = 0
        while bj < 16 {
            if order == ij {
                let i: int = bi
                while i < bi + th {
                    let j: int = bj
                    while j < bj + tw {
                        b[i * 16 + j] = stencil_val(i, j)
                        j = j + 1
                    }
                    i = i + 1
                }
            } else {
                let j: int = bj
                while j < bj + tw {
                    let i: int = bi
                    while i < bi + th {
                        b[i * 16 + j] = stencil_val(i, j)
                        i = i + 1
                    }
                    j = j + 1
                }
            }
            bj = bj + tw
        }
        bi = bi + th
    }
    return b
}

fn reference_checksum() -> int {
    let b: [int; 256] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    ]
    let i: int = 0
    while i < 16 {
        let j: int = 0
        while j < 16 {
            b[i * 16 + j] = stencil_val(i, j)
            j = j + 1
        }
        i = i + 1
    }
    return stencil_sum(b)
}

constraint correct {
    stencil_sum(stenciled(cfg.tile, cfg.order)) == reference_checksum()
}

constraint miss_budget {
    misses(cfg.tile, cfg.order) <= 650
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space locality
    subject to [correct, miss_budget]
    cost ops
    minimize misses(cfg.tile, cfg.order) as misses
    mode one
    limit 1
    evidence full
}

fn main {
    print reference_checksum()
    print misses(block4, ij)
    print stencil_sum(stenciled(block4, ij))
}
