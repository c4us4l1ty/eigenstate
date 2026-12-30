// Hand-written Rust counterpart for examples/crypto.es (Crucible corpus).
//
// Same declared inputs (fixed 32-bit plaintext 17737*65536 + 18245,
// key-derived round keys (48879 + i*40503) mod 2^16), same Feistel
// round (halves swap; left xor F(right, round key)), same round
// functions (light: (r*251 + kr) mod 2^16; heavy: that plus two
// xorshift-8 folds and a second multiply by 40503), same decryption
// inverse, same diffusion metric (flip each of the 32 plaintext bits,
// count differing ciphertext bits; bar 320 of 1024), same work model
// (light round 2 units, heavy round 5), and the same selection rule
// (least work among lossless, sufficiently diffusing configurations,
// first grid order wins ties). The .es original spells xor/shift out
// in exact integer arithmetic; the u32 ops here agree bit-for-bit.
// Kept out of examples/ so Cargo does not autodiscover it as a target;
// compiled directly by bench/crucible_corpus.mjs via the same rustc
// driver the Eigenstate backend uses. No speedup claim is made from
// this file — result parity is the comparison that matters.

const RESOLUTION: i64 = 16;
const DIFFUSION_BAR: i64 = 320;
const PLAINTEXT: u32 = 17737 * 65536 + 18245;

fn round_key(i: u32) -> u32 {
    (48879 + i * 40503) % 65536
}

fn fval(r16: u32, kr: u32, heavy: bool) -> u32 {
    let mut x = (r16 * 251 + kr) % 65536;
    if heavy {
        x ^= x >> 8;
        x = (x * 40503) % 65536;
        x ^= x >> 8;
    }
    x
}

fn encrypt(packed: u32, rounds: u32, heavy: bool) -> u32 {
    let mut l = packed / 65536;
    let mut r = packed % 65536;
    for i in 0..rounds {
        let t = l ^ fval(r, round_key(i), heavy);
        l = r;
        r = t;
    }
    l * 65536 + r
}

fn decrypt(packed: u32, rounds: u32, heavy: bool) -> u32 {
    let mut l = packed / 65536;
    let mut r = packed % 65536;
    let mut i = rounds as i64 - 1;
    while i >= 0 {
        let prev_r = l;
        let prev_l = r ^ fval(prev_r, round_key(i as u32), heavy);
        l = prev_l;
        r = prev_r;
        i -= 1;
    }
    l * 65536 + r
}

fn diffusion(rounds: u32, heavy: bool) -> i64 {
    let base = encrypt(PLAINTEXT, rounds, heavy);
    let mut total: i64 = 0;
    for b in 0..32 {
        let flipped = PLAINTEXT ^ (1u32 << b);
        total += (base ^ encrypt(flipped, rounds, heavy)).count_ones() as i64;
    }
    total
}

fn main() {
    // Resolution-16 sampled grid over rounds in [1, 8], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (1.0f64 + 7.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let modes: [(&str, bool, i64); 2] = [("light", false, 2), ("heavy", true, 5)];
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (rounds, fmode name, work)
    let mut best: Option<(i64, &str, i64)> = None;
    for &rounds in &sample_values {
        for &(name, heavy, per_round) in &modes {
            total += 1;
            let r = rounds as u32;
            let lossless = decrypt(encrypt(PLAINTEXT, r, heavy), r, heavy) == PLAINTEXT;
            if lossless && diffusion(r, heavy) >= DIFFUSION_BAR {
                admissible += 1;
                let w = per_round * rounds;
                let replace = match best {
                    None => true,
                    Some((_, _, bw)) => w < bw,
                };
                if replace {
                    best = Some((rounds, name, w));
                }
            }
        }
    }

    let (rounds, fmode_name, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"rounds\":{},\"fmode\":\"{}\"}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        rounds, fmode_name, work, total, admissible
    );
}
