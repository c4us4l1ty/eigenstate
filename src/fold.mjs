// Constant folding, in one place.
//
// A bounds expression, a search limit and a `pow` exponent all have to be
// known at build time, by the solver (which samples the grid), the checker
// (which validates the values) and the IR (which carries the folded numbers so
// a backend does not have to re-fold an AST). This lives in its own module
// because `src/esir.mjs` needs it and `src/solver.mjs` imports `src/esir.mjs`:
// importing the solver from the IR would be a cycle, and a cycle around a const
// (`ESIR_VERSION`) is the kind of bug that shows up as `undefined` in a version
// string three modules away.

/** Fold a compile-time-constant expression to a number, or null if it is not one. */
export function foldConstant(node) {
  if (!node) return null;
  if (node.kind === 'Number') return node.value;
  if (node.kind === 'Unary' && node.op === '-') {
    const v = foldConstant(node.operand);
    return v === null ? null : -v;
  }
  if (node.kind === 'Binary') {
    const l = foldConstant(node.left);
    const r = foldConstant(node.right);
    if (l === null || r === null) return null;
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r === 0 ? null : l / r;
      case '%': return r === 0 ? null : l % r;
      default: return null;
    }
  }
  return null;
}
