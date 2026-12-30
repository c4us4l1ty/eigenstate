// Crucible corpus workload: a 16-bit-half Feistel cipher searched
// over (rounds, round-function strength).
//
// The block is a fixed 32-bit plaintext (the first four bytes of
// "EIGENSTATE" packed into two 16-bit halves). Each round swaps the
// halves and xors the left half with F(right half, round key); round
// keys derive from the fixed key 48879. The `light` F is a single
// multiply-add mod 2^16; the `heavy` F adds two xorshift folds and a
// second multiply. Eigenstate has no bitwise operators, so xor is
// spelled out as an exact bit loop (`xor32`, values stay below 2^32)
// and shifts as floor-division by powers of two; every intermediate
// is a small exact integer in both engines, and the Rust
// counterpart's native ops agree bit-for-bit.
//
// The search asks the cipher-design question: what is the cheapest
// configuration that is both invertible and actually diffusing? Two
// executable constraints, in-program: `lossless` — decrypt(encrypt(P))
// reproduces P exactly — and `diffusion_bound` — flipping each of
// the 32 plaintext bits in turn changes at least 320 of the
// 1024 resulting ciphertext bit positions (ideal: 512). Work counts
// round-function units under the declared cost model
// (`calibration: "none"`): light rounds price 2, heavy rounds 5.
//
// Measured over the 16 (rounds x fmode) configurations: the cipher is
// lossless everywhere (decrypt(encrypt(P)) == P throughout), and
// diffusion (of 1024 flip positions; ideal 512) climbs then plateaus
// per round function — light: 101, 206, 245, 273, 272, 272, 304, 274
// for rounds 1..8 (its weak F saturates below ~305 at any round
// count); heavy: 174, 432, 537, 509, 481, 495, 523, 506. The 320 bar
// sits in the gap between the light plateau and heavy-from-2-rounds,
// so no light configuration is admissible at any round count, and
// the cheapest sufficient design is {"rounds":2,"fmode":"heavy"} at
// work 10 (diffusion 432). 7 of 16 configurations are admissible.

space cipher {
    rounds: int in [1, 8]
    fmode: enum { light, heavy }
}

fn xor32(a: int, b: int) -> int {
    let x: int = a
    let y: int = b
    let out: int = 0
    let place: int = 1
    let i: int = 0
    while i < 32 {
        let bit: int = (x % 2 + y % 2) % 2
        out = out + bit * place
        x = floor(x / 2)
        y = floor(y / 2)
        place = place * 2
        i = i + 1
    }
    return out
}

fn popcount32(v0: int) -> int {
    let v: int = v0
    let count: int = 0
    let i: int = 0
    while i < 32 {
        count = count + v % 2
        v = floor(v / 2)
        i = i + 1
    }
    return count
}

fn pow2(k: int) -> int {
    let out: int = 1
    let i: int = 0
    while i < k {
        out = out * 2
        i = i + 1
    }
    return out
}

fn round_key(i: int) -> int {
    return (48879 + i * 40503) % 65536
}

fn fval(r16: int, kr: int, fmode: fmode) -> int {
    let x: int = (r16 * 251 + kr) % 65536
    if fmode == heavy {
        x = xor32(x, floor(x / 256))
        x = (x * 40503) % 65536
        x = xor32(x, floor(x / 256))
    }
    return x
}

fn encrypt(packed: int, rounds: int, fmode: fmode) -> int {
    let l: int = floor(packed / 65536)
    let r: int = packed % 65536
    let i: int = 0
    while i < rounds {
        let t: int = xor32(l, fval(r, round_key(i), fmode))
        l = r
        r = t
        i = i + 1
    }
    return l * 65536 + r
}

fn decrypt(packed: int, rounds: int, fmode: fmode) -> int {
    let l: int = floor(packed / 65536)
    let r: int = packed % 65536
    let i: int = rounds - 1
    while i >= 0 {
        let prev_r: int = l
        let prev_l: int = xor32(r, fval(prev_r, round_key(i), fmode))
        l = prev_l
        r = prev_r
        i = i - 1
    }
    return l * 65536 + r
}

fn plaintext() -> int {
    return 17737 * 65536 + 18245
}

fn flip_bit(packed: int, b: int) -> int {
    let d: int = pow2(b)
    if floor(packed / d) % 2 == 1 {
        return packed - d
    }
    return packed + d
}

fn diffusion(rounds: int, fmode: fmode) -> int {
    let p: int = plaintext()
    let base: int = encrypt(p, rounds, fmode)
    let total: int = 0
    let b: int = 0
    while b < 32 {
        total = total + popcount32(xor32(base, encrypt(flip_bit(p, b), rounds, fmode)))
        b = b + 1
    }
    return total
}

fn work(rounds: int, fmode: fmode) -> int {
    if fmode == light {
        return 2 * rounds
    }
    return 5 * rounds
}

constraint lossless {
    decrypt(encrypt(plaintext(), cfg.rounds, cfg.fmode), cfg.rounds, cfg.fmode) == plaintext()
}

constraint diffusion_bound {
    diffusion(cfg.rounds, cfg.fmode) >= 320
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space cipher
    subject to [lossless, diffusion_bound]
    cost ops
    minimize work(cfg.rounds, cfg.fmode) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print encrypt(plaintext(), 8, heavy)
    print decrypt(encrypt(plaintext(), 8, heavy), 8, heavy)
    print diffusion(8, heavy)
}
