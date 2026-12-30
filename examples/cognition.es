// Crucible corpus workload: a linear learner (LMS gradient descent)
// searched over (epochs, features used).
//
// The task is fixed and synthetic: 16 training points and 8 held-out
// points over 6 formula-defined features. Labels are two clusters
// (even index = +1, odd = -1); the first four features carry the
// cluster offset (+-0.5 by class) over a dyadic base pattern, and
// features 4 and 5 are distractors with no offset. The held-out set
// uses a different base formula but the same cluster rule. The
// learner is least-mean-square gradient descent from a zero init:
// w += 0.25 * (y - w.x) * x per sample, samples in fixed order,
// using only the first `features` coordinates.
//
// The search asks the learning question: what is the cheapest
// training run that both fits and generalises? Two executable
// constraints, in-program: `train_fit` (training correct = 16 of 16)
// and `generalises` (held-out correct >= 7 of 8). Work counts
// multiply-adds under the declared cost model
// (`calibration: "none"`): epochs * 16 samples * features used.
//
// Measured over the 36 (epochs x features) configurations: two
// features underfit at every epoch count (train ceiling 14/16,
// held-out 7/8); four features fit perfectly from epoch 1 (held-out
// 8/8 at epoch 1, eroding to 7/8 from epoch 2 as the weights keep
// moving toward the least-squares fit); six features also fit
// perfectly from epoch 1 but never exceed 7/8 held-out and cost
// 1.5x per epoch. The winner is {"epochs":1,"features":"f4"} at
// work 64; 24 of 36 configurations are admissible at the bars above.

space learner {
    epochs: int in [1, 12]
    features: enum { f2, f4, f6 }
}

fn feats_of(features: features) -> int {
    if features == f2 {
        return 2
    }
    if features == f4 {
        return 4
    }
    return 6
}

fn feat(s: int, j: int, held: bool) -> real {
    let base: real = (((s * 7 + j * 13) % 17) - 8) / 8.0
    if held {
        base = (((s * 5 + j * 11 + 3) % 23) - 11) / 8.0
    }
    if j < 4 {
        if s % 2 == 0 {
            return base + 0.5
        }
        return base - 0.5
    }
    return base
}

fn label(s: int, held: bool) -> int {
    if s % 2 == 0 {
        return 1
    }
    return -1
}

fn predict(w: [real; 6], s: int, feats: int, held: bool) -> int {
    let score: real = 0.0
    let j: int = 0
    while j < feats {
        score = score + w[j] * feat(s, j, held)
        j = j + 1
    }
    if score < 0.0 {
        return -1
    }
    return 1
}

fn train(epochs: int, feats: int) -> [real; 6] {
    let w: [real; 6] = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    let e: int = 0
    while e < epochs {
        let s: int = 0
        while s < 16 {
            let score: real = 0.0
            let j: int = 0
            while j < feats {
                score = score + w[j] * feat(s, j, false)
                j = j + 1
            }
            let err: real = label(s, false) - score
            let j2: int = 0
            while j2 < feats {
                w[j2] = w[j2] + 0.25 * err * feat(s, j2, false)
                j2 = j2 + 1
            }
            s = s + 1
        }
        e = e + 1
    }
    return w
}

fn accuracy(w: [real; 6], feats: int, held: bool) -> int {
    let start: int = 0
    let n: int = 16
    if held {
        start = 100
        n = 8
    }
    let correct: int = 0
    let s: int = start
    while s < start + n {
        if predict(w, s, feats, held) == label(s, held) {
            correct = correct + 1
        }
        s = s + 1
    }
    return correct
}

fn work(epochs: int, features: features) -> int {
    return epochs * 16 * feats_of(features)
}

constraint train_fit {
    accuracy(train(cfg.epochs, feats_of(cfg.features)), feats_of(cfg.features), false) >= 16
}

constraint generalises {
    accuracy(train(cfg.epochs, feats_of(cfg.features)), feats_of(cfg.features), true) >= 7
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space learner
    subject to [train_fit, generalises]
    cost ops
    minimize work(cfg.epochs, cfg.features) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print accuracy(train(12, 4), 4, false)
    print accuracy(train(12, 4), 4, true)
    print accuracy(train(1, 2), 2, true)
}
