// Hand-written Rust counterpart for examples/cognition.es (Crucible corpus).
//
// Same declared inputs (16 training + 8 held-out points over 6
// formula-defined features; first four carry the +-0.5 cluster
// offset by class parity, features 4 and 5 are distractors; labels
// are the cluster parity), same LMS trainer (zero init, samples in
// fixed order, w += 0.25 * (y - score) * x over the first `features`
// coordinates, score accumulated in feature order), same accuracy
// evaluation (sign of score; score < 0 predicts -1), same bars
// (train 16/16, held-out >= 7/8), same work model
// (epochs * 16 * features), resolution-16 sampled grid over epochs
// in [1, 12], and the same selection rule (least work among
// admissible configurations, first grid order wins ties). Kept out
// of examples/ so Cargo does not autodiscover it as a target;
// compiled directly by bench/crucible_corpus.mjs via the same rustc
// driver the Eigenstate backend uses. No speedup claim is made from
// this file — result parity is the comparison that matters.

const RESOLUTION: i64 = 16;

fn feat(s: i64, j: i64, held: bool) -> f64 {
    let mut base = (((s * 7 + j * 13) % 17) - 8) as f64 / 8.0;
    if held {
        base = (((s * 5 + j * 11 + 3) % 23) - 11) as f64 / 8.0;
    }
    if j < 4 {
        if s % 2 == 0 {
            return base + 0.5;
        }
        return base - 0.5;
    }
    base
}

fn label(s: i64) -> i64 {
    if s % 2 == 0 {
        1
    } else {
        -1
    }
}

fn predict(w: &[f64; 6], s: i64, feats: i64, held: bool) -> i64 {
    let mut score: f64 = 0.0;
    for j in 0..feats {
        score += w[j as usize] * feat(s, j, held);
    }
    if score < 0.0 {
        -1
    } else {
        1
    }
}

fn train(epochs: i64, feats: i64) -> [f64; 6] {
    let mut w: [f64; 6] = [0.0; 6];
    for _ in 0..epochs {
        for s in 0..16 {
            let mut score: f64 = 0.0;
            for j in 0..feats {
                score += w[j as usize] * feat(s, j, false);
            }
            let err = label(s) as f64 - score;
            for j in 0..feats {
                w[j as usize] += 0.25 * err * feat(s, j, false);
            }
        }
    }
    w
}

fn accuracy(w: &[f64; 6], feats: i64, held: bool) -> i64 {
    let (start, n): (i64, i64) = if held { (100, 8) } else { (0, 16) };
    let mut correct: i64 = 0;
    for s in start..start + n {
        if predict(w, s, feats, held) == label(s) {
            correct += 1;
        }
    }
    correct
}

fn main() {
    // Resolution-16 sampled grid over epochs in [1, 12], deduplicated —
    // the same grid the Eigenstate search enumerates.
    let mut sample_values: Vec<i64> = Vec::new();
    for i in 0..=RESOLUTION {
        let v = (1.0f64 + 11.0f64 * (i as f64) / (RESOLUTION as f64) + 0.5).floor() as i64;
        if sample_values.last() != Some(&v) {
            sample_values.push(v);
        }
    }

    let features: [(&str, i64); 3] = [("f2", 2), ("f4", 4), ("f6", 6)];
    let mut total = 0usize;
    let mut admissible = 0usize;
    // (epochs, features name, work)
    let mut best: Option<(i64, &str, i64)> = None;
    for &epochs in &sample_values {
        for &(fname, feats) in &features {
            total += 1;
            let w = train(epochs, feats);
            if accuracy(&w, feats, false) >= 16 && accuracy(&w, feats, true) >= 7 {
                admissible += 1;
                let work = epochs * 16 * feats;
                let replace = match best {
                    None => true,
                    Some((_, _, bw)) => work < bw,
                };
                if replace {
                    best = Some((epochs, fname, work));
                }
            }
        }
    }

    let (epochs, features_name, work) = best.expect("no admissible candidate");
    println!(
        "{{\"chosen\":{{\"epochs\":{},\"features\":\"{}\"}},\"work\":{},\"total\":{},\"admissible\":{}}}",
        epochs, features_name, work, total, admissible
    );
}
