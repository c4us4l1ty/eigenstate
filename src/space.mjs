// Eigenstate — Space/strategy validation shared by the checker and the solver.
//
// ARCHITECTURE-v1 §5 named the layering violation this module removes: the
// checker imported `certifyBlocker` and `DEFAULT_CERTIFY_BUDGET` from
// `src/certify.mjs` (the search engine), reaching upward for what is really
// *declared-space validation* — "can this objective/constraint expression be
// enclosed over this space's box, and what box budget applies when the author
// names none?" That question belongs below both the checker and the solver,
// so it lives here, imports nothing, and is consumed by `src/check.mjs`
// (refuse an unenclosable `certify` at check time), `src/certify.mjs` (the
// branch-and-bound that honours the same budget) and `src/solver.mjs`
// (strategy decoding). `tests/layering.test.mjs` fails if an upward edge
// back into the engines reappears.

/**
 * How many boxes a certified search may create before it stops and reports the
 * gap it has proven so far. A fixed default keeps `strategy certify 0.01` a
 * two-word promise; the optional budget clause is how a caller buys more.
 */
export const DEFAULT_CERTIFY_BUDGET = 20000;

// Interval-evaluable builtins. Anything absent is refused by name, so the
// refusal lists what the language has that this search cannot see through.
const INTERVAL_BUILTINS = new Set(['abs', 'min', 'max', 'sqrt', 'pow', 'exp', 'log', 'sin', 'cos']);

export const ARITHMETIC = new Set(['+', '-', '*', '/']);
export const COMPARISON = new Set(['<', '<=', '>', '>=']);

// ---------------------------------------------------------------------------
// Static analysis: can this expression be enclosed at all?
// ---------------------------------------------------------------------------

/**
 * Returns null when `node` can be enclosed, or a human-readable reason when it
 * cannot. The checker calls this to refuse a `certify` search at check time —
 * before any search runs — so a program never discovers mid-search that the
 * guarantee it asked for was never on offer.
 */
export function certifyBlocker(node, ctx = {}) {
  if (!node) return 'empty expression';
  switch (node.kind) {
    case 'Number': case 'Bool': case 'String':
      return null;
    case 'Ident': {
      if (node.name === 'PI' || node.name === 'true' || node.name === 'false') return null;
      if (ctx.variables && ctx.variables.has(node.name)) return null;
      if (ctx.enumLiterals && ctx.enumLiterals.has(node.name)) return null;
      if (ctx.constants && ctx.constants.has(node.name)) return null;
      return `identifier '${node.name}' is not a dimension, constant or profile field`;
    }
    case 'Cast':
      return certifyBlocker(node.expr, ctx);
    case 'Convert':
      // A unit conversion is a constant factor, so an enclosure survives it
      // exactly: the interval is scaled outward.
      return certifyBlocker(node.expr, ctx);
    case 'Field': {
      const obj = node.object;
      if (obj && obj.kind === 'Ident' && obj.name === 'profile') {
        // `profile.<field>` is a constant for the run.
        if (ctx.profileFields && !ctx.profileFields.has(node.field)) {
          return `profile field '${node.field}' is not declared`;
        }
        return null;
      }
      if (obj && obj.kind === 'Ident' && obj.name === 'cfg') {
        // `cfg.<dim>` is a coordinate of the box, which is exactly what the
        // enclosure is over.
        if (ctx.dims && !ctx.dims.has(node.field)) {
          return `dimension '${node.field}' is not declared in this space`;
        }
        return null;
      }
      return `field access '.${node.field}' is not an interval-evaluable expression`;
    }
    case 'Unary': {
      if (node.op !== '-' && node.op !== '!') return `unary operator '${node.op}' is not supported`;
      return certifyBlocker(node.operand, ctx);
    }
    case 'Binary': {
      const op = node.op;
      if (!ARITHMETIC.has(op) && !COMPARISON.has(op) &&
          op !== '==' && op !== '!=' && op !== '&&' && op !== '||') {
        return `operator '${op}' is not interval-evaluable`;
      }
      return certifyBlocker(node.left, ctx) || certifyBlocker(node.right, ctx);
    }
    case 'Call': {
      const callee = node.callee;
      if (!callee || callee.kind !== 'Ident') return 'indirect calls are not interval-evaluable';
      const name = callee.name;
      if (!INTERVAL_BUILTINS.has(name)) {
        if (ctx.functions && ctx.functions.has(name)) {
          return `call to '${name}' — a user function has no interval form, so the search could not see through it`;
        }
        return `call to '${name}' is not an interval-evaluable builtin`;
      }
      if (name === 'pow' && !(node.args[1] && node.args[1].kind === 'Number')) {
        return "pow in a certified search needs a literal integer exponent, e.g. pow(x, 2)";
      }
      for (const a of node.args) {
        const r = certifyBlocker(a, ctx);
        if (r) return r;
      }
      return null;
    }
    case 'RecordLit':
      return 'record construction has no interval form';
    case 'Index':
      return 'indexing has no interval form';
    case 'Range':
      return 'a range has no interval form';
    default:
      return `expression kind '${node.kind}' is not interval-evaluable`;
  }
}
