// Hand-written Rust counterpart for examples/matmul.es (Crucible corpus).
//
// Same declared inputs (literal 4x4 matrices), same tiled/naive products,
// same abstract work model (64 multiply-adds + per-tile-visit overhead:
// single 128, pair 80, quad 68), same selection rule (least work among
// checksum-correct configurations, first enum order wins ties). Kept out
// of examples/ so Cargo does not autodiscover it as a target; compiled
// directly by bench/crucible_corpus.mjs via the same rustc driver the
// Eigenstate backend uses. No speedup claim is made from this file —
// result parity is the comparison that matters.

const A: [i64; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const B: [i64; 16] = [1, 3, 5, 7, 2, 4, 6, 1, 3, 5, 7, 2, 4, 6, 1, 3];

fn matmul_naive() -> [i64; 16] {
    let mut c = [0i64; 16];
    for i in 0..4 {
        for j in 0..4 {
            for k in 0..4 {
                c[i * 4 + j] += A[i * 4 + k] * B[k * 4 + j];
            }
        }
    }
    c
}

fn matmul_tiled(ts: usize) -> [i64; 16] {
    let mut c = [0i64; 16];
    let mut ii = 0;
    while ii < 4 {
        let mut jj = 0;
        while jj < 4 {
            let mut kk = 0;
            while kk < 4 {
                for i in ii..ii + ts {
                    for k in kk..kk + ts {
                        for j in jj..jj + ts {
                            c[i * 4 + j] += A[i * 4 + k] * B[k * 4 + j];
                        }
                    }
                }
                kk += ts;
            }
            jj += ts;
        }
        ii += ts;
    }
    c
}

fn checksum(c: &[i64; 16]) -> i64 {
    c.iter().sum()
}

fn main() {
    let expected = checksum(&matmul_naive());
    let tiles: [(&str, usize, i64); 3] = [("single", 1, 128), ("pair", 2, 80), ("quad", 4, 68)];
    let mut admissible = 0;
    let mut best: Option<(&str, i64)> = None;
    for (name, ts, work) in tiles {
        if checksum(&matmul_tiled(ts)) == expected {
            admissible += 1;
            if best.is_none() || work < best.unwrap().1 {
                best = Some((name, work));
            }
        }
    }
    let (tile, work) = best.expect("no admissible tile");
    println!(
        "{{\"chosen\":{{\"tile\":\"{}\"}},\"work\":{},\"total\":3,\"admissible\":{},\"checksum\":{}}}",
        tile, work, admissible, expected
    );
}
