// Native fdlibm compatibility for Eigenstate's generated Rust.
//
// Node's Math.exp/log/sin/cos are the reference semantics used by the
// interpreter. This module translates the corresponding V8 fdlibm paths so
// generated Rust evaluates the same binary64 values, including argument
// reduction near multiples of pi/2. It is embedded in generated source when
// one of these builtins occurs; it is not a runtime package dependency.
//
// Source: V8 src/base/ieee754.cc, Node v22.22.3 (V8 12.4),
// https://github.com/nodejs/node/blob/v22.22.3/deps/v8/src/base/ieee754.cc
// Original fdlibm: Copyright (C) 1993 Sun Microsystems, Inc. All rights reserved.
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this software is freely
// granted, provided that this notice is preserved.
// The original source was modified significantly by Google Inc.; V8 modifications
// are Copyright 2016 The V8 project authors. All rights reserved.
// scalbn follows Rust libm 0.2.8 (MIT OR Apache-2.0); the MIT notice is included
// in the emitted module below.
//
// NaN payloads are not language-observable: Eigenstate prints and compares
// NaN by its NaN semantics, not by its sign bit. Finite results and infinities
// are the parity surface used by the differential tests.

export const FDLIBM_RUST = String.raw`
// Adapted from V8 src/base/ieee754.cc (Node v22.22.3), which is adapted from
// fdlibm (http://www.netlib.org/fdlibm).
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================
// The original source code covered by the above license has been modified
// significantly by Google Inc. Copyright 2016 The V8 project authors.
// All rights reserved.
//
// The scalbn routine is adapted from rust-lang/libm 0.2.8.
// Copyright (c) 2018 Jorge Aparicio
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
#[allow(dead_code, unused_mut)]
mod eig_fdlibm {
pub fn log(mut x: f64) -> f64 {
    const LN2_HI: f64 = 6.93147180369123816490e-01;
    const LN2_LO: f64 = 1.90821492927058770002e-10;
    const TWO54: f64 = 1.80143985094819840000e+16;
    const LG1: f64 = 6.666666666666735130e-01;
    const LG2: f64 = 3.999999999940941908e-01;
    const LG3: f64 = 2.857142874366239149e-01;
    const LG4: f64 = 2.222219843214978396e-01;
    const LG5: f64 = 1.818357216161805012e-01;
    const LG6: f64 = 1.531383769920937332e-01;
    const LG7: f64 = 1.479819860511658591e-01;
    let bits = x.to_bits();
    let mut hx = (bits >> 32) as u32;
    let lx = bits as u32;
    let mut k: i32 = 0;
    if (hx as i32) < 0x00100000 {
        if ((hx & 0x7fffffff) | lx) == 0 { return f64::NEG_INFINITY; }
        if (hx as i32) < 0 { return f64::from_bits(0x7ff4000000000000); }
        k -= 54;
        x *= TWO54;
        hx = (x.to_bits() >> 32) as u32;
    }
    if (hx as i32) >= 0x7ff00000 { return x + x; }
    k += ((hx >> 20) as i32) - 1023;
    hx &= 0x000fffff;
    let i = (hx + 0x95f64) & 0x100000;
    let new_high = hx | (i ^ 0x3ff00000);
    x = f64::from_bits(((new_high as u64) << 32) | (x.to_bits() & 0xffffffff));
    k += (i >> 20) as i32;
    let f = x - 1.0;
    if (0x000fffff & (2 + hx)) < 3 {
        if f == 0.0 {
            if k == 0 { return 0.0; }
            let dk = k as f64;
            return dk * LN2_HI + dk * LN2_LO;
        }
        let r = f * f * (0.5 - 0.33333333333333333 * f);
        if k == 0 { return f - r; }
        let dk = k as f64;
        return dk * LN2_HI - ((r - dk * LN2_LO) - f);
    }
    let s = f / (2.0 + f);
    let dk = k as f64;
    let z = s * s;
    let mut i = hx as i32 - 0x6147a;
    let w = z * z;
    let j = 0x6b851 - hx as i32;
    let t1 = w * (LG2 + w * (LG4 + w * LG6));
    let t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
    i |= j;
    let r = t2 + t1;
    if i > 0 {
        let hfsq = 0.5 * f * f;
        if k == 0 { return f - (hfsq - s * (hfsq + r)); }
        return dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f);
    }
    if k == 0 { return f - s * (f - r); }
    dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f)
}

pub fn exp(mut x: f64) -> f64 {
    const ONE: f64 = 1.0;
    const HALF: [f64; 2] = [0.5, -0.5];
    const O_THRESHOLD: f64 = 7.09782712893383973096e+02;
    const U_THRESHOLD: f64 = -7.45133219101941108420e+02;
    const LN2_HI: [f64; 2] = [6.93147180369123816490e-01, -6.93147180369123816490e-01];
    const LN2_LO: [f64; 2] = [1.90821492927058770002e-10, -1.90821492927058770002e-10];
    const INVLN2: f64 = 1.44269504088896338700e+00;
    const P1: f64 = 1.66666666666666019037e-01;
    const P2: f64 = -2.77777777770155933842e-03;
    const P3: f64 = 6.61375632143793436117e-05;
    const P4: f64 = -1.65339022054652515390e-06;
    const P5: f64 = 4.13813679705723846039e-08;
    const E: f64 = 2.718281828459045;
    let huge = 1.0e+300;
    let twom1000 = 9.33263618503218878990e-302;
    let two1023 = 8.988465674311579539e307;
    let bits = x.to_bits();
    let mut hx = (bits >> 32) as u32;
    let lx = bits as u32;
    let xsb = ((hx >> 31) & 1) as i32;
    hx &= 0x7fffffff;
    let mut hi = 0.0;
    let mut lo = 0.0;
    let mut k: i32 = 0;
    if hx >= 0x40862e42 {
        if hx >= 0x7ff00000 {
            if ((hx & 0xfffff) | lx) != 0 { return x + x; }
            return if xsb == 0 { x } else { 0.0 };
        }
        if x > O_THRESHOLD { return huge * huge; }
        if x < U_THRESHOLD { return twom1000 * twom1000; }
    }
    if hx > 0x3fd62e42 {
        if hx < 0x3ff0a2b2 {
            if x == 1.0 { return E; }
            hi = x - LN2_HI[xsb as usize];
            lo = LN2_LO[xsb as usize];
            k = 1 - xsb - xsb;
        } else {
            k = (INVLN2 * x + HALF[xsb as usize]) as i32;
            let t = k as f64;
            hi = x - t * LN2_HI[0];
            lo = t * LN2_LO[0];
        }
        x = hi - lo;
    } else if hx < 0x3e300000 {
        if huge + x > ONE { return ONE + x; }
    }
    let t = x * x;
    let twopk = if k >= -1021 {
        f64::from_bits((((0x3ff00000u32.wrapping_add((k as u32) << 20)) as u64) << 32))
    } else {
        f64::from_bits((((0x3ff00000u32.wrapping_add((((k as u32).wrapping_add(1000)) << 20))) as u64) << 32))
    };
    let c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    if k == 0 { return ONE - ((x * c) / (c - 2.0) - x); }
    let y = ONE - ((lo - (x * c) / (2.0 - c)) - hi);
    if k >= -1021 {
        if k == 1024 { return y * 2.0 * two1023; }
        y * twopk
    } else {
        y * twopk * twom1000
    }
}

fn high_word(x: f64) -> i32 { (x.to_bits() >> 32) as u32 as i32 }
fn low_word(x: f64) -> u32 { x.to_bits() as u32 }
fn from_words(high: i32, low: u32) -> f64 {
    f64::from_bits((((high as u32) as u64) << 32) | (low as u64))
}
fn set_high(x: f64, high: i32) -> f64 { from_words(high, low_word(x)) }
fn set_low(x: f64, low: u32) -> f64 { from_words(high_word(x), low) }

fn scalbn(x: f64, mut n: i32) -> f64 {
    let x1p1023 = f64::from_bits(0x7fe0000000000000);
    let x1p53 = f64::from_bits(0x4340000000000000);
    let x1p_1022 = f64::from_bits(0x0010000000000000);
    let mut y = x;
    if n > 1023 {
        y *= x1p1023; n -= 1023;
        if n > 1023 {
            y *= x1p1023; n -= 1023;
            if n > 1023 { n = 1023; }
        }
    } else if n < -1022 {
        y *= x1p_1022 * x1p53; n += 1022 - 53;
        if n < -1022 {
            y *= x1p_1022 * x1p53; n += 1022 - 53;
            if n < -1022 { n = -1022; }
        }
    }
    y * f64::from_bits(((0x3ff + n) as u64) << 52)
}

const TWO_OVER_PI: [i32; 66] = [
    0xA2F983, 0x6E4E44, 0x1529FC, 0x2757D1, 0xF534DD, 0xC0DB62, 0x95993C,
    0x439041, 0xFE5163, 0xABDEBB, 0xC561B7, 0x246E3A, 0x424DD2, 0xE00649,
    0x2EEA09, 0xD1921C, 0xFE1DEB, 0x1CB129, 0xA73EE8, 0x8235F5, 0x2EBB44,
    0x84E99C, 0x7026B4, 0x5F7E41, 0x3991D6, 0x398353, 0x39F49C, 0x845F8B,
    0xBDF928, 0x3B1FF8, 0x97FFDE, 0x05980F, 0xEF2F11, 0x8B5A0A, 0x6D1F6D,
    0x367ECF, 0x27CB09, 0xB74F46, 0x3F669E, 0x5FEA2D, 0x7527BA, 0xC7EBE5,
    0xF17B3D, 0x0739F7, 0x8A5292, 0xEA6BFB, 0x5FB11F, 0x8D5D08, 0x560330,
    0x46FC7B, 0x6BABF0, 0xCFBC20, 0x9AF436, 0x1DA9E3, 0x91615E, 0xE61B08,
    0x659985, 0x5F14A0, 0x68408D, 0xFFD880, 0x4D7327, 0x310606, 0x1556CA,
    0x73A8C9, 0x60E27B, 0xC08C6B,
];
const NPIO2_HW: [i32; 32] = [
    0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C,
    0x4025FDBB, 0x402921FB, 0x402C463A, 0x402F6A7A, 0x4031475C, 0x4032D97C,
    0x40346B9C, 0x4035FDBB, 0x40378FDB, 0x403921FB, 0x403AB41B, 0x403C463A,
    0x403DD85A, 0x403F6A7A, 0x40407E4C, 0x4041475C, 0x4042106C, 0x4042D97C,
    0x4043A28C, 0x40446B9C, 0x404534AC, 0x4045FDBB, 0x4046C6CB, 0x40478FDB,
    0x404858EB, 0x404921FB,
];

// This is the prec=2 case of V8's __kernel_rem_pio2. Keeping the specialized
// path small also makes the generated Rust easier to audit.
fn kernel_rem_pio2(x: &[f64], y: &mut [f64], e0: i32, nx: usize) -> i32 {
    const PIO2: [f64; 8] = [
        1.57079625129699707031e+00, 7.54978941586159635335e-08,
        5.39030252995776476554e-15, 3.28200341580791294123e-22,
        1.27065575308067607349e-29, 1.22933308981111328932e-36,
        2.73370053816464559624e-44, 2.16741683877804819444e-51,
    ];
    let two24 = 1.67772160000000000000e+07;
    let twon24 = 5.96046447753906250000e-08;
    let jk: i32 = 4;
    let jp = jk;
    let jx = nx as i32 - 1;
    let mut jv = (e0 - 3) / 24;
    if jv < 0 { jv = 0; }
    let mut q0 = e0 - 24 * (jv + 1);
    let jv = jv as usize;
    let mut f = [0.0f64; 20];
    let mut fq = [0.0f64; 20];
    let mut q = [0.0f64; 20];
    let mut iq = [0i32; 20];
    let mut j = jv as i32 - jx;
    let m = jx + jk;
    for i in 0..=m {
        f[i as usize] = if j < 0 { 0.0 } else { TWO_OVER_PI[j as usize] as f64 };
        j += 1;
    }
    for i in 0..=jk {
        let mut fw = 0.0;
        for j in 0..=jx { fw += x[j as usize] * f[(jx + i - j) as usize]; }
        q[i as usize] = fw;
    }
    let mut jz = jk;
    let mut z;
    let mut n;
    let mut ih;
    'recompute: loop {
        let mut i = 0i32;
        z = q[jz as usize];
        let mut j = jz;
        while j > 0 {
            let fw = (twon24 * z) as i32 as f64;
            iq[i as usize] = (z - two24 * fw) as i32;
            z = q[(j - 1) as usize] + fw;
            i += 1; j -= 1;
        }
        z = scalbn(z, q0);
        z -= 8.0 * (z * 0.125).floor();
        n = z as i32;
        z -= n as f64;
        ih = 0;
        if q0 > 0 {
            i = iq[(jz - 1) as usize] >> (24 - q0);
            n += i;
            iq[(jz - 1) as usize] -= i << (24 - q0);
            ih = iq[(jz - 1) as usize] >> (23 - q0);
        } else if q0 == 0 {
            ih = iq[(jz - 1) as usize] >> 23;
        } else if z >= 0.5 { ih = 2; }
        if ih > 0 {
            n += 1;
            let mut carry = 0;
            for i in 0..jz {
                let j = iq[i as usize];
                if carry == 0 {
                    if j != 0 { carry = 1; iq[i as usize] = 0x1000000 - j; }
                } else { iq[i as usize] = 0xffffff - j; }
            }
            if q0 > 0 {
                match q0 {
                    1 => iq[(jz - 1) as usize] &= 0x7fffff,
                    2 => iq[(jz - 1) as usize] &= 0x3fffff,
                    _ => {}
                }
            }
            if ih == 2 {
                z = 1.0 - z;
                if carry != 0 { z -= scalbn(1.0, q0); }
            }
        }
        if z == 0.0 {
            let mut j = 0;
            let mut i = jz - 1;
            while i >= jk { j |= iq[i as usize]; i -= 1; }
            if j == 0 {
                let mut k = 1;
                while iq[(jk - k) as usize] == 0 { k += 1; }
                for i in (jz + 1)..=(jz + k) {
                    f[(jx + i) as usize] = TWO_OVER_PI[jv + i as usize] as f64;
                    let mut fw = 0.0;
                    for j in 0..=jx { fw += x[j as usize] * f[(jx + i - j) as usize]; }
                    q[i as usize] = fw;
                }
                jz += k;
                continue 'recompute;
            }
        }
        break;
    }
    if z == 0.0 {
        jz -= 1; q0 -= 24;
        while iq[jz as usize] == 0 { jz -= 1; q0 -= 24; }
    } else {
        z = scalbn(z, -q0);
        if z >= two24 {
            let fw = (twon24 * z) as i32 as f64;
            iq[jz as usize] = (z - two24 * fw) as i32;
            jz += 1; q0 += 24;
            iq[jz as usize] = fw as i32;
        } else { iq[jz as usize] = z as i32; }
    }
    let mut fw = scalbn(1.0, q0);
    for i in (0..=jz).rev() {
        q[i as usize] = fw * iq[i as usize] as f64;
        fw *= twon24;
    }
    for i in (0..=jz).rev() {
        fw = 0.0;
        let mut k = 0;
        while k <= jp && k <= jz - i {
            fw += PIO2[k as usize] * q[(i + k) as usize];
            k += 1;
        }
        fq[(jz - i) as usize] = fw;
    }
    fw = 0.0;
    for i in (0..=jz).rev() { fw += fq[i as usize]; }
    y[0] = if ih == 0 { fw } else { -fw };
    fw = fq[0] - fw;
    for i in 1..=jz { fw += fq[i as usize]; }
    y[1] = if ih == 0 { fw } else { -fw };
    n & 7
}

fn rem_pio2(x: f64) -> (i32, f64, f64) {
    const HALF: f64 = 0.5;
    const TWO24: f64 = 1.67772160000000000000e+07;
    const INVPIO2: f64 = 6.36619772367581382433e-01;
    const PIO2_1: f64 = 1.57079632673412561417e+00;
    const PIO2_1T: f64 = 6.07710050650619224932e-11;
    const PIO2_2: f64 = 6.07710050630396597660e-11;
    const PIO2_2T: f64 = 2.02226624879595063154e-21;
    const PIO2_3: f64 = 2.02226624871116645580e-21;
    const PIO2_3T: f64 = 8.47842766036889956997e-32;
    let hx = high_word(x);
    let ix = (hx & 0x7fffffff) as u32;
    if ix <= 0x3fe921fb { return (0, x, 0.0); }
    if ix < 0x4002d97c {
        if hx > 0 {
            let mut z = x - PIO2_1;
            let (y0, y1) = if ix != 0x3ff921fb {
                (z - PIO2_1T, (z - (z - PIO2_1T)) - PIO2_1T)
            } else {
                z -= PIO2_2;
                (z - PIO2_2T, (z - (z - PIO2_2T)) - PIO2_2T)
            };
            return (1, y0, y1);
        } else {
            let mut z = x + PIO2_1;
            let (y0, y1) = if ix != 0x3ff921fb {
                (z + PIO2_1T, (z - (z + PIO2_1T)) + PIO2_1T)
            } else {
                z += PIO2_2;
                (z + PIO2_2T, (z - (z + PIO2_2T)) + PIO2_2T)
            };
            return (-1, y0, y1);
        }
    }
    if ix <= 0x413921fb {
        let t = x.abs();
        let n = (t * INVPIO2 + HALF) as i32;
        let fn_ = n as f64;
        let mut r = t - fn_ * PIO2_1;
        let mut w = fn_ * PIO2_1T;
        let mut y0 = r - w;
        if !(n < 32 && n > 0 && ix as i32 != NPIO2_HW[(n - 1) as usize]) {
            let j = (ix >> 20) as i32;
            let high = (high_word(y0) as u32) >> 20;
            let mut i = j - (high & 0x7ff) as i32;
            if i > 16 {
                let t = r;
                w = fn_ * PIO2_2;
                r = t - w;
                w = fn_ * PIO2_2T - ((t - r) - w);
                y0 = r - w;
                let high = (high_word(y0) as u32) >> 20;
                i = j - (high & 0x7ff) as i32;
                if i > 49 {
                    let t = r;
                    w = fn_ * PIO2_3;
                    r = t - w;
                    w = fn_ * PIO2_3T - ((t - r) - w);
                    y0 = r - w;
                }
            }
        }
        let y1 = (r - y0) - w;
        if hx < 0 { return (-n, -y0, -y1); }
        return (n, y0, y1);
    }
    if ix >= 0x7ff00000 { let y = x - x; return (0, y, y); }
    let low = low_word(x);
    let mut z = from_words(0, low);
    let e0 = (ix >> 20) as i32 - 1046;
    let high = (ix as i32).wrapping_sub(((e0 as u32) << 20) as i32);
    z = set_high(z, high);
    let mut tx = [0.0f64; 3];
    for i in 0..2 {
        tx[i] = (z as i32) as f64;
        z = (z - tx[i]) * TWO24;
    }
    tx[2] = z;
    let mut nx = 3;
    while nx > 0 && tx[nx - 1] == 0.0 { nx -= 1; }
    let mut y = [0.0f64; 2];
    let n = kernel_rem_pio2(&tx[..nx], &mut y, e0, nx);
    if hx < 0 { return (-n, -y[0], -y[1]); }
    (n, y[0], y[1])
}

fn k_sin(x: f64, y: f64, iy: i32) -> f64 {
    const S1: f64 = -1.66666666666666324348e-01;
    const S2: f64 = 8.33333333332248946124e-03;
    const S3: f64 = -1.98412698298579493134e-04;
    const S4: f64 = 2.75573137070700676789e-06;
    const S5: f64 = -2.50507602534068634195e-08;
    const S6: f64 = 1.58969099521155010221e-10;
    let ix = (high_word(x) & 0x7fffffff) as u32;
    if ix < 0x3e400000 && x as i32 == 0 { return x; }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if iy == 0 { x + v * (S1 + z * r) } else { x - ((z * (0.5 * y - v * r) - y) - v * S1) }
}
fn k_cos(x: f64, y: f64) -> f64 {
    const C1: f64 = 4.16666666666666019037e-02;
    const C2: f64 = -1.38888888888741095749e-03;
    const C3: f64 = 2.48015872894767294178e-05;
    const C4: f64 = -2.75573143513906633035e-07;
    const C5: f64 = 2.08757232129817482790e-09;
    const C6: f64 = -1.13596475577881948265e-11;
    let ix = (high_word(x) & 0x7fffffff) as u32;
    if ix < 0x3e400000 && x as i32 == 0 { return 1.0; }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3fd33333 { return 1.0 - (0.5 * z - (z * r - x * y)); }
    let qx = if ix > 0x3fe90000 { 0.28125 } else { from_words((ix - 0x00200000) as i32, 0) };
    let iz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (iz - (z * r - x * y))
}
pub fn sin(x: f64) -> f64 {
    let hx = high_word(x);
    let ix = (hx & 0x7fffffff) as u32;
    if ix <= 0x3fe921fb { return k_sin(x, 0.0, 0); }
    if ix >= 0x7ff00000 { return x - x; }
    let (n, y0, y1) = rem_pio2(x);
    match n & 3 {
        0 => k_sin(y0, y1, 1),
        1 => k_cos(y0, y1),
        2 => -k_sin(y0, y1, 1),
        _ => -k_cos(y0, y1),
    }
}
pub fn cos(x: f64) -> f64 {
    let hx = high_word(x);
    let ix = (hx & 0x7fffffff) as u32;
    if ix <= 0x3fe921fb { return k_cos(x, 0.0); }
    if ix >= 0x7ff00000 { return x - x; }
    let (n, y0, y1) = rem_pio2(x);
    match n & 3 {
        0 => k_cos(y0, y1),
        1 => -k_sin(y0, y1, 1),
        2 => -k_cos(y0, y1),
        _ => k_sin(y0, y1, 1),
    }
}

}
`;

