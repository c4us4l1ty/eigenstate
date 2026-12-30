// Crucible corpus workload: sparse matrix-vector product in CSR form over
// fixed arrays, searched over row-blocking sizes.
//
// The matrix is 4x4 with 9 nonzeros (row_ptr [0, 2, 4, 7, 9]); the dense
// reference below carries the same entries. All values are small integers,
// so every summation order is exact and the tiled-CSR checksum must equal
// the dense checksum bit-for-bit — the constraint is an executable check
// of the sparse representation against the dense one, in-program.
//
// Work model (declared, `calibration: "none"`): 9 multiply-adds of the
// nonzeros plus an abstract per-row-visit overhead charge — r1: 49,
// r2: 29, r4: 19 (9 nnz + 40/20/10 overhead). The winner under this model
// (r4) is least-work *under the model*; bench/crucible_corpus.mjs measures
// the actual binaries.

space blocking {
    rows: enum { r1, r2, r4 }
}

fn block_size(rows: rows) -> int {
    if rows == r1 {
        return 1
    }
    if rows == r2 {
        return 2
    }
    return 4
}

fn y_dense() -> [int; 4] {
    let dense: [int; 16] = [2, 0, 1, 0, 0, 3, 0, 4, 1, 1, 0, 2, 0, 0, 5, 1]
    let x: [int; 4] = [3, 1, 2, 4]
    let y: [int; 4] = [0, 0, 0, 0]
    let i: int = 0
    while i < 4 {
        let j: int = 0
        while j < 4 {
            y[i] = y[i] + dense[i * 4 + j] * x[j]
            j = j + 1
        }
        i = i + 1
    }
    return y
}

fn y_csr(rows: rows) -> [int; 4] {
    let row_ptr: [int; 5] = [0, 2, 4, 7, 9]
    let col: [int; 9] = [0, 2, 1, 3, 0, 1, 3, 2, 3]
    let val: [int; 9] = [2, 1, 3, 4, 1, 1, 2, 5, 1]
    let x: [int; 4] = [3, 1, 2, 4]
    let y: [int; 4] = [0, 0, 0, 0]
    let rs = block_size(rows)
    let ii: int = 0
    while ii < 4 {
        let i: int = ii
        while i < ii + rs {
            let k: int = row_ptr[i]
            while k < row_ptr[i + 1] {
                y[i] = y[i] + val[k] * x[col[k]]
                k = k + 1
            }
            i = i + 1
        }
        ii = ii + rs
    }
    return y
}

fn checksum(y: [int; 4]) -> int {
    let total: int = 0
    let i: int = 0
    while i < 4 {
        total = total + y[i]
        i = i + 1
    }
    return total
}

fn work(rows: rows) -> int {
    if rows == r1 {
        return 49
    }
    if rows == r2 {
        return 29
    }
    return 19
}

constraint correct {
    checksum(y_csr(cfg.rows)) == checksum(y_dense())
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space blocking
    subject to [correct]
    cost ops
    minimize work(cfg.rows) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print checksum(y_dense())
    print checksum(y_csr(r4))
}
