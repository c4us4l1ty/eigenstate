// M5 structural candidate: particle-wise interaction summation versus a
// cell-partitioned (spatial-hash) traversal over the same particle set.
//
// This is the first *structural* candidate in ARCHITECTURE-v1 §8 I4's sense
// (Appendix B's Cartesian↔elements pair is representational): the two
// realizations do not evaluate the same pairs in the same order — the
// partitioned one bins the particles into a `cells × cells` grid and, for
// each cell pair, either evaluates the cross pairs or *skips the pair
// entirely* on the strength of a box-distance test. What makes the skip
// legitimate is the interaction kernel: a smooth compactly supported bump,
//
//     w(r²) = exp(−r²) − exp(−4)   for r² < 4,  0 beyond,
//
// so every pair at distance ≥ 2 contributes exactly nothing. The program
// does not assert that; it checks it two ways, as two constraints:
//
//   * `safe` — the traversal reports the tightest *margin* it actually
//     exercised, min over skipped cell pairs of (box distance / 2). The box
//     distance is a lower bound on every particle distance across the two
//     cells, so margin ≥ 1 means every skipped pair was beyond the support.
//   * `exact` — the partitioned sum agrees with the particle-wise reference
//     sum to 1e-9 (a differential check the witness re-runs independently).
//
// The objective is the logical work each realization performs, *counted by
// the traversal itself*: one unit per kernel evaluation, plus one unit per
// cell pair whose boxes are tested. Nothing is a hand-written formula — the
// counts come from executing the algorithm, so a change of `cells` changes
// the measured work. The model is declared uncalibrated (`calibration:
// "none"`) and claims no wall-time.
//
// The search returns `{cells: 3}` at 446 counted work. The two realizations an
// author writes by hand here cost 666 (every pair) and 672 (blocking into a
// 2×2 grid — with 3 km cells nothing is ever skipped, so blocking buys
// nothing); the 3×3 partition is neither of them and costs 33 % less work.
// Its differential is 3.6e-15 against the 1e-9 tolerance and its exercised
// margin is exactly 1.0, the tightest skip the box test allows. The judge is
// `src/structural.mjs` (`npm run structural:gate`), which recomputes every
// number independently, runs this file through the interpreter and the C
// backend, and checks that the witness *discriminates*: widening the kernel's
// support past the box cutoff must destroy the partitioned winner. It does —
// the winner moves to `{cells: 4}` and admissible falls from 6 to 3.

cost ops {
    unit: "interaction_evaluations"
    calibration: "none"
}

// ---- the particle set -------------------------------------------------------
// A 6×6 lattice with a deterministic, bounded jitter (±0.25 km, well inside
// the 1 km lattice spacing), so the box test is conservative rather than
// accidentally tight: box distance is strictly below particle distance.
fn px(i: int) -> real {
    return 0.5 + (i % 6) + 0.25 * sin(2.399963 * i)
}

fn py(i: int) -> real {
    return 0.5 + floor(i / 6) + 0.25 * cos(1.618034 * i)
}

// ---- the interaction kernel -------------------------------------------------
fn kernel(r2: real) -> real {
    // compactly supported: exactly zero at and beyond r = 2
    if r2 >= 4.0 {
        return 0.0
    }
    return exp(0.0 - r2) - exp(0.0 - 4.0)
}

fn pair_energy(i: int, j: int) -> real {
    let dx: real = px(i) - px(j)
    let dy: real = py(i) - py(j)
    return kernel(dx * dx + dy * dy)
}

// ---- realization A: particle-wise (the hand-written reference) --------------
fn reference_total() -> real {
    let total: real = 0.0
    let i: int = 0
    while i < 36 {
        let j: int = i + 1
        while j < 36 {
            total = total + pair_energy(i, j)
            j = j + 1
        }
        i = i + 1
    }
    return total
}

// ---- the traversal's result -------------------------------------------------
record Traversal {
    work: int,
    total: real,
    margin: real
}

fn zero_ints() -> [int; 36] {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
}