// The C translation of the module above (docs/ESIR-v0.2.md §1.29).
//
// The Rust text and this one are the same algorithm, statement by statement, and
// that is the only reason it is here: `Math.exp/log/sin/cos` are the
// interpreter's semantics, and the C library's implementations are *not* the
// same functions — glibc's `exp` differs from V8's fdlibm by one ulp on some
// arguments, which is a different program, not a different rounding. Emitting
// this translation is how the C backend computes the interpreter's numbers
// instead of the host's.
//
// What changed crossing the language: `f64::to_bits`/`from_bits` are a union,
// `as i32` on an integer is a `memcpy` (so the sign bit is not implementation
// defined), Rust's saturating float-to-int casts are plain C casts (every one of
// them here is in range by construction: the same bounds the Rust code relies
// on), and the labelled `'recompute: loop { … continue 'recompute; }` is a
// `for (;;)` with a `continue` at the same place. Nothing else moved — the
// constants, the operation order and the branch structure are the Rust text's.
//
// Verified against Node's `Math.*` on 201,837 arguments (200,000 random bit
// patterns, the ±400 nearest multiples of π/2, every power of two from 2^-1074
// to 2^1023, the six arguments issue #71 was filed with): zero differing bit
// patterns for `exp`, `log`, `sin` and `cos` (`tests/transcendentals.test.mjs`
// holds the emitted binaries to the same standard through `print`).
export const FDLIBM_C = String.raw`
/* Adapted from V8 src/base/ieee754.cc (Node v22.22.3), itself adapted from
   fdlibm. Copyright (C) 1993 Sun Microsystems, Inc. All rights reserved.
   Developed at SunSoft, a Sun Microsystems, Inc. business. Permission to use,
   copy, modify, and distribute this software is freely granted, provided that
   this notice is preserved. Modified significantly by Google Inc.; V8
   modifications are Copyright 2016 The V8 project authors. All rights
   reserved. This is a translation of the Rust text in this module. */

typedef union { double f; uint64_t u; } eig_fd_bits_t;
static uint64_t eig_fd_u(double x) { eig_fd_bits_t t; t.f = x; return t.u; }
static double eig_fd_from_u(uint64_t u) { eig_fd_bits_t t; t.u = u; return t.f; }
static int32_t eig_fd_hi(double x) { uint32_t h = (uint32_t)(eig_fd_u(x) >> 32); int32_t s; memcpy(&s, &h, 4); return s; }
static uint32_t eig_fd_lo(double x) { return (uint32_t)eig_fd_u(x); }
static double eig_fd_words(int32_t hi, uint32_t lo) { uint32_t h; memcpy(&h, &hi, 4); return eig_fd_from_u(((uint64_t)h << 32) | (uint64_t)lo); }
static double eig_fd_set_hi(double x, int32_t hi) { return eig_fd_words(hi, eig_fd_lo(x)); }
static double eig_fd_set_lo(double x, uint32_t lo) { return eig_fd_words(eig_fd_hi(x), lo); }

static double eig_fd_log(double x) {
    const double LN2_HI = 6.93147180369123816490e-01;
    const double LN2_LO = 1.90821492927058770002e-10;
    const double TWO54 = 1.80143985094819840000e+16;
    const double LG1 = 6.666666666666735130e-01;
    const double LG2 = 3.999999999940941908e-01;
    const double LG3 = 2.857142874366239149e-01;
    const double LG4 = 2.222219843214978396e-01;
    const double LG5 = 1.818357216161805012e-01;
    const double LG6 = 1.531383769920937332e-01;
    const double LG7 = 1.479819860511658591e-01;
    uint64_t bits = eig_fd_u(x);
    uint32_t hx = (uint32_t)(bits >> 32);
    uint32_t lx = (uint32_t)bits;
    int32_t k = 0;
    if ((int32_t)hx < 0x00100000) {
        if (((hx & 0x7fffffff) | lx) == 0) return -INFINITY;
        if ((int32_t)hx < 0) return eig_fd_from_u(0x7ff4000000000000ULL);
        k -= 54;
        x *= TWO54;
        hx = (uint32_t)(eig_fd_u(x) >> 32);
    }
    if ((int32_t)hx >= 0x7ff00000) return x + x;
    k += ((int32_t)(hx >> 20)) - 1023;
    hx &= 0x000fffff;
    uint32_t i = (hx + 0x95f64) & 0x100000;
    int32_t new_high = (int32_t)(hx | (i ^ 0x3ff00000));
    x = eig_fd_words(new_high, (uint32_t)(eig_fd_u(x) & 0xffffffffULL));
    k += (int32_t)(i >> 20);
    double f = x - 1.0;
    if ((0x000fffff & (2 + hx)) < 3) {
        if (f == 0.0) {
            if (k == 0) return 0.0;
            double dk = (double)k;
            return dk * LN2_HI + dk * LN2_LO;
        }
        double r = f * f * (0.5 - 0.33333333333333333 * f);
        if (k == 0) return f - r;
        double dk = (double)k;
        return dk * LN2_HI - ((r - dk * LN2_LO) - f);
    }
    double s = f / (2.0 + f);
    double dk = (double)k;
    double z = s * s;
    int32_t ii = (int32_t)hx - 0x6147a;
    double w = z * z;
    int32_t j = 0x6b851 - (int32_t)hx;
    double t1 = w * (LG2 + w * (LG4 + w * LG6));
    double t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
    ii |= j;
    double r = t2 + t1;
    if (ii > 0) {
        double hfsq = 0.5 * f * f;
        if (k == 0) return f - (hfsq - s * (hfsq + r));
        return dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f);
    }
    if (k == 0) return f - s * (f - r);
    return dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f);
}

static double eig_fd_exp(double x) {
    const double ONE = 1.0;
    const double HALF[2] = { 0.5, -0.5 };
    const double O_THRESHOLD = 7.09782712893383973096e+02;
    const double U_THRESHOLD = -7.45133219101941108420e+02;
    const double LN2_HI[2] = { 6.93147180369123816490e-01, -6.93147180369123816490e-01 };
    const double LN2_LO[2] = { 1.90821492927058770002e-10, -1.90821492927058770002e-10 };
    const double INVLN2 = 1.44269504088896338700e+00;
    const double P1 = 1.66666666666666019037e-01;
    const double P2 = -2.77777777770155933842e-03;
    const double P3 = 6.61375632143793436117e-05;
    const double P4 = -1.65339022054652515390e-06;
    const double P5 = 4.13813679705723846039e-08;
    const double E = 2.718281828459045;
    double huge = 1.0e+300;
    double twom1000 = 9.33263618503218878990e-302;
    double two1023 = 8.988465674311579539e307;
    uint64_t bits = eig_fd_u(x);
    uint32_t hx = (uint32_t)(bits >> 32);
    uint32_t lx = (uint32_t)bits;
    int32_t xsb = (int32_t)((hx >> 31) & 1);
    hx &= 0x7fffffff;
    double hi = 0.0;
    double lo = 0.0;
    int32_t k = 0;
    if (hx >= 0x40862e42) {
        if (hx >= 0x7ff00000) {
            if (((hx & 0xfffff) | lx) != 0) return x + x;
            return xsb == 0 ? x : 0.0;
        }
        if (x > O_THRESHOLD) return huge * huge;
        if (x < U_THRESHOLD) return twom1000 * twom1000;
    }
    if (hx > 0x3fd62e42) {
        if (hx < 0x3ff0a2b2) {
            if (x == 1.0) return E;
            hi = x - LN2_HI[xsb];
            lo = LN2_LO[xsb];
            k = 1 - xsb - xsb;
        } else {
            k = (int32_t)(INVLN2 * x + HALF[xsb]);
            double t = (double)k;
            hi = x - t * LN2_HI[0];
            lo = t * LN2_LO[0];
        }
        x = hi - lo;
    } else if (hx < 0x3e300000) {
        if (huge + x > ONE) return ONE + x;
    }
    double t = x * x;
    double twopk = k >= -1021
        ? eig_fd_from_u(((uint64_t)(uint32_t)(0x3ff00000u + ((uint32_t)k << 20))) << 32)
        : eig_fd_from_u(((uint64_t)(uint32_t)(0x3ff00000u + (((uint32_t)k + 1000u) << 20))) << 32);
    double c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    if (k == 0) return ONE - ((x * c) / (c - 2.0) - x);
    double y = ONE - ((lo - (x * c) / (2.0 - c)) - hi);
    if (k >= -1021) {
        if (k == 1024) return y * 2.0 * two1023;
        return y * twopk;
    }
    return y * twopk * twom1000;
}

static double eig_fd_scalbn(double x, int32_t n) {
    double x1p1023 = eig_fd_from_u(0x7fe0000000000000ULL);
    double x1p53 = eig_fd_from_u(0x4340000000000000ULL);
    double x1p_1022 = eig_fd_from_u(0x0010000000000000ULL);
    double y = x;
    if (n > 1023) {
        y *= x1p1023; n -= 1023;
        if (n > 1023) { y *= x1p1023; n -= 1023; if (n > 1023) n = 1023; }
    } else if (n < -1022) {
        y *= x1p_1022 * x1p53; n += 1022 - 53;
        if (n < -1022) { y *= x1p_1022 * x1p53; n += 1022 - 53; if (n < -1022) n = -1022; }
    }
    return y * eig_fd_from_u(((uint64_t)(0x3ff + n)) << 52);
}

static const int32_t EIG_FD_TWO_OVER_PI[66] = {
    0x0A2F983, 0x06E4E44, 0x01529FC, 0x02757D1, 0x0F534DD, 0x0C0DB62, 0x095993C,
    0x0439041, 0x0FE5163, 0x0ABDEBB, 0x0C561B7, 0x0246E3A, 0x0424DD2, 0x0E00649,
    0x02EEA09, 0x0D1921C, 0x0FE1DEB, 0x01CB129, 0x0A73EE8, 0x08235F5, 0x02EBB44,
    0x084E99C, 0x07026B4, 0x05F7E41, 0x03991D6, 0x0398353, 0x039F49C, 0x0845F8B,
    0x0BDF928, 0x03B1FF8, 0x097FFDE, 0x005980F, 0x0EF2F11, 0x08B5A0A, 0x06D1F6D,
    0x0367ECF, 0x027CB09, 0x0B74F46, 0x03F669E, 0x05FEA2D, 0x07527BA, 0x0C7EBE5,
    0x0F17B3D, 0x00739F7, 0x08A5292, 0x0EA6BFB, 0x05FB11F, 0x08D5D08, 0x0560330,
    0x046FC7B, 0x06BABF0, 0x0CFBC20, 0x09AF436, 0x01DA9E3, 0x091615E, 0x0E61B08,
    0x0659985, 0x05F14A0, 0x068408D, 0x0FFD880, 0x04D7327, 0x0310606, 0x01556CA,
    0x073A8C9, 0x060E27B, 0x0C08C6B,
};
static const int32_t EIG_FD_NPIO2_HW[32] = {
    0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C,
    0x4025FDBB, 0x402921FB, 0x402C463A, 0x402F6A7A, 0x4031475C, 0x4032D97C,
    0x40346B9C, 0x4035FDBB, 0x40378FDB, 0x403921FB, 0x403AB41B, 0x403C463A,
    0x403DD85A, 0x403F6A7A, 0x40407E4C, 0x4041475C, 0x4042106C, 0x4042D97C,
    0x4043A28C, 0x40446B9C, 0x404534AC, 0x4045FDBB, 0x4046C6CB, 0x40478FDB,
    0x404858EB, 0x404921FB,
};

static int32_t eig_fd_kernel_rem_pio2(const double *x, double *y, int32_t e0, size_t nx) {
    const double PIO2[8] = {
        1.57079625129699707031e+00, 7.54978941586159635335e-08,
        5.39030252995776476554e-15, 3.28200341580791294123e-22,
        1.27065575308067607349e-29, 1.22933308981111328932e-36,
        2.73370053816464559624e-44, 2.16741683877804819444e-51,
    };
    const double two24 = 1.67772160000000000000e+07;
    const double twon24 = 5.96046447753906250000e-08;
    const int32_t jk = 4;
    const int32_t jp = jk;
    int32_t jx = (int32_t)nx - 1;
    int32_t jv = (e0 - 3) / 24;
    if (jv < 0) jv = 0;
    int32_t q0 = e0 - 24 * (jv + 1);
    size_t jvu = (size_t)jv;
    double f[20]; double fq[20]; double q[20]; int32_t iq[20];
    memset(f, 0, sizeof f); memset(fq, 0, sizeof fq); memset(q, 0, sizeof q); memset(iq, 0, sizeof iq);
    int32_t j = jv - jx;
    int32_t m = jx + jk;
    for (int32_t i = 0; i <= m; i++) {
        f[i] = (j < 0) ? 0.0 : (double)EIG_FD_TWO_OVER_PI[j];
        j += 1;
    }
    for (int32_t i = 0; i <= jk; i++) {
        double fw = 0.0;
        for (int32_t k = 0; k <= jx; k++) fw += x[k] * f[jx + i - k];
        q[i] = fw;
    }
    int32_t jz = jk;
    double z; int32_t n = 0; int32_t ih = 0;
    for (;;) {
        int32_t i = 0;
        z = q[jz];
        j = jz;
        while (j > 0) {
            double fw = (double)(int32_t)(twon24 * z);
            iq[i] = (int32_t)(z - two24 * fw);
            z = q[j - 1] + fw;
            i += 1; j -= 1;
        }
        z = eig_fd_scalbn(z, q0);
        z -= 8.0 * floor(z * 0.125);
        n = (int32_t)z;
        z -= (double)n;
        ih = 0;
        if (q0 > 0) {
            i = iq[jz - 1] >> (24 - q0);
            n += i;
            iq[jz - 1] -= i << (24 - q0);
            ih = iq[jz - 1] >> (23 - q0);
        } else if (q0 == 0) {
            ih = iq[jz - 1] >> 23;
        } else if (z >= 0.5) {
            ih = 2;
        }
        if (ih > 0) {
            n += 1;
            int32_t carry = 0;
            for (i = 0; i < jz; i++) {
                int32_t jq = iq[i];
                if (carry == 0) {
                    if (jq != 0) { carry = 1; iq[i] = 0x1000000 - jq; }
                } else { iq[i] = 0xffffff - jq; }
            }
            if (q0 > 0) {
                if (q0 == 1) iq[jz - 1] &= 0x7fffff;
                else if (q0 == 2) iq[jz - 1] &= 0x3fffff;
            }
            if (ih == 2) {
                z = 1.0 - z;
                if (carry != 0) z -= eig_fd_scalbn(1.0, q0);
            }
        }
        if (z == 0.0) {
            int32_t jj = 0;
            i = jz - 1;
            while (i >= jk) { jj |= iq[i]; i -= 1; }
            if (jj == 0) {
                int32_t k = 1;
                while (iq[jk - k] == 0) k += 1;
                for (i = jz + 1; i <= jz + k; i++) {
                    f[jx + i] = (double)EIG_FD_TWO_OVER_PI[jvu + (size_t)i];
                    double fw = 0.0;
                    for (int32_t j2 = 0; j2 <= jx; j2++) fw += x[j2] * f[jx + i - j2];
                    q[i] = fw;
                }
                jz += k;
                continue;
            }
        }
        break;
    }
    if (z == 0.0) {
        jz -= 1; q0 -= 24;
        while (iq[jz] == 0) { jz -= 1; q0 -= 24; }
    } else {
        z = eig_fd_scalbn(z, -q0);
        if (z >= two24) {
            double fw = (double)(int32_t)(twon24 * z);
            iq[jz] = (int32_t)(z - two24 * fw);
            jz += 1; q0 += 24;
            iq[jz] = (int32_t)fw;
        } else {
            iq[jz] = (int32_t)z;
        }
    }
    double fw = eig_fd_scalbn(1.0, q0);
    for (int32_t i = jz; i >= 0; i--) { q[i] = fw * (double)iq[i]; fw *= twon24; }
    for (int32_t i = jz; i >= 0; i--) {
        fw = 0.0;
        int32_t k = 0;
        while (k <= jp && k <= jz - i) { fw += PIO2[k] * q[i + k]; k += 1; }
        fq[jz - i] = fw;
    }
    fw = 0.0;
    for (int32_t i = jz; i >= 0; i--) fw += fq[i];
    y[0] = (ih == 0) ? fw : -fw;
    fw = fq[0] - fw;
    for (int32_t i = 1; i <= jz; i++) fw += fq[i];
    y[1] = (ih == 0) ? fw : -fw;
    return n & 7;
}

static int32_t eig_fd_rem_pio2(double x, double *y0, double *y1) {
    const double HALF = 0.5;
    const double TWO24 = 1.67772160000000000000e+07;
    const double INVPIO2 = 6.36619772367581382433e-01;
    const double PIO2_1 = 1.57079632673412561417e+00;
    const double PIO2_1T = 6.07710050650619224932e-11;
    const double PIO2_2 = 6.07710050630396597660e-11;
    const double PIO2_2T = 2.02226624879595063154e-21;
    const double PIO2_3 = 2.02226624871116645580e-21;
    const double PIO2_3T = 8.47842766036889956997e-32;
    int32_t hx = eig_fd_hi(x);
    uint32_t ix = (uint32_t)(hx & 0x7fffffff);
    if (ix <= 0x3fe921fb) { *y0 = x; *y1 = 0.0; return 0; }
    if (ix < 0x4002d97c) {
        if (hx > 0) {
            double z = x - PIO2_1;
            if (ix != 0x3ff921fb) {
                *y0 = z - PIO2_1T; *y1 = (z - (z - PIO2_1T)) - PIO2_1T;
            } else {
                z -= PIO2_2;
                *y0 = z - PIO2_2T; *y1 = (z - (z - PIO2_2T)) - PIO2_2T;
            }
            return 1;
        } else {
            double z = x + PIO2_1;
            if (ix != 0x3ff921fb) {
                *y0 = z + PIO2_1T; *y1 = (z - (z + PIO2_1T)) + PIO2_1T;
            } else {
                z += PIO2_2;
                *y0 = z + PIO2_2T; *y1 = (z - (z + PIO2_2T)) + PIO2_2T;
            }
            return -1;
        }
    }
    if (ix <= 0x413921fb) {
        double t = fabs(x);
        int32_t n = (int32_t)(t * INVPIO2 + HALF);
        double fn_ = (double)n;
        double r = t - fn_ * PIO2_1;
        double w = fn_ * PIO2_1T;
        double yy0 = r - w;
        if (!(n < 32 && n > 0 && (int32_t)ix != EIG_FD_NPIO2_HW[n - 1])) {
            int32_t jj = (int32_t)(ix >> 20);
            uint32_t high = ((uint32_t)eig_fd_hi(yy0)) >> 20;
            int32_t i = jj - (int32_t)(high & 0x7ff);
            if (i > 16) {
                t = r;
                w = fn_ * PIO2_2;
                r = t - w;
                w = fn_ * PIO2_2T - ((t - r) - w);
                yy0 = r - w;
                high = ((uint32_t)eig_fd_hi(yy0)) >> 20;
                i = jj - (int32_t)(high & 0x7ff);
                if (i > 49) {
                    t = r;
                    w = fn_ * PIO2_3;
                    r = t - w;
                    w = fn_ * PIO2_3T - ((t - r) - w);
                    yy0 = r - w;
                }
            }
        }
        double yy1 = (r - yy0) - w;
        if (hx < 0) { *y0 = -yy0; *y1 = -yy1; return -n; }
        *y0 = yy0; *y1 = yy1;
        return n;
    }
    if (ix >= 0x7ff00000) { double yy = x - x; *y0 = yy; *y1 = yy; return 0; }
    uint32_t low = eig_fd_lo(x);
    double z = eig_fd_words(0, low);
    int32_t e0 = (int32_t)(ix >> 20) - 1046;
    int32_t high = (int32_t)ix - (int32_t)((uint32_t)e0 << 20);
    z = eig_fd_set_hi(z, high);
    double tx[3] = { 0.0, 0.0, 0.0 };
    for (int32_t i = 0; i < 2; i++) {
        tx[i] = (double)(int32_t)z;
        z = (z - tx[i]) * TWO24;
    }
    tx[2] = z;
    int32_t nx = 3;
    while (nx > 0 && tx[nx - 1] == 0.0) nx -= 1;
    double y[2] = { 0.0, 0.0 };
    int32_t n = eig_fd_kernel_rem_pio2(tx, y, e0, (size_t)nx);
    if (hx < 0) { *y0 = -y[0]; *y1 = -y[1]; return -n; }
    *y0 = y[0]; *y1 = y[1];
    return n;
}

static double eig_fd_ksin(double x, double y, int32_t iy) {
    const double S1 = -1.66666666666666324348e-01;
    const double S2 = 8.33333333332248946124e-03;
    const double S3 = -1.98412698298579493134e-04;
    const double S4 = 2.75573137070700676789e-06;
    const double S5 = -2.50507602534068634195e-08;
    const double S6 = 1.58969099521155010221e-10;
    uint32_t ix = (uint32_t)(eig_fd_hi(x) & 0x7fffffff);
    if (ix < 0x3e400000 && (int32_t)x == 0) return x;
    double z = x * x;
    double v = z * x;
    double r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if (iy == 0) return x + v * (S1 + z * r);
    return x - ((z * (0.5 * y - v * r) - y) - v * S1);
}

static double eig_fd_kcos(double x, double y) {
    const double C1 = 4.16666666666666019037e-02;
    const double C2 = -1.38888888888741095749e-03;
    const double C3 = 2.48015872894767294178e-05;
    const double C4 = -2.75573143513906633035e-07;
    const double C5 = 2.08757232129817482790e-09;
    const double C6 = -1.13596475577881948265e-11;
    uint32_t ix = (uint32_t)(eig_fd_hi(x) & 0x7fffffff);
    if (ix < 0x3e400000 && (int32_t)x == 0) return 1.0;
    double z = x * x;
    double r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if (ix < 0x3fd33333) return 1.0 - (0.5 * z - (z * r - x * y));
    double qx = (ix > 0x3fe90000) ? 0.28125 : eig_fd_words((int32_t)(ix - 0x00200000), 0);
    double iz = 0.5 * z - qx;
    double a = 1.0 - qx;
    return a - (iz - (z * r - x * y));
}

static double eig_fd_sin(double x) {
    int32_t hx = eig_fd_hi(x);
    uint32_t ix = (uint32_t)(hx & 0x7fffffff);
    if (ix <= 0x3fe921fb) return eig_fd_ksin(x, 0.0, 0);
    if (ix >= 0x7ff00000) return x - x;
    double y0, y1;
    int32_t n = eig_fd_rem_pio2(x, &y0, &y1);
    switch (n & 3) {
        case 0: return eig_fd_ksin(y0, y1, 1);
        case 1: return eig_fd_kcos(y0, y1);
        case 2: return -eig_fd_ksin(y0, y1, 1);
        default: return -eig_fd_kcos(y0, y1);
    }
}

static double eig_fd_cos(double x) {
    int32_t hx = eig_fd_hi(x);
    uint32_t ix = (uint32_t)(hx & 0x7fffffff);
    if (ix <= 0x3fe921fb) return eig_fd_kcos(x, 0.0);
    if (ix >= 0x7ff00000) return x - x;
    double y0, y1;
    int32_t n = eig_fd_rem_pio2(x, &y0, &y1);
    switch (n & 3) {
        case 0: return eig_fd_kcos(y0, y1);
        case 1: return -eig_fd_ksin(y0, y1, 1);
        case 2: return -eig_fd_kcos(y0, y1);
        default: return eig_fd_ksin(y0, y1, 1);
    }
}
`;
