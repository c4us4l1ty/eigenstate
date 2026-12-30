// M5 structural workload 2 (ARCHITECTURE-v1 §8 I4): linear scan versus a
// hash-bucket index over one keyed table.
//
// Sixty-four keyed entries, nine queries. Realization A scans the table from
// the front for every query. Realization B builds an index — a counting sort
// of the entry indices by `key % buckets`, with prefix sums giving each bucket
// its slice of one order array — and then scans only the queried key's bucket.
//
// The two realizations do not perform the same work, and which is cheap is not
// obvious: a fine index costs more to build and more bucket slots to
// initialise, a coarse one leaves long buckets to scan. The work model charges
// exactly what the algorithm does — one unit per entry comparison inside a
// scan, per bucket slot initialised, per prefix-sum slot, per entry placed, and
// per query's bucket arithmetic — so the split point is a property of the
// data, not of a formula:
//
//     build   2·buckets + 2·64
//     lookups 9 + (average bucket scan)
//
// The minimum sits near buckets ≈ √(9·64/8) ≈ 12 — a value no author writes
// (people write 8 or 16), which is exactly what makes it worth searching for.
//
// Witness: `exact` and `complete` — every query returns the checksum and the
// found-count the linear scan returns. Both are checked for all nine queries,
// against the reference realization, not against a recorded constant. The
// structural gate (`src/structural.mjs`) recomputes both realizations
// independently, and breaks the index's key arithmetic to prove the witness
// discriminates: with the lookup stride disagreeing with the build stride, no
// indexed realization may be admitted.
//
// The cost model is declared uncalibrated (`calibration: "none"`): counted
// work, no wall-time claim.

cost ops {
    unit: "index_operations"
    calibration: "none"
}

space indexing {
    buckets: enum { b8, b12, b16, b24, b32, b48, b64 }
}

fn bucket_count(b: buckets) -> int {
    if b == b8 {
        return 8
    }
    if b == b12 {
        return 12
    }
    if b == b16 {
        return 16
    }
    if b == b24 {
        return 24
    }
    if b == b32 {
        return 32
    }
    if b == b48 {
        return 48
    }
    return 64
}

fn entries() -> int {
    return 64
}

fn queries() -> int {
    return 64
}

// The table: keys are a permutation of 0..63 (37 is invertible mod 64), so
// every query is present and the scan's early exit is a real one.
fn key(i: int) -> int {
    return (i * 37) % 64
}

fn value(i: int) -> int {
    return (i * 11) % 64
}

fn query(k: int) -> int {
    return (k * 29) % 64
}

fn zero_64() -> [int; 64] {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
}

fn zero_65() -> [int; 65] {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0]
}

record Lookup {
    work: int,
    found: int,
    checksum: int
}

// Realization A: scan the table from the front, stop at the first match.
@derive Memo
fn scan_lookup() -> Lookup {
    let work: int = 0
    let found: int = 0
    let checksum: int = 0
    let k: int = 0
    while k < queries() {
        let q: int = query(k)
        let i: int = 0
        let done: bool = false
        while i < entries() {
            if done == false {
                work = work + 1
                if key(i) == q {
                    checksum = checksum + value(i)
                    found = found + 1
                    done = true
                }
            }
            i = i + 1
        }
        k = k + 1
    }
    return Lookup { work: work, found: found, checksum: checksum }
}

// Realization B: index first (counting sort by key % buckets), then scan only
// the queried key's bucket. Same answers, different traversal.
@derive Memo
fn indexed_lookup(b: buckets) -> Lookup {
    let nb: int = bucket_count(b)
    let buckets: int = nb
    let work: int = 0
    let count: [int; 64] = zero_64()
    let start: [int; 65] = zero_65()
    let cursor: [int; 64] = zero_64()
    let order: [int; 64] = zero_64()

    let b: int = 0
    while b < buckets {
        count[b] = 0
        work = work + 1
        b = b + 1
    }
    let i: int = 0
    while i < entries() {
        count[key(i) % buckets] = count[key(i) % buckets] + 1
        work = work + 1
        i = i + 1
    }
    let acc: int = 0
    b = 0
    while b < buckets {
        start[b] = acc
        cursor[b] = acc
        acc = acc + count[b]
        work = work + 1
        b = b + 1
    }
    start[buckets] = acc
    i = 0
    while i < entries() {
        order[cursor[key(i) % buckets]] = i
        cursor[key(i) % buckets] = cursor[key(i) % buckets] + 1
        work = work + 1
        i = i + 1
    }

    let found: int = 0
    let checksum: int = 0
    let k: int = 0
    while k < queries() {
        let q: int = query(k)
        let bq: int = q % buckets
        work = work + 1
        let j: int = start[bq]
        let done: bool = false
        while j < start[bq + 1] {
            if done == false {
                work = work + 1
                if key(order[j]) == q {
                    checksum = checksum + value(order[j])
                    found = found + 1
                    done = true
                }
            }
            j = j + 1
        }
        k = k + 1
    }
    return Lookup { work: work, found: found, checksum: checksum }
}

constraint exact {
    indexed_lookup(cfg.buckets).checksum == scan_lookup().checksum
}

constraint complete {
    indexed_lookup(cfg.buckets).found == scan_lookup().found
}

eigenstate {
    space indexing
    subject to [exact, complete]
    cost ops
    minimize indexed_lookup(cfg.buckets).work as work
    strategy grid
    mode one
    limit 1
    evidence full
}

// The prints the structural gate reads back (`src/structural.mjs`): the
// reference scan's work, then the index's work at the bucket counts an author
// would write by hand (8, 16 and 64), then the scan's answers.
fn main {
    print scan_lookup().work
    print indexed_lookup(b8).work
    print indexed_lookup(b12).work
    print indexed_lookup(b16).work
    print indexed_lookup(b24).work
    print indexed_lookup(b32).work
    print indexed_lookup(b48).work
    print indexed_lookup(b64).work
    print scan_lookup().checksum
    print scan_lookup().found
}
