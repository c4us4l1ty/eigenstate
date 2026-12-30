// Hand-written Rust counterpart for examples/concurrency.es (Crucible corpus).
//
// Same declared inputs (shared cells initialised to
// [-4,1,-3,2,-2,3,-1,4,0,-4,1,-3,2,-2,3,-1]; worker A updates cells
// (2k mod 16) by ((k mod 3)+1), worker B cells ((3k+1) mod 16) by
// -((k mod 4)+1), k = 0..8), same micro-op decomposition (read into
// a register, add delta, write back), same round-robin scheduler
// (up to `chunk` micro-ops per turn, `order` picks the first
// worker, exhausted workers are skipped), same serial reference
// (A then B, atomically), same quantum cap (4), same work model
// (48 + 4 * floor(48 / chunk)), resolution-16 sampled grid over
// chunk in [1, 6], and the same selection rule (least work among
// serialisable, in-cap schedules, first grid order wins ties).
// This is a deterministic interleaving model, not a claim about
// real threads. Kept out of examples/ so Cargo does not
// autodiscover it as a target; compiled directly by
// bench/crucible_corpus.mjs via the same rustc driver the Eigenstate
// backend uses. No speedup claim is made from this file — result
// parity is the comparison that matters.

const RESOLUTION: i64 = 16;
const INIT: [i64; 16] = [-4, 1, -3, 2, -2, 3, -1, 4, 0, -4, 1, -3, 2, -2, 3, -1];

fn a_cell(k: i64) -> usize {
    ((k * 2) % 16) as usize
}

fn a_delta(k: i64) -> i64 {
    (k % 3) + 1
}

fn b_cell(k: i64) -> usize {
    ((k * 3 + 1) % 16) as usize
}

fn b_delta(k: i64) -> i64 {
    -((k % 4) + 1)
}

fn weighted_sum(cells: &[i64; 16]) -> i64 {
    let mut total: i64 = 0;
    for k in 0..16 {
        total += (k as i64 + 1) * cells[k];
    }
    total
}

fn serial() -> [i64; 16] {
    let mut cells = INIT;
    for k in 0..8 {
        cells[a_cell(k)] += a_delta(k);
    }
    for k in 0..8 {
        cells[b_cell(k)] += b_delta(k);
    }
    cells
}

fn simulate(chunk: i64, a_first: bool) -> [i64; 16] {
    let mut cells = INIT;
    let mut apos: i64 = 0;
    let mut bpos: i64 = 0;
    let mut areg: i64 = 0;
    let mut breg: i64 = 0;
    let mut turn_a = a_first;
    while apos < 24 || bpos < 24 {
        if turn_a {
            if apos < 24 {
                let mut n: i64 = 0;
                while n < chunk && apos < 24 {
                    let item = apos / 3;
                    let phase = apos % 3;
                    if phase == 0 {
                        areg = cells[a_cell(item)];
                    }
                    if phase == 1 {
                        areg += a_delta(item);
                    }
                    if phase == 2 {
                        cells[a_cell(item)] = areg;
                    }
                    apos += 1;
                    n += 1;
                }
            }
        } else if bpos < 24 {
            let mut n: i64 = 0;
            while n < chunk && bpos < 24 {
                let item = bpos / 3;
                let phase = bpos % 3;
                if phase == 0 {
                    breg = cells[b_cell(item)];
                }
                if phase == 1 {
                    breg += b_delta(item);
                }
                if phase == 2 {
                    cells[b_cell(item)] = breg;
                }
                bpos += 1;
                n += 1;
            }
        }
        turn_a = !turn_a;
    }
    cells
}

fn main() {
    // Resolution-16 sampled grid over chunk in [1, 6], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (1.0f64 + 5.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let orders: [(&str, bool); 2] = [("ab", true), ("ba", false)];
    let reference = weighted_sum(&serial());
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (chunk, order name, work)
    let mut best: Option<(i64, &str, i64)> = None;
    for &chunk in &sample_values {
        for &(oname, a_first) in &orders {
            total += 1;
            if chunk <= 4 && weighted_sum(&simulate(chunk, a_first)) == reference {
                admissible += 1;
                let w = 48 + 4 * (48 / chunk);
                let replace = match best {
                    None => true,
                    Some((_, _, bw)) => w < bw,
                };
                if replace {
                    best = Some((chunk, oname, w));
                }
            }
        }
    }

    let (chunk, order_name, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"chunk\":{},\"order\":\"{}\"}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        chunk, order_name, work, total, admissible
    );
}
