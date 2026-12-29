// A declared budget: how many configurations this program may evaluate.
//
//   budget work = 64
//
// The bound is on *configurations evaluated*, counted across every search in
// the program, and it is enforced by both engines with the same sentence when
// it is crossed:
//
//   budget 'work': configuration limit 64 reached
//   (the program would evaluate configuration 65)
//
// Two things this is, and one thing it is not:
//
//   * it is a resource bound the author states and the engines count — not a
//     timeout, not a memory limit, and not a heuristic that silently returns
//     partial results;
//   * it is program-wide, because two searches drawing on the same machine are
//     spending the same budget;
//   * it is NOT a bound on boxes: a `certify` search proves things over boxes
//     of the space rather than sampling configurations, so the checker refuses
//     a budget beside `certify` instead of letting the count mean two things.
//
// Here the search samples 48 of the 1764 points in the space, so a budget of
// 64 leaves room to finish. Raise the sample above the budget and the run stops
// with the error above — in the interpreter and in the compiled binary alike.

budget work = 64

space sweep {
    gain: real in [0.5, 1.5]
    damping: real in [0.05, 0.5]
}

constraint stable {
    cfg.damping >= 0.1
}

eigenstate {
    space sweep
    subject to [stable]
    minimize cfg.damping * cfg.damping + (1.0 - cfg.gain) * (1.0 - cfg.gain)
    mode one
    strategy subsample 48
}

fn main {
    print "budgeted sweep"
}
