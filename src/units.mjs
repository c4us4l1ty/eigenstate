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
  const toks = str.match(/[a-zA-Z]+|[*\/^]|[()]|\d+/g) || [];
  let i = 0;
  const mul = (target, src, sign) => {
    for (const [k, v] of src) {
      const nv = (target.get(k) || 0) + v * sign;
      if (nv === 0) target.delete(k);
      else if (Math.abs(nv) > 2 ** 31) throw new Error(`Dimension exponent overflow; refused`);
      else target.set(k, nv);
    }
  };
  // Parse a term: a name with optional ^exponent, or a parenthesized group.
  const parseTerm = (sign) => {
    const t = toks[i];
    if (t === '(') {
      i++;
      const inner = new Map();
      while (i < toks.length && toks[i] !== ')') {
        parseFactor(inner, 1);
      }
      i++; // consume ')'
      mul(target, inner, sign);
      return;
    }
    const name = toks[i];
    i++;
    let exp = 1;
    if (toks[i] === '^') { i++; exp = parseInt(toks[i], 10); i++; }
    // resolve name to a dimension string (may itself be a compound like "M*L/T^2")
    const dimStr = UNIT_DIMS[name] || name;
    const sub = parseSimpleExpr(dimStr);
    mul(target, sub, sign * exp);
  };
  // Parse one factor (term or group) into target with the current sign.
  const parseFactor = (target, sign) => {
    const t = toks[i];
    if (t === '(') {
      i++;
      const inner = new Map();
      while (i < toks.length && toks[i] !== ')') {
        parseFactor(inner, sign);
      }
      i++; // consume ')'
      mul(target, inner, 1);
    } else {
      parseTerm(sign);
    }
  };

  const target = new Map();
  let sign = 1;
  while (i < toks.length) {
    const t = toks[i];
    if (t === '*') { i++; continue; }
    if (t === '/') { sign = -1; i++; continue; }
    parseFactor(target, sign);
    sign = 1;
  }
  return target;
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
