// An array of records — the element type that used to be refused — and the
// value semantics that make it useful.
//
// `[Sample; 4]` is the table a calibration pass reads: a temperature and the
// drift measured there. `rescaled` takes the table *by value*, rewrites one row
// and returns it, so the caller's table still holds the measured numbers. Two
// candidates can then be compared from one input without a defensive copy in
// the source — the copy is the language's, not the author's.

record Sample { t: real, v: real }

fn mean(samples: [Sample; 4]) -> real {
    let s: real = 0.0
    let i: int = 0
    while i < 4 {
        s = s + samples[i].v
        i = i + 1
    }
    return s / 4.0
}

fn first_above(samples: [Sample; 4], bound: real) -> real {
    let i: int = 0
    while i < 4 {
        if samples[i].v > bound {
            return samples[i].t
        }
        i = i + 1
    }
    return -1.0
}

fn rescaled(samples: [Sample; 4], factor: real) -> [Sample; 4] {
    let out: [Sample; 4] = samples
    out[2] = Sample { t: samples[2].t, v: samples[2].v * factor }
    return out
}

fn main {
    let measured: [Sample; 4] = [
        Sample { t: 20.0, v: 0.125 },
        Sample { t: 40.0, v: 0.410 },
        Sample { t: 60.0, v: 0.880 },
        Sample { t: 80.0, v: 1.650 },
    ]
    print mean(measured)
    print mean(rescaled(measured, 2.0))
    print measured[2].v
    print rescaled(measured, 2.0)[2].v
    print first_above(measured, 1.0)
}
