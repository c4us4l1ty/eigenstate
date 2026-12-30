// Crucible corpus workload: a tiny LZ-style codec over a fixed 256-symbol
// message, searched over (window size, minimum match length).
//
// The message is defined by a formula, `symbol_at`: a period-32 pattern
// (a 4-symbol motif, quarter offset, block parity) whose second half
// repeats the first half at distance 128 with a sparse mutation every
// 17th symbol. The greedy tokenizer scans candidate offsets 1..window
// at each position, takes the longest match (smallest offset wins
// ties), and emits a match token when it reaches `min_match`, else a
// literal. The bit accounting is declared, not measured: a literal
// costs 9 bits (flag + byte); a match costs 1 + offset_bits + 5 bits
// (flag, offset field sized to the window, length field up to the
// 18-symbol match cap).
//
// The search asks the codec question every compressor asks: what is
// the smallest encoding that still round-trips losslessly within the
// encoder work budget? The `lossless` constraint is an executable
// check — decode(encode(message)) must reproduce the reference
// checksum exactly, in-program — and `work_cap` bounds the declared
// work model (256 * window candidate-offset visits, calibration
// "none"), which prices the widest window out of the admissible set.
//
// Measured over the 15 (window x min_match) configurations: decoding
// is lossless at every point (the decoded checksum equals the
// reference 249292 throughout), and the encoding shrinks
// monotonically in window — narrow (8) bottoms out at 1917 bits,
// standard (32) at 529, wide (128) at 470 — but wide's declared work
// (256 * 128 = 32768) breaches the 16384 work cap, so the admissible
// winner is {"window":"standard","min_match":2} at 529 bits. 10 of 15
// configurations are admissible.

space codec {
    window: enum { narrow, standard, wide }
    min_match: int in [2, 6]
}

fn window_of(window: window) -> int {
    if window == narrow {
        return 8
    }
    if window == standard {
        return 32
    }
    return 128
}

fn offset_bits_of(window: window) -> int {
    if window == narrow {
        return 3
    }
    if window == standard {
        return 5
    }
    return 7
}

fn base_symbol(j: int) -> int {
    let motif: [int; 4] = [1, 4, 9, 6]
    let grp: int = floor((j % 16) / 4)
    let blk: int = floor(j / 16) % 2
    return (motif[j % 4] + grp * 5 + blk * 6) % 16
}

fn symbol_at(i: int) -> int {
    if i < 128 {
        return base_symbol(i)
    }
    let shifted: int = base_symbol(i - 128)
    if i % 17 == 0 {
        return (shifted + 7) % 16
    }
    return shifted
}

fn reference_checksum() -> int {
    let total: int = 0
    let i: int = 0
    while i < 256 {
        total = total + (i + 1) * symbol_at(i)
        i = i + 1
    }
    return total
}

fn encoded_bits(window: int, offset_bits: int, min_match: int) -> int {
    let bits: int = 0
    let i: int = 0
    while i < 256 {
        let best_len: int = 0
        let off: int = 1
        while off <= window && off <= i {
            let len: int = 0
            while i + len < 256 && len < 18 && symbol_at(i + len) == symbol_at(i + len - off) {
                len = len + 1
            }
            if len > best_len {
                best_len = len
            }
            off = off + 1
        }
        if best_len >= min_match {
            bits = bits + 1 + offset_bits + 5
            i = i + best_len
        } else {
            bits = bits + 9
            i = i + 1
        }
    }
    return bits
}

fn decoded_checksum(window: int, offset_bits: int, min_match: int) -> int {
    let out: [int; 256] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    ]
    let i: int = 0
    while i < 256 {
        let best_len: int = 0
        let best_off: int = 0
        let off: int = 1
        while off <= window && off <= i {
            let len: int = 0
            while i + len < 256 && len < 18 && symbol_at(i + len) == symbol_at(i + len - off) {
                len = len + 1
            }
            if len > best_len {
                best_len = len
                best_off = off
            }
            off = off + 1
        }
        if best_len >= min_match {
            let j: int = 0
            while j < best_len {
                out[i + j] = out[i + j - best_off]
                j = j + 1
            }
            i = i + best_len
        } else {
            out[i] = symbol_at(i)
            i = i + 1
        }
    }
    let total: int = 0
    let k: int = 0
    while k < 256 {
        total = total + (k + 1) * out[k]
        k = k + 1
    }
    return total
}

fn work(window: window) -> int {
    return 256 * window_of(window)
}

constraint lossless {
    decoded_checksum(window_of(cfg.window), offset_bits_of(cfg.window), cfg.min_match) == reference_checksum()
}

constraint work_cap {
    work(cfg.window) <= 16384
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space codec
    subject to [lossless, work_cap]
    cost ops
    minimize encoded_bits(window_of(cfg.window), offset_bits_of(cfg.window), cfg.min_match) as bits
    mode one
    limit 1
    evidence full
}

fn main {
    print reference_checksum()
    print encoded_bits(32, 5, 2)
    print decoded_checksum(32, 5, 2)
}
