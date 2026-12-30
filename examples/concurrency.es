// Crucible corpus workload: two workers' read-modify-write streams
// interleaved under a micro-op quantum, searched over (quantum,
// first worker).
//
// Eigenstate programs are sequential; concurrency here is an
// executable *model*, in the same spirit as the simulated cache in
// memory.es: two workers A and B each apply 8 updates to a shared
// [int; 16] array, every update decomposed into three micro-ops
// (read cell into a register, add the delta, write back). A
// round-robin scheduler runs up to `chunk` micro-ops from one
// worker, then switches. When a quantum boundary falls inside a
// read-modify-write on a shared cell, the other worker's update
// lands in between and one delta is lost. No claim is made about
// real threads or OS scheduling — the interleaving is deterministic
// and stated.
//
// The search asks the partitioning question: what is the coarsest
// quantum (fewest context switches) that never loses an update,
// under the runtime's quantum cap of 4 micro-ops? The executable
// constraint `serialisable` requires the interleaved final state to
// reproduce the serial reference (A's updates then B's, atomically)
// exactly — weighted checksum, in-program. Work counts micro-ops
// plus a declared context-switch charge under the abstract cost
// model (`calibration: "none"`): 48 + 4 * floor(48 / chunk).
//
// Measured over the 12 (chunk x order) configurations (serial
// checksum -21): correctness is schedule-phase luck, not monotone
// in the quantum. ba is serialisable at every quantum 1..6; ab
// loses an update at quantum 4 (checksum -11) and 5 (-36) — the
// opening turns phase-align so a shared-cell read-modify-write
// straddles the quantum boundary — while the finest quanta (1, 2)
// phase-align every shared RMW in both orders. Under the cap of 4
// the admissible set is chunks {1,2,3} x ab plus {1,2,3,4} x ba
// (7 of 12), and the cheapest admissible schedule is
// {"chunk":4,"order":"ba"} at work 96.

space schedule {
    chunk: int in [1, 6]
    order: enum { ab, ba }
}

fn a_cell(k: int) -> int {
    return (k * 2) % 16
}

fn a_delta(k: int) -> int {
    return (k % 3) + 1
}

fn b_cell(k: int) -> int {
    return (k * 3 + 1) % 16
}

fn b_delta(k: int) -> int {
    return -((k % 4) + 1)
}

fn weighted_sum(cells: [int; 16]) -> int {
    let total: int = 0
    let k: int = 0
    while k < 16 {
        total = total + (k + 1) * cells[k]
        k = k + 1
    }
    return total
}

fn serial() -> [int; 16] {
    let cells: [int; 16] = [-4, 1, -3, 2, -2, 3, -1, 4, 0, -4, 1, -3, 2, -2, 3, -1]
    let k: int = 0
    while k < 8 {
        cells[a_cell(k)] = cells[a_cell(k)] + a_delta(k)
        k = k + 1
    }
    let m: int = 0
    while m < 8 {
        cells[b_cell(m)] = cells[b_cell(m)] + b_delta(m)
        m = m + 1
    }
    return cells
}

fn simulate(chunk: int, order: order) -> [int; 16] {
    let cells: [int; 16] = [-4, 1, -3, 2, -2, 3, -1, 4, 0, -4, 1, -3, 2, -2, 3, -1]
    let apos: int = 0
    let bpos: int = 0
    let areg: int = 0
    let breg: int = 0
    let turn_a: int = 1
    if order == ba {
        turn_a = 0
    }
    while apos < 24 || bpos < 24 {
        if turn_a == 1 {
            if apos < 24 {
                let n: int = 0
                while n < chunk && apos < 24 {
                    let item: int = floor(apos / 3)
                    let phase: int = apos % 3
                    if phase == 0 {
                        areg = cells[a_cell(item)]
                    }
                    if phase == 1 {
                        areg = areg + a_delta(item)
                    }
                    if phase == 2 {
                        cells[a_cell(item)] = areg
                    }
                    apos = apos + 1
                    n = n + 1
                }
            }
        } else {
            if bpos < 24 {
                let n: int = 0
                while n < chunk && bpos < 24 {
                    let item: int = floor(bpos / 3)
                    let phase: int = bpos % 3
                    if phase == 0 {
                        breg = cells[b_cell(item)]
                    }
                    if phase == 1 {
                        breg = breg + b_delta(item)
                    }
                    if phase == 2 {
                        cells[b_cell(item)] = breg
                    }
                    bpos = bpos + 1
                    n = n + 1
                }
            }
        }
        turn_a = 1 - turn_a
    }
    return cells
}

fn work(chunk: int) -> int {
    return 48 + 4 * floor(48 / chunk)
}

constraint serialisable {
    weighted_sum(simulate(cfg.chunk, cfg.order)) == weighted_sum(serial())
}

constraint bounded_quantum {
    cfg.chunk <= 4
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space schedule
    subject to [serialisable, bounded_quantum]
    cost ops
    minimize work(cfg.chunk) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print weighted_sum(serial())
    print weighted_sum(simulate(3, ab))
    print weighted_sum(simulate(1, ab))
}
