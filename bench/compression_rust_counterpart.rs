// Hand-written Rust counterpart for examples/compression.es (Crucible corpus).
//
// Same declared inputs (the formula-defined 256-symbol message: a
// period-32 pattern whose second half repeats the first at distance
// 128 with a sparse mutation every 17th symbol), same greedy LZ
// tokenizer (candidate offsets 1..window, longest match, smallest
// offset wins ties, 18-symbol match cap), same bit accounting
// (literal 9 bits; match 1 + offset_bits + 5 bits), same decoder
// (byte-by-byte overlapping copy), same reference checksum (weighted
// sum (i+1) * symbol), same work model (256 * window), same work cap
// (16384), and the same selection rule (smallest encoded size among
// lossless, in-budget configurations, first grid order wins ties).
// Kept out of examples/ so Cargo does not autodiscover it as a target;
// compiled directly by bench/crucible_corpus.mjs via the same rustc
// driver the Eigenstate backend uses. No speedup claim is made from
// this file — result parity is the comparison that matters.

const RESOLUTION: i64 = 16;
const WORK_CAP: i64 = 16384;

fn base_symbol(j: i64) -> i64 {
    let motif: [i64; 4] = [1, 4, 9, 6];
    let grp = (j % 16) / 4;
    let blk = (j / 16) % 2;
    (motif[(j % 4) as usize] + grp * 5 + blk * 6) % 16
}

fn symbol_at(i: i64) -> i64 {
    if i < 128 {
        return base_symbol(i);
    }
    let shifted = base_symbol(i - 128);
    if i % 17 == 0 {
        return (shifted + 7) % 16;
    }
    shifted
}

fn reference_checksum() -> i64 {
    let mut total: i64 = 0;
    for i in 0..256 {
        total += (i + 1) * symbol_at(i);
    }
    total
}

fn encoded_bits(window: i64, offset_bits: i64, min_match: i64) -> i64 {
    let mut bits: i64 = 0;
    let mut i: i64 = 0;
    while i < 256 {
        let mut best_len: i64 = 0;
        let mut off: i64 = 1;
        while off <= window && off <= i {
            let mut len: i64 = 0;
            while i + len < 256 && len < 18 && symbol_at(i + len) == symbol_at(i + len - off) {
                len += 1;
            }
            if len > best_len {
                best_len = len;
            }
            off += 1;
        }
        if best_len >= min_match {
            bits += 1 + offset_bits + 5;
            i += best_len;
        } else {
            bits += 9;
            i += 1;
        }
    }
    bits
}

fn decoded_checksum(window: i64, min_match: i64) -> i64 {
    let mut out: [i64; 256] = [0; 256];
    let mut i: i64 = 0;
    while i < 256 {
        let mut best_len: i64 = 0;
        let mut best_off: i64 = 0;
        let mut off: i64 = 1;
        while off <= window && off <= i {
            let mut len: i64 = 0;
            while i + len < 256 && len < 18 && symbol_at(i + len) == symbol_at(i + len - off) {
                len += 1;
            }
            if len > best_len {
                best_len = len;
                best_off = off;
            }
            off += 1;
        }
        if best_len >= min_match {
            let mut j: i64 = 0;
            while j < best_len {
                out[(i + j) as usize] = out[(i + j - best_off) as usize];
                j += 1;
            }
            i += best_len;
        } else {
            out[i as usize] = symbol_at(i);
            i += 1;
        }
    }
    let mut total: i64 = 0;
    for k in 0..256 {
        total += (k + 1) * out[k as usize];
    }
    total
}

fn main() {
    // Resolution-16 sampled grid over min_match in [2, 6], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (2.0f64 + 4.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let reference = reference_checksum();
    let windows: [(&str, i64, i64); 3] = [("narrow", 8, 3), ("standard", 32, 5), ("wide", 128, 7)];
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (window name, min_match, encoded bits)
    let mut best: Option<(&str, i64, i64)> = None;
    for &(name, window, offset_bits) in &windows {
        for &min_match in &sample_values {
            total += 1;
            let work = 256 * window;
            if decoded_checksum(window, min_match) == reference && work <= WORK_CAP {
                admissible += 1;
                let bits = encoded_bits(window, offset_bits, min_match);
                let replace = match best {
                    None => true,
                    Some((_, _, bb)) => bits < bb,
                };
                if replace {
                    best = Some((name, min_match, bits));
                }
            }
        }
    }

    let (window_name, min_match, bits) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"window\":\"{}\",\"min_match\":{}}},\"objective\":{},\"total\":{},\"admissible\":{}}}",
        window_name, min_match, bits, total, admissible
    );
}
