// Source text for an expression node, shared by the interpreter's evidence
// records and the Rust backend so both engines describe a check identically.
//
// The text must describe *the predicate that was evaluated*, which is why this
// is precedence-aware rather than a flat join. Before that, `cfg.payload <=
// 60.0 - 0.1 * (cfg.altitude - 200.0)` was reported as
// `cfg.payload <= 60 - 0.1 * cfg.altitude - 200` — a different predicate, from
// evidence whose whole purpose is to say what was checked.
const PREC = Object.freeze({
  '||': 1,
  '&&': 2,
  '==': 3, '!=': 3,
  '<': 4, '<=': 4, '>': 4, '>=': 4,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '%': 6,
});

// Operators that are associative in the sense that equal precedence on either
// side does not change the parse. Everything else needs parentheses when a
// child sits at the same precedence as its parent.
const ASSOCIATIVE = new Set(['+', '*', '&&', '||', '==', '!=']);

function precOf(node) {
  return node && node.kind === 'Binary' ? (PREC[node.op] ?? 9) : 10;
}

function render(node, parentPrec, side) {
  const text = describeExpr(node);
  if (node && node.kind === 'Binary') {
    const p = precOf(node);
    const parentAssoc = false;
    if (p < parentPrec) return `(${text})`;
    if (p === parentPrec && side === 'right' && !ASSOCIATIVE.has(node.op)) return `(${text})`;
    void parentAssoc;
  }
  return text;
}

export function describeExpr(node) {
  switch (node.kind) {
    case 'Binary': {
      const p = PREC[node.op] ?? 9;
      // Right child: parenthesized at equal precedence unless both sides are
      // the same associative operator (`a + b + c` needs none, `a - b - c`
      // reads the same, `a - (b - c)` does not).
      const right = node.right && node.right.kind === 'Binary' && precOf(node.right) <= p
        && !(ASSOCIATIVE.has(node.op) && node.right.op === node.op);
      const left = node.left && node.left.kind === 'Binary' && precOf(node.left) < p;
      const l = left ? `(${describeExpr(node.left)})` : describeExpr(node.left);
      const r = right ? `(${describeExpr(node.right)})` : describeExpr(node.right);
      return `${l} ${node.op} ${r}`;
    }
    case 'Unary': {
      // `-(a + b)` is not `-a + b`.
      const inner = node.operand && node.operand.kind === 'Binary'
        ? `(${describeExpr(node.operand)})`
        : describeExpr(node.operand);
      return `${node.op}${inner}`;
    }
    case 'Field': return `${describeExpr(node.object)}.${node.field}`;
    case 'Ident': return node.name;
    case 'Number': return node.unit ? `${node.value} ${node.unit}` : String(node.value);
    case 'Bool': return String(node.value);
    case 'String': return JSON.stringify(node.value);
    case 'Call': return `${node.callee?.name ?? node.callee?.kind ?? '?'}(${(node.args || []).map(describeExpr).join(', ')})`;
    // An int→real promotion is inserted by the checker; the language has no
    // `as` syntax. Rendering it produced `cfg.conductivity > (0 as ?)` in the
    // shipped examples' evidence — a cast the author never wrote, with a type
    // the printer could not even name. The check is named as written, like a
    // unit `Convert` below (both are representations, not part of the claim).
    case 'Cast': return describeExpr(node.expr);
    // A unit conversion is a representation of the same quantity, inserted by
    // the checker. The evidence names the check *as written*, so the conversion
    // is not shown: `cfg.x / cfg.t >= 1.0 km/min` is the check the author wrote
    // and the one that was evaluated. (The conversion itself is visible in the
    // IR, where a reader looking at mechanics would look.)
    case 'Convert': return describeExpr(node.expr);
    case 'Index': return `${describeExpr(node.object)}[${describeExpr(node.index)}]`;
    case 'RecordLit': return `${node.record ?? node.name ?? 'record'}{${(node.fields || []).map((f) => `${f.name}: ${describeExpr(f.expr)}`).join(', ')}}`;
    default: return node.kind;
  }
}

// Kept for symmetry with the old module shape: `describeExpr` is the only
// export anything imports, and `render` above is internal.
void render;
