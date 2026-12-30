// M5 structural workload 3 (ARCHITECTURE-v1 §8 I4): how much of a series must
// a realization sum?
//
// One decaying series (64 terms, t(i) = 2^-i) and one declared fidelity
// tolerance. Realization A sums every term. Realization B sums the first
// `depth` terms and stops — a *structural* truncation: it performs fewer
// operations, on a prefix of the domain, and the question is where stopping
// stops being sound.
//
// Two things are checked, and they are different kinds of evidence:
//
//   * `bounded` — an analytic bound on the discarded tail. For a geometric
//     series the tail after k terms is at most 2·t(k) = 2^(1-k); the
//     constraint requires that bound to sit within the tolerance, so the
//     truncation is justified by an argument, not by the sample that happened
//     to be summed.
//   * `exact` — the differential: the truncated sum agrees with the full sum
//     within the same tolerance. The bound says it must; the difference says
//     it does.
//
// The objective is counted work — one unit per term summed, plus one for
// evaluating the tail bound. Nothing about the answer is written down: the
// search over `depth` must find the *first* depth that the tolerance permits.
// The round numbers an author writes (16 — one term short of the bound; 64 —
// everything) are both beaten: 16 is refused by the constraint, 64 is wasteful,
// and the search returns 18.
//
// Structural gate (`src/structural.mjs`) recomputes the series, both
// realizations and the analytic bound in JavaScript, and proves the witness
// responds to the tolerance: tightening the declared tolerance moves the winner
// to the next depth up and shrinks the admissible set.
//
// The cost model is declared uncalibrated (`calibration: "none"`): counted
// work, no wall-time claim.

cost ops {
    unit: "series_terms"
    calibration: "none"
}

space truncation {
    depth: enum { d4, d8, d12, d16, d18, d20, d24, d32, d64 }
}

fn terms_of(d: depth) -> int {
    if d == d4 {
        return 4
    }
    if d == d8 {
        return 8
    }
    if d == d12 {
        return 12
    }
    if d == d16 {
        return 16
    }
    if d == d18 {
        return 18
    }
    if d == d20 {
        return 20
    }
    if d == d24 {
        return 24
    }
    if d == d32 {
        return 32
    }
    return 64
}

fn total_terms() -> int {
    return 64
}

fn fidelity_tolerance() -> real {
    return 0.00001
}

record Partial {
    work: int,
    sum: real,
    tail_bound: real
}

// t(i) = 2^-i, built by repeated halving (no `pow` with a variable exponent).
fn term(i: int) -> real {
    let t: real = 1.0
    let j: int = 0
    while j < i {
        t = t * 0.5
        j = j + 1
    }
    return t
}

// Realization A: sum every term.
@derive Memo
fn full_sum() -> Partial {
    let sum: real = 0.0
    let work: int = 0
    let i: int = 0
    while i < total_terms() {
        sum = sum + term(i)
        work = work + 1
        i = i + 1
    }
    return Partial { work: work, sum: sum, tail_bound: 0.0 }
}

// Realization B: sum a prefix and carry an analytic bound on what was dropped.
@derive Memo
fn prefix_sum(d: depth) -> Partial {
    let k: int = terms_of(d)
    let sum: real = 0.0
    let work: int = 0
    let i: int = 0
    while i < k {
        sum = sum + term(i)
        work = work + 1
        i = i + 1
    }
    // tail = sum_{i>=k} 2^-i = 2^(1-k) = 2 * t(k)
    let tail: real = 2.0 * term(k)
    work = work + 1
    return Partial { work: work, sum: sum, tail_bound: tail }
}

constraint bounded {
    prefix_sum(cfg.depth).tail_bound <= fidelity_tolerance()
}

constraint exact {
    abs(prefix_sum(cfg.depth).sum - full_sum().sum) <= fidelity_tolerance()
}

eigenstate {
    space truncation
    subject to [bounded, exact]
    cost ops
    minimize prefix_sum(cfg.depth).work as work
    strategy grid
    mode one
    limit 1
    evidence full
}

// The prints the structural gate reads back (`src/structural.mjs`): the full
// sum's work, the prefix's work and analytic bound at the two depths an author
// writes by hand (16 and 64), and the two sums the differential compares.
fn main {
    print full_sum().work
    print prefix_sum(d16).work
    print prefix_sum(d16).tail_bound
    print prefix_sum(d64).work
    print prefix_sum(d64).tail_bound
    print full_sum().sum
    print prefix_sum(d16).sum
    print fidelity_tolerance()
}
