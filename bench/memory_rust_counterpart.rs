// Hand-written Rust counterpart for examples/memory.es (Crucible corpus).
//
// Same declared inputs (16x16 formula grid aval(i,j) = ((i*16+j)*7
// mod 13) - 6, clamped 5-point stencil), same tile shapes (none
// 16x16, block4, block8), same loop orders (ij, ji), same simulated
// cache (direct-mapped, 16 sets x 4-word lines, write-allocate) and
// the same per-element touch sequence (centre, up, down, left,
// right reads of A at words 0..255, then the B write at 256 + i*16+j),
// same weighted reference checksum, same miss budget (650), and the
// same selection rule (fewest simulated misses among correct,
// in-budget configurations, first grid order wins ties). The .es
// original threads cache state through packed-array values; the
// mutable arrays here produce identical miss counts. Kept out of
// examples/ so Cargo does not autodiscover it as a target; compiled
// directly by bench/crucible_corpus.mjs via the same rustc driver the
// Eigenstate backend uses. No speedup claim is made from this file —
// result parity is the comparison that matters.

const MISS_BUDGET: i64 = 650;

fn aval(i: i64, j: i64) -> i64 {
    (((i * 16 + j) * 7) % 13) - 6
}

fn clamp16(v: i64) -> i64 {
    if v < 0 {
        0
    } else if v > 15 {
        15
    } else {
        v
    }
}

fn stencil_val(i: i64, j: i64) -> i64 {
    aval(i, j)
        + aval(clamp16(i - 1), j)
        + aval(clamp16(i + 1), j)
        + aval(i, clamp16(j - 1))
        + aval(i, clamp16(j + 1))
}

struct Cache {
    tags: [i64; 16],
    valid: [bool; 16],
    misses: i64,
}

impl Cache {
    fn new() -> Cache {
        Cache { tags: [-1; 16], valid: [false; 16], misses: 0 }
    }
    fn touch(&mut self, addr: i64) {
        let line = addr / 4;
        let set = (line % 16) as usize;
        let tag = line / 16;
        if self.valid[set] && self.tags[set] == tag {
            return;
        }
        self.tags[set] = tag;
        self.valid[set] = true;
        self.misses += 1;
    }
    fn touch_element(&mut self, i: i64, j: i64) {
        self.touch(i * 16 + j);
        self.touch(clamp16(i - 1) * 16 + j);
        self.touch(clamp16(i + 1) * 16 + j);
        self.touch(i * 16 + clamp16(j - 1));
        self.touch(i * 16 + clamp16(j + 1));
        self.touch(256 + i * 16 + j);
    }
}

fn misses(th: i64, tw: i64, ji: bool) -> i64 {
    let mut cache = Cache::new();
    let mut bi = 0;
    while bi < 16 {
        let mut bj = 0;
        while bj < 16 {
            if ji {
                let mut j = bj;
                while j < bj + tw {
                    let mut i = bi;
                    while i < bi + th {
                        cache.touch_element(i, j);
                        i += 1;
                    }
                    j += 1;
                }
            } else {
                let mut i = bi;
                while i < bi + th {
                    let mut j = bj;
                    while j < bj + tw {
                        cache.touch_element(i, j);
                        j += 1;
                    }
                    i += 1;
                }
            }
            bj += tw;
        }
        bi += th;
    }
    cache.misses
}

fn stencil_sum(b: &[i64; 256]) -> i64 {
    let mut total: i64 = 0;
    for k in 0..256 {
        total += (k as i64 + 1) * b[k];
    }
    total
}

fn stenciled(th: i64, tw: i64, ji: bool) -> [i64; 256] {
    let mut b: [i64; 256] = [0; 256];
    let mut bi = 0;
    while bi < 16 {
        let mut bj = 0;
        while bj < 16 {
            if ji {
                let mut j = bj;
                while j < bj + tw {
                    let mut i = bi;
                    while i < bi + th {
                        b[(i * 16 + j) as usize] = stencil_val(i, j);
                        i += 1;
                    }
                    j += 1;
                }
            } else {
                let mut i = bi;
                while i < bi + th {
                    let mut j = bj;
                    while j < bj + tw {
                        b[(i * 16 + j) as usize] = stencil_val(i, j);
                        j += 1;
                    }
                    i += 1;
                }
            }
            bj += tw;
        }
        bi += th;
    }
    b
}

fn reference_checksum() -> i64 {
    let mut b: [i64; 256] = [0; 256];
    for i in 0..16 {
        for j in 0..16 {
            b[(i * 16 + j) as usize] = stencil_val(i, j);
        }
    }
    stencil_sum(&b)
}

fn main() {
    let tiles: [(&str, i64, i64); 3] = [("none", 16, 16), ("block4", 4, 4), ("block8", 8, 8)];
    let orders: [(&str, bool); 2] = [("ij", false), ("ji", true)];
    let reference = reference_checksum();
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (tile name, order name, misses)
    let mut best: Option<(&str, &str, i64)> = None;
    for &(tname, th, tw) in &tiles {
        for &(oname, ji) in &orders {
            total += 1;
            let m = misses(th, tw, ji);
            if stencil_sum(&stenciled(th, tw, ji)) == reference && m <= MISS_BUDGET {
                admissible += 1;
                let replace = match best {
                    None => true,
                    Some((_, _, bm)) => m < bm,
                };
                if replace {
                    best = Some((tname, oname, m));
                }
            }
        }
    }

    let (tile_name, order_name, miss_count) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"tile\":\"{}\",\"order\":\"{}\"}},\"objective\":{},\"total\":{},\"admissible\":{}}}",
        tile_name, order_name, miss_count, total, admissible
    );
}
