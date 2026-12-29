// A finite burn schedule: a fixed number of burns, each contributing a Δv.
//
// Arrays are the first container the language has, and they exist because the
// numeric kernels this language is for are written over fixed-length vectors:
//
//   * the length is part of the type (`[real<km/s>; 5]`), so a mismatch is a
//     compile-time error rather than a loop that runs off the end;
//   * the element type is checked per element, units included — an element
//     written in `m/s` inside a `km/s` array is converted, one conversion per
//     element, not silently mixed;
//   * every read and every write is bounds-checked with the same message in
//     the interpreter and in the compiled binary.
//
// What is deliberately *not* here: printing an array, `for x in array`, and
// jagged arrays. Those are three different features with three different
// cost models; none of them is needed to write the kernels. The checker
// refuses all three and says what to do instead, which is the point — an
// agent should learn the boundary from one message, not from a wrong answer.

fn schedule_sum(dv: [real<km/s>; 5]) -> real<km/s> {
    let total: real<km/s> = 0 km/s
    let i: int = 0
    while i < 5 {
        total = total + dv[i]
        i = i + 1
    }
    return total
}

// The element write: the only way to change an array, and the reason the
// interpreter and the binary need the same bounds rule for writes.
fn shift(dv: [real<km/s>; 5], at: int, by: real<km/s>) -> [real<km/s>; 5] {
    let out: [real<km/s>; 5] = dv
    out[at] = out[at] + by
    return out
}

fn main {
    let dv: [real<km/s>; 5] = [0.62 km/s, 0.58 km/s, 0.0 km/s, 0.71 km/s, 0.44 km/s]

    // A coast burn becomes a real burn: written into the array, not into a copy
    // of it, because `dv` is the binding the write names.
    dv[2] = 0.35 km/s

    // 0.62 + 0.58 + 0.35 + 0.71 + 0.44, accumulated in that order. Summing
    // binary floats is not associative, so the printed digits are the exact
    // result of the loop both engines run — agreement, not a rounded story.
    print schedule_sum(dv)

    // Passing an array passes its elements: `shift` cannot change this `dv`.
    let shifted: [real<km/s>; 5] = shift(dv, 4, 0.06 km/s)
    print schedule_sum(shifted) // the same sum, plus 0.06 km/s
    print schedule_sum(dv)      // unchanged: an array is a value, not a reference

    // Mixed spellings inside one literal are converted to the declared unit.
    let mixed: [real<km/s>; 2] = [1 km/s, 500 m/s]
    print mixed[1]              // 0.5
}
