// Hand-written Rust counterpart for examples/sparse_matvec.es (Crucible corpus).
//
// Same declared inputs (4x4 matrix with 9 nonzeros in CSR row_ptr
// [0, 2, 4, 7, 9], dense reference 16 entries, x = [3, 1, 2, 4]), same
// row-blocked CSR sweep (block sizes 1 / 2 / 4), same abstract work model
// (r1: 49, r2: 29, r4: 19), and the same selection rule (least work among
// configurations whose CSR checksum equals the dense checksum, first
// enum order wins ties). All values are small integers, so the equality
// is exact in every summation order. Kept out of examples/ so Cargo does
// not autodiscover it as a target; compiled directly by
// bench/crucible_corpus.mjs via the same rustc driver the Eigenstate
// backend uses. No speedup claim is made from this file — result parity
// is the comparison that matters.

const ROW_PTR: [i64; 5] = [0, 2, 4, 7, 9];
const COL: [usize; 9] = [0, 2, 1, 3, 0, 1, 3, 2, 3];
const VAL: [i64; 9] = [2, 1, 3, 4, 1, 1, 2, 5, 1];
const DENSE: [i64; 16] = [2, 0, 1, 0, 0, 3, 0, 4, 1, 1, 0, 2, 0, 0, 5, 1];
const X: [i64; 4] = [3, 1, 2, 4];

fn y_dense() -> [i64; 4] {
    let mut y = [0i64; 4];
    for i in 0..4 {
        for j in 0..4 {
            y[i] += DENSE[i * 4 + j] * X[j];
        }
    }
    y
}

fn y_csr(block: usize) -> [i64; 4] {
    let mut y = [0i64; 4];
    let mut ii = 0usize;
    while ii < 4 {
        let mut i = ii;
        while i < ii + block {
            let mut k = ROW_PTR[i] as usize;
            while k < ROW_PTR[i + 1] as usize {
                y[i] += VAL[k] * X[COL[k]];
                k += 1;
            }
            i += 1;
        }
        ii += block;
    }
    y
}

fn checksum(y: &[i64; 4]) -> i64 {
    y.iter().sum()
}

fn main() {
    let blocks: [(&str, usize, i64); 3] = [("r1", 1, 49), ("r2", 2, 29), ("r4", 4, 19)];
    let dense_sum = checksum(&y_dense());
    let mut total = 0usize;
    let mut admissible = 0usize;
    let mut best: Option<(&str, i64)> = None;
    for &(name, block, w) in &blocks {
        total += 1;
        if checksum(&y_csr(block)) == dense_sum {
            admissible += 1;
            let replace = match best {
                None => true,
                Some((_, bw)) => w < bw,
            };
            if replace {
                best = Some((name, w));
            }
        }
    }

    let (rows, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"rows\":\"{}\"}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        rows, work, total, admissible
    );
}
