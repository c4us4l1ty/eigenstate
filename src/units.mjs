// Eigenstate — Units and dimensional analysis
// "Units are part of meaning." A quantity carries a dimension vector
// (mass, length, time, ...). Forming an expression with mismatched
// dimensions is an error. Exponents that overflow are refused, not wrapped.

// Canonical unit → dimension-string map. A dimension string is a product
// of base dimensions with integer exponents, e.g. "M*L/T^2".
export const UNIT_DIMS = {
  kg: 'M', g: 'M',
  m: 'L', km: 'L',
  s: 'T', min: 'T',
  N: 'M*L/T^2',   // kg·m/s²
  J: 'M*L^2/T^2',
  W: 'M*L^2/T^3',
  A: 'Q/T',
  V: 'M*L^2/(Q*T^2)',
};

// A dimension vector is a Map<base, exponent>.
// parseUnit("m/s^2") -> Map { L: 1, T: -2 }
// parseUnit("N")     -> Map { M: 1, L: 1, T: -2 }
export function parseUnit(str) {
  // Tokenize the unit string: unit names, operators, digits, parens.
  const toks = String(str).match(/[a-zA-Z]+|[*\/^]|[()]|\d+/g) || [];
  let i = 0;
  const mul = (target, src, sign) => {
    for (const [k, v] of src) {
      const nv = (target.get(k) || 0) + v * sign;
      if (nv === 0) target.delete(k);
      else if (Math.abs(nv) > 2 ** 31) throw new Error('Dimension exponent overflow; refused');
      else target.set(k, nv);
    }
  };
  const exponent = () => {
    if (toks[i] !== '^') return 1;
    i++;
    if (toks[i] === undefined || !/^\d+$/.test(toks[i])) {
      throw new Error(`unit '${str}': expected a whole number after '^'`);
    }
    const e = parseInt(toks[i], 10);
    i++;
    return e;
  };
  // atom := '(' expr ')' ['^' int] | name ['^' int] | '1'
  const atom = () => {
    const t = toks[i];
    if (t === '(') {
      i++;
      const inner = expr();
      if (toks[i] !== ')') throw new Error(`unit '${str}': unbalanced '('`);
      i++;
      const e = exponent();
      if (e === 1) return inner;
      const out = new Map();
      mul(out, inner, e);
      return out;
    }
    if (t === undefined) throw new Error(`unit '${str}': expected a unit name`);
    i++;
    const e = exponent();
    if (/^\d+$/.test(t)) {
      // '1' is allowed as an explicit dimensionless numerator (`1/s`); any other
      // number is a typo we would otherwise turn into a dimension of its own.
      if (t !== '1') throw new Error(`unit '${str}': '${t}' is a number, not a unit name`);
      return new Map();
    }
    // resolve name to a dimension string (may itself be a compound like "M*L/T^2")
    const dimStr = UNIT_DIMS[t] || t;
    const sub = parseSimpleExpr(dimStr);
    const out = new Map();
    mul(out, sub, e);
    return out;
  };
  // expr := atom (('*'|'/') atom)*
  const expr = () => {
    const out = new Map();
    let sign = 1;
    for (;;) {
      if (i >= toks.length || toks[i] === ')') break;
      if (toks[i] === '*') { i++; sign = 1; continue; }
      if (toks[i] === '/') { i++; sign = -1; continue; }
      const a = atom();
      mul(out, a, sign);
      sign = 1;
    }
    return out;
  };
  const dims = expr();
  if (i < toks.length) throw new Error(`unit '${str}': unexpected '${toks[i]}'`);
  return dims;
}