fn zero_ints_37() -> [int; 37] {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
}

// Minimum distance between the axis-aligned boxes of cells ci and cj. Every
// particle in a cell lies inside that cell's box, so this lower-bounds every
// particle pair across the two cells.
fn box_distance(ci: int, cj: int, cells: int, s: real) -> real {
    let ax: real = (ci % cells) * s
    let ay: real = floor(ci / cells) * s
    let bx: real = (cj % cells) * s
    let by: real = floor(cj / cells) * s
    let dx: real = max(0.0, max(ax - (bx + s), bx - (ax + s)))
    let dy: real = max(0.0, max(ay - (by + s), by - (ay + s)))
    return sqrt(dx * dx + dy * dy)
}

// Realization B: bin the particles into cells × cells cells (counting sort,
// one work unit per particle), then visit the upper triangle of cell pairs.
fn traverse(cells: int) -> Traversal {
    let s: real = 6.0 / cells
    let nc: int = cells * cells
    let cell_of: [int; 36] = zero_ints()
    let count: [int; 36] = zero_ints()
    let start: [int; 37] = zero_ints_37()
    let cursor: [int; 36] = zero_ints()
    let order: [int; 36] = zero_ints()
    let work: int = 0

    let i: int = 0
    while i < 36 {
        let gx: int = floor(px(i) / s)
        let gy: int = floor(py(i) / s)
        cell_of[i] = gy * cells + gx
        count[cell_of[i]] = count[cell_of[i]] + 1
        work = work + 1
        i = i + 1
    }

    let acc: int = 0
    let c: int = 0
    while c < nc {
        start[c] = acc
        cursor[c] = acc
        acc = acc + count[c]
        c = c + 1
    }
    start[nc] = acc

    i = 0
    while i < 36 {
        order[cursor[cell_of[i]]] = i
        cursor[cell_of[i]] = cursor[cell_of[i]] + 1
        i = i + 1
    }

    let total: real = 0.0
    let margin: real = 99.0
    let ci: int = 0
    while ci < nc {
        // pairs inside one cell are always evaluated
        let a: int = start[ci]
        while a < start[ci + 1] {
            let b: int = a + 1
            while b < start[ci + 1] {
                total = total + pair_energy(order[a], order[b])
                work = work + 1
                b = b + 1
            }
            a = a + 1
        }
        // cross-cell pairs: one box test each, then either evaluate or skip
        let cj: int = ci + 1
        while cj < nc {
            work = work + 1
            let d: real = box_distance(ci, cj, cells, s)
            if d < 2.0 {
                let a2: int = start[ci]
                while a2 < start[ci + 1] {
                    let b2: int = start[cj]
                    while b2 < start[cj + 1] {
                        total = total + pair_energy(order[a2], order[b2])
                        work = work + 1
                        b2 = b2 + 1
                    }
                    a2 = a2 + 1
                }
            } else {
                let ratio: real = d / 2.0
                if ratio < margin {
                    margin = ratio
                }
            }
            cj = cj + 1
        }
        ci = ci + 1
    }
    return Traversal { work: work, total: total, margin: margin }
}

space partition {
    cells: int in [1, 6]
}

constraint safe {
    traverse(cfg.cells).margin >= 1.0
}

constraint exact {
    abs(traverse(cfg.cells).total - reference_total()) <= 1e-9
}

eigenstate {
    space partition
    subject to [safe, exact]
    cost ops
    minimize traverse(cfg.cells).work as work
    strategy grid
    mode one
    limit 1
    evidence full
}

// The prints the structural gate reads back (`src/structural.mjs`): the
// counted work of every realization the space enumerates, the particle-wise
// reference sum, and the 3x3 realization's own sum and exercised margin.
fn main {
    print traverse(1).work
    print traverse(2).work
    print traverse(3).work
    print traverse(4).work
    print traverse(5).work
    print traverse(6).work
    print reference_total()
    print traverse(3).total
    print traverse(3).margin
}
