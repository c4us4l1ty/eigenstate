// The HC4 neutral expression language, shared by both compiled backends.
//
// `src/hc4.mjs` owns the *algorithm* and the AST-level encoding; this module is
// the IR-level encoding both emitters consume: a predicate is flattened into a
// post-order node table (`nodes[lhs]`, `nodes[rhs]` are the roots of the two
// sides) so a backend can encode the same tree in its own syntax and run the
// same revision algorithm over it. The table is emitted as data — not as
// generated control flow — because the algorithm has to be *the same* program in
// every engine, and two hand-written traversals of the same AST would drift.
//
// It lives here because there are two backends now: `rust.mjs` emitted it into
// `EigHc4Node` variants since §1.13's constraint pass, and `c_certify.mjs`
// emits the same table as a C struct array since §1.43. A second copy of the
// encoding rules would be a second answer to "which predicates have an inverse
// rule", which is exactly the kind of divergence this repository keeps finding.

export const HC4_RELATION_OPCODE = { '<': 0, '<=': 1, '>': 2, '>=': 3, '==': 4, '!=': 5 };

const HC4_ARITHMETIC = new Set(['+', '-', '*', '/']);

/** Structural equality over IR expressions, ignoring types and check text. */
export function sameIrExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameIrExpr(x, b[i]));
  const keysA = Object.keys(a).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  const keysB = Object.keys(b).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => keysB.includes(k) && sameIrExpr(a[k], b[k]));
}

export function encodeHc4IrNode(node, dimIndex, profileValues = null) {
  if (!node) return null;
  switch (node.k) {
    case 'num': return { kind: 'num', value: Number(node.v) };
    case 'const': return node.name === 'PI' ? { kind: 'num', value: Math.PI } : null;
    case 'field': {
      if (node.obj?.k === 'ident' && node.obj.name === 'cfg' && dimIndex.has(node.name)) {
        return { kind: 'var', index: dimIndex.get(node.name) };
      }
      // A profile field is a compile-time constant record field, so its value is
      // a number at every point of the search (docs/ESIR-v0.2.md §1.50) — the
      // same rule the reference encoder applies, which is what keeps the two
      // encoders' answers the same (tests/hc4_encoders.test.mjs).
      if (node.obj?.k === 'ident' && node.obj.name === 'profile' && profileValues && profileValues.has(node.name)) {
        const v = profileValues.get(node.name);
        if (typeof v === 'number') return { kind: 'num', value: v };
      }
      return null;
    }
    case 'cast': return encodeHc4IrNode(node.e, dimIndex, profileValues);
    case 'unary': {
      if (node.op !== '-') return null;
      const arg = encodeHc4IrNode(node.e, dimIndex, profileValues);
      return arg ? { kind: 'neg', arg } : null;
    }
    case 'binary': {
      if (!HC4_ARITHMETIC.has(node.op)) return null;
      const left = encodeHc4IrNode(node.l, dimIndex, profileValues);
      const right = encodeHc4IrNode(node.r, dimIndex, profileValues);
      if (!left || !right) return null;
      if (node.op === '*' && sameIrExpr(node.l, node.r)) return { kind: 'square', arg: left };
      return { kind: { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div' }[node.op], left, right };
    }
    default: return null;
  }
}

/** Flatten one side into the post-order table; returns its root index. */
export function flattenHc4Tree(nodes, tree) {
  if (tree.kind === 'num') {
    nodes.push({ kind: 'num', value: tree.value });
    return nodes.length - 1;
  }
  if (tree.kind === 'var') {
    nodes.push({ kind: 'var', index: tree.index });
    return nodes.length - 1;
  }
  if (tree.kind === 'neg' || tree.kind === 'square') {
    const arg = flattenHc4Tree(nodes, tree.arg);
    nodes.push({ kind: tree.kind, arg });
    return nodes.length - 1;
  }
  const left = flattenHc4Tree(nodes, tree.left);
  const right = flattenHc4Tree(nodes, tree.right);
  nodes.push({ kind: tree.kind, left, right });
  return nodes.length - 1;
}

/** A predicate as `{ nodes, lhs, rhs, op }`, or null when it has no inverse rule. */
export function encodeHc4IrPredicate(node, dimIndex, profileValues = null) {
  if (!node || node.k !== 'binary' || !(node.op in HC4_RELATION_OPCODE)) return null;
  const lhs = encodeHc4IrNode(node.l, dimIndex, profileValues);
  const rhs = encodeHc4IrNode(node.r, dimIndex, profileValues);
  if (!lhs || !rhs) return null;
  const nodes = [];
  const l = flattenHc4Tree(nodes, lhs);
  const r = flattenHc4Tree(nodes, rhs);
  return { nodes, lhs: l, rhs: r, op: node.op };
}

/** Every predicate of a search's constraints that the HC4 subset can carry. */
export function collectHc4IrPredicates(decl, constraints, dimIndex, profileValues = null) {
  const out = [];
  decl.constraints.forEach((cname, ci) => {
    const c = constraints.get(cname);
    if (!c) return;
    c.predicates.forEach((predicate, k) => {
      const encoded = encodeHc4IrPredicate(predicate, dimIndex, profileValues);
      if (encoded) out.push({ ...encoded, ci, k });
    });
  });
  return out;
}