// parse a simple dimension expression string like "M*L/T^2" or "M*L^2/T^2"
function parseSimpleExpr(str) {
  const toks = str.match(/[a-zA-Z]+|[*\/^]|[()]|\d+/g) || [];
  let i = 0;
  const out = new Map();
  let sign = 1;
  const mul = (src, sg) => {
    for (const [k, v] of src) {
      const nv = (out.get(k) || 0) + v * sg;
      if (nv === 0) out.delete(k);
      else if (Math.abs(nv) > 2 ** 31) throw new Error(`Dimension exponent overflow; refused`);
      else out.set(k, nv);
    }
  };
  while (i < toks.length) {
    const t = toks[i];
    if (t === '*') { i++; continue; }
    if (t === '/') { sign = -1; i++; continue; }
    if (t === '(') {
      i++;
      const inner = new Map();
      while (i < toks.length && toks[i] !== ')') {
        const gtok = toks[i];
        if (gtok === '*') { i++; continue; }
        const name = toks[i]; i++;
        let e = 1;
        if (toks[i] === '^') { i++; e = parseInt(toks[i], 10); i++; }
        mul(new Map([[name, e]]), sign);
      }
      i++; // ')'
      sign = 1;
      continue;
    }
    // a base name with optional exponent
    const name = toks[i]; i++;
    let e = 1;
    if (toks[i] === '^') { i++; e = parseInt(toks[i], 10); i++; }
    mul(new Map([[name, e]]), sign);
    sign = 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unit conversion: every unit has a factor to the canonical SI base
// ---------------------------------------------------------------------------
//
// The dimension vector says *what* a quantity is (L, L/T, ...). It deliberately
// does not say *which* unit the number is in — 1.5 in metres and 1.5 in
// kilometres have the same dimension vector. A factor closes that gap:
// `km` is 1000 m, `min` is 60 s, `g` is 1e-3 kg. A conversion between two units
// of the same dimension is then a single multiplication by
// `scale(from) / scale(to)`, and because the checker inserts it as an explicit
// node with a compile-time constant, both engines perform the same one float
// multiplication (SYNTAX-v0.2 §3, "Units and conversion"; ESIR-v0.2 §1.14).
//
// Compound names (N, J, W, A, V) are given their SI factor directly: their
// base-unit decomposition is exactly 1 kg·m·s⁻², 1 kg·m²·s⁻², etc., so there is
// nothing to expand here. A name missing from this table has *no known factor*
// and conversions involving it are refused rather than guessed.
export const UNIT_SCALE = {
  kg: 1, g: 1e-3,
  m: 1, km: 1e3,
  s: 1, min: 60,
  N: 1, J: 1, W: 1, A: 1, V: 1,
};

/**
 * The SI factor of a unit expression, or null when it contains a name with no
 * known factor.
 *
 * Grammar is the one `parseUnit` accepts: factors separated by `*` and `/`, each
 * a name with an optional `^<int>` exponent, possibly parenthesized.
 */
export function unitScale(str) {
  if (str === null || str === undefined || str === '') return 1; // dimensionless
  const toks = String(str).match(/[a-zA-Z]+|[*\/^]|[()]|\d+/g) || [];
  let i = 0;
  let unknown = false;
  const fail = () => { unknown = true; return 1; };
  const exponent = () => {
    if (toks[i] === '^') {
      i++;
      const n = parseInt(toks[i], 10);
      i++;
      return n;
    }
    return 1;
  };
  // factor := '(' expr ')' ['^' int] | name ['^' int]
  const factor = () => {
    if (toks[i] === '(') {
      i++;
      const inner = expr();
      if (toks[i] === ')') i++;
      const e = exponent();
      return inner ** e;
    }
    const name = toks[i];
    i++;
    const e = exponent();
    // '1' is the explicit dimensionless numerator (`1/s`), matching parseUnit.
    const base = name === '1' ? 1 : (Object.hasOwn(UNIT_SCALE, name) ? UNIT_SCALE[name] : fail());
    return base ** e;
  };
  // expr := factor (('*'|'/') factor)*
  const expr = () => {
    let acc = factor();
    while (i < toks.length && (toks[i] === '*' || toks[i] === '/')) {
      const op = toks[i];
      i++;
      const rhs = factor();
      acc = op === '*' ? acc * rhs : acc / rhs;
    }
    return acc;
  };
  const value = expr();
  if (unknown || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

// ---------------------------------------------------------------------------
// Composing unit strings
// ---------------------------------------------------------------------------
//
// A composed string is rebuilt from its factors rather than concatenated,
// because `*` and `/` are left-associative in the unit grammar: gluing
// `km/s` and `/km` together gives `km/s*km`, which reads as 1e6, not 1/s. So:
// factor both sides into `name -> exponent`, add the exponents, and re-emit
// `num/den` with cancelled factors gone.
//
// The emitted shape is deliberately the plainest one the grammar reads: `*` and
// at most one `/` factor on the right, no parentheses. Parentheses are avoided
// not because `parseUnit` gets them wrong (it does not, any more) but because
// they are not needed for a string that is only ever printed. When no such
// string exists (`kg*m/(s^2*A^2)`) the unit is `null`; the dimension and the
// numeric scale are computed independently and stay exact, so only the spelling
// of a *derived* unit is lost.

function factorsOf(str) {
  const out = new Map();
  const parts = String(str).split('/');
  const add = (side, sign) => {
    for (const part of side.split('*')) {
      if (!part) continue;
      if (part.includes('(') || part.includes(')')) return false;
      const [name, e] = part.split('^');
      const exp = (e === undefined ? 1 : parseInt(e, 10)) * sign;
      out.set(name, (out.get(name) || 0) + exp);
    }
    return true;
  };
  const ok = parts.every((side, i) => add(side, i === 0 ? 1 : -1));
  return ok ? out : null;
}

function unitFromFactors(map) {
  const num = [];
  const den = [];
  for (const [name, exp] of map) {
    if (exp === 0) continue;
    const mag = Math.abs(exp);
    const factor = mag === 1 ? name : `${name}^${mag}`;
    (exp > 0 ? num : den).push(factor);
  }
  if (den.length > 1) return null;
  const top = num.length === 0 ? '1' : num.join('*'); // `1/s` is a valid unit string
  return den.length === 0 ? (num.length === 0 ? null : top) : `${top}/${den[0]}`;
}

const combine = (a, b, signB) => {
  const x = factorsOf(a);
  const y = factorsOf(b);
  if (!x || !y) return null;
  const out = new Map(x);
  for (const [name, exp] of y) out.set(name, (out.get(name) || 0) + exp * signB);
  return unitFromFactors(out);
};

export function mulUnitStr(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return combine(a, b, 1);
}

export function divUnitStr(a, b) {
  if (!b) return a || null;
  if (!a) return null;
  return combine(a, b, -1);
}

export function powUnitStr(a, n) {
  if (!a || n === 1) return a || null;
  const f = factorsOf(a);
  if (!f || n === 0) return null;
  // An existing exponent multiplies: (m/s^2)^3 is m^3/s^6, not m^3/s^3.
  const out = new Map();
  for (const [name, exp] of f) out.set(name, exp * n);
  return unitFromFactors(out);
}

/** Numeric composition of scales; null when either side is unknown. */
export const mulScale = (a, b) => (a === null || b === null ? null : a * b);
export const divScale = (a, b) => (a === null || b === null || b === 0 ? null : a / b);
export const powScale = (a, n) => (a === null ? null : a ** n);
export const sqrtScale = (a) => (a === null || a <= 0 ? null : Math.sqrt(a));

export function sameUnit(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

export function unitToString(vec) {
  const parts = [];
  for (const [k, v] of vec) {
    parts.push(v === 1 ? k : `${k}^${v}`);
  }
  return parts.join('*') || 'dimensionless';
}

export function addUnit(a, b) {
  const out = new Map(a);
  for (const [k, v] of b) {
    const nv = (out.get(k) || 0) + v;
    if (nv === 0) out.delete(k); else out.set(k, nv);
  }
  return out;
}

export function subUnit(a, b) {
  const out = new Map(a);
  for (const [k, v] of b) {
    const nv = (out.get(k) || 0) - v;
    if (nv === 0) out.delete(k); else out.set(k, nv);
  }
  return out;
}

export function scaleUnit(vec, exp) {
  const out = new Map();
  for (const [k, v] of vec) {
    const nv = v * exp;
    if (nv === 0) continue;
    if (Math.abs(nv) > 2 ** 31) {
      throw new Error(`Dimension exponent ${nv} overflows 32 bits; refused`);
    }
    out.set(k, nv);
  }
  return out;
}

export class DimensionError extends Error {
  constructor(msg) { super(msg); this.name = 'DimensionError'; }
}
