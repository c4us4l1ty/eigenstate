// HC4-style inverse propagation for the certified-search subset.
//
// This module deliberately implements a small, explicit expression language:
// numeric constants, configuration variables, unary minus, +, -, *, /, and
// squares.  A predicate is accepted only when both sides of a comparison use
// that language.  Everything else returns null and remains on the existing
// forward-enclosure/box-consistency path.  That boundary is important: an
// inverse rule is a proof obligation, not a heuristic that can be applied to
// an arbitrary AST.
//
// The representation is neutral so the Rust emitter can encode the same tree
// and run the same algorithm.  Intervals are always intersected with the
// current forward enclosure before an inverse rule is applied.  If an inverse
// operation is not defined over the current intervals (for example division by
// an interval containing zero), it returns no narrowing rather than guessing.

import {
  iv, singleton, add, sub, mul, divi, neg, nextDown, nextUp,
  containsZero, overlaps,
} from './interval.mjs';

export const HC4_ROUNDS = 6;

const RELATIONS = new Set(['<', '<=', '>', '>=', '==', '!=']);
const ARITHMETIC = new Set(['+', '-', '*', '/']);

/** Structural equality for parser ASTs, ignoring source positions and types. */
export function sameAstExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameAstExpr(x, b[i]));
  if (a.kind !== b.kind) return false;
  const keys = (o) => Object.keys(o).filter((k) => !k.startsWith('_') && k !== 'pos' && k !== 'line' && k !== 'col');
  const ak = keys(a);
  const bk = keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => bk.includes(k) && sameAstExpr(a[k], b[k]));
}

function valid(a) {
  return a && !Number.isNaN(a.lo) && !Number.isNaN(a.hi) && a.lo <= a.hi;
}

function intersection(a, b) {
  if (!valid(a) || !valid(b)) return null;
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  return lo <= hi ? { lo, hi } : null;
}

// Keep this identical to the square enclosure in certify.mjs.  In particular,
// a square spanning zero has a non-negative lower bound; treating the two
// factors as independent would lose exactly the pruning HC4 is meant to add.
function squareI(a) {
  if (a.lo <= 0 && a.hi >= 0) return iv(0, nextUp(Math.max(a.lo * a.lo, a.hi * a.hi)));
  const lo = Math.min(Math.abs(a.lo), Math.abs(a.hi));
  const hi = Math.max(Math.abs(a.lo), Math.abs(a.hi));
  return iv(nextDown(lo * lo), nextUp(hi * hi));
}

function coordInterval(c) {
  return iv(c.lo, c.hi);
}

function evalNode(nodes, index, box) {
  const n = nodes[index];
  if (!n) return null;
  switch (n.kind) {
    case 'num': return singleton(n.value);
    case 'var': return box[n.index] && (box[n.index].kind === 'real' || box[n.index].kind === 'int')
      ? coordInterval(box[n.index]) : null;
    case 'neg': {
      const a = evalNode(nodes, n.arg, box);
      return a ? neg(a) : null;
    }
    case 'square': {
      const a = evalNode(nodes, n.arg, box);
      return a ? squareI(a) : null;
    }
    case 'add': case 'sub': case 'mul': case 'div': {
      const a = evalNode(nodes, n.left, box);
      const b = evalNode(nodes, n.right, box);
      if (!a || !b) return null;
      if (n.kind === 'add') return add(a, b);
      if (n.kind === 'sub') return sub(a, b);
      if (n.kind === 'mul') return mul(a, b);
      return divi(a, b);
    }
    default: return null;
  }
}

function compareStatus(a, b, op) {
  if (op === '==' || op === '!=') {
    let equal;
    if (a.lo === a.hi && b.lo === b.hi) equal = a.lo === b.lo;
    else if (!overlaps(a, b)) equal = false;
    else equal = null;
    if (op === '!=') return equal === null ? null : !equal;
    return equal;
  }
  const lowerWins = op === '<' || op === '<=';
  const strict = op === '<' || op === '>';
  if (lowerWins) {
    if (strict ? a.hi < b.lo : a.hi <= b.lo) return true;
    if (strict ? b.hi <= a.lo : b.hi < a.lo) return false;
  } else {
    if (strict ? a.lo > b.hi : a.lo >= b.hi) return true;
    if (strict ? b.lo >= a.hi : b.lo > a.hi) return false;
  }
  return null;
}

function narrowCoordinate(c, allowed) {
  if (!valid(allowed)) return c;
  if (c.kind === 'real') {
    const lo = Math.max(c.lo, allowed.lo);
    const hi = Math.min(c.hi, allowed.hi);
    if (Number.isNaN(lo) || Number.isNaN(hi) || lo > hi) return null;
    return { kind: 'real', lo, hi };
  }
  if (c.kind === 'int') {
    if (allowed.lo === Infinity || allowed.hi === -Infinity) return null;
    let lo = c.lo;
    let hi = c.hi;
    if (allowed.lo > c.lo) lo = Math.max(c.lo, Math.ceil(allowed.lo));
    if (allowed.hi < c.hi) hi = Math.min(c.hi, Math.floor(allowed.hi));
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return null;
    return { kind: 'int', lo, hi };
  }
  return c;
}

function sameCoordinate(a, b) {
  return a.kind === b.kind && a.lo === b.lo && a.hi === b.hi;
}

/**
 * Revise one expression node with an allowed output interval.  The return value
 * is false only when the intersection is empty; otherwise true means that the
 * box may still contain a feasible point.
 */
function reviseNode(nodes, index, allowed, box, dims, state) {
  const current = evalNode(nodes, index, box);
  // An invalid intermediate enclosure is unknown, not evidence of emptiness.
  if (!valid(current) || !valid(allowed)) return true;
  const narrowed = intersection(current, allowed);
  if (!narrowed) return false;
  const n = nodes[index];
  switch (n.kind) {
    case 'num':
      return true;
    case 'var': {
      const old = box[n.index];
      const next = narrowCoordinate(old, narrowed);
      if (!next) return false;
      if (!sameCoordinate(old, next)) {
        box[n.index] = next;
        state.changed = true;
        state.revised++;
      }
      return true;
    }
    case 'neg':
      return reviseNode(nodes, n.arg, neg(narrowed), box, dims, state);
    case 'square': {
      if (narrowed.hi < 0) return false;
      const x = evalNode(nodes, n.arg, box);
      if (!valid(x)) return true;
      const loRoot = Math.sqrt(Math.max(0, narrowed.lo));
      const hiRoot = Math.sqrt(Math.max(0, narrowed.hi));
      let allowed;
      if (x.lo >= 0 && narrowed.lo > 0) {
        allowed = iv(nextDown(loRoot), nextUp(hiRoot));
      } else if (x.hi <= 0 && narrowed.lo > 0) {
        allowed = iv(nextDown(-hiRoot), nextUp(-loRoot));
      } else if (x.lo >= 0) {
        allowed = iv(0, nextUp(hiRoot));
      } else if (x.hi <= 0) {
        allowed = iv(nextDown(-hiRoot), 0);
      } else {
        // A sign-changing input has two disjoint inverse branches.  Their
        // interval hull is sound; trying to choose one would be unsound.
        allowed = iv(nextDown(-hiRoot), nextUp(hiRoot));
      }
      return reviseNode(nodes, n.arg, allowed, box, dims, state);
    }
    case 'add': case 'sub': case 'mul': case 'div': {
      const a = evalNode(nodes, n.left, box);
      const b = evalNode(nodes, n.right, box);
      if (!valid(a) || !valid(b)) return true;
      let leftAllowed;
      let rightAllowed;
      if (n.kind === 'add') {
        leftAllowed = sub(narrowed, b);
        rightAllowed = sub(narrowed, a);
      } else if (n.kind === 'sub') {
        leftAllowed = add(narrowed, b);
        rightAllowed = sub(a, narrowed);
      } else if (n.kind === 'mul') {
        // Each inverse direction has its own denominator.  If only one side
        // contains zero, the other direction can still be revised safely.
        leftAllowed = containsZero(b) ? null : divi(narrowed, b);
        rightAllowed = containsZero(a) ? null : divi(narrowed, a);
      } else {
        // z = a / b.  a = z*b needs a nonzero b; b = a/z needs a
        // nonzero z.  Keep the directions independent for the same reason.
        leftAllowed = containsZero(b) ? null : mul(narrowed, b);
        rightAllowed = containsZero(narrowed) ? null : divi(a, narrowed);
      }
      // Use the pre-revision sibling intervals for both targets.  Revising the
      // left side can only shrink it, so the right target remains a superset of
      // every value that can still be feasible.  A null target means that
      // direction is unbounded, not that the box is empty.
      if (leftAllowed && !reviseNode(nodes, n.left, leftAllowed, box, dims, state)) return false;
      if (rightAllowed && !reviseNode(nodes, n.right, rightAllowed, box, dims, state)) return false;
      return true;
    }
    default:
      return true;
  }
}

function revisePredicate(predicate, box, dims, state) {
  const a = evalNode(predicate.nodes, predicate.lhs, box);
  const b = evalNode(predicate.nodes, predicate.rhs, box);
  if (!valid(a) || !valid(b)) return true;
  const status = compareStatus(a, b, predicate.op);
  if (status === false) return false;
  if (status === true || predicate.op === '!=') return true;

  let aAllowed = a;
  let bAllowed = b;
  if (predicate.op === '<' || predicate.op === '<=') {
    // Treat strict inequalities as non-strict here.  Retaining the boundary is
    // conservative; forward refutation still removes it when definitely false.
    const aHi = Math.min(a.hi, b.hi);
    const bLo = Math.max(b.lo, a.lo);
    if (a.lo > aHi || bLo > b.hi) return false;
    aAllowed = { lo: a.lo, hi: aHi };
    bAllowed = { lo: bLo, hi: b.hi };
  } else if (predicate.op === '>' || predicate.op === '>=') {
    const aLo = Math.max(a.lo, b.lo);
    const bHi = Math.min(b.hi, a.hi);
    if (aLo > a.hi || bHi < b.lo) return false;
    aAllowed = { lo: aLo, hi: a.hi };
    bAllowed = { lo: b.lo, hi: bHi };
  } else if (predicate.op === '==') {
    const both = intersection(a, b);
    if (!both) return false;
    aAllowed = both;
    bAllowed = both;
  } else {
    return true;
  }
  return reviseNode(predicate.nodes, predicate.lhs, aAllowed, box, dims, state)
    && reviseNode(predicate.nodes, predicate.rhs, bAllowed, box, dims, state);
}

/**
 * Apply inverse propagation to a box.  `predicates` are neutral trees produced
 * by `encodeAstPredicate`; unsupported predicates are simply absent.  The
 * returned `revised` count is the number of coordinate tightenings, distinct
 * from the existing `narrowed` count of discarded bisection halves.
 */
export function hc4Box(box, predicates, dims, rounds = HC4_ROUNDS) {
  if (!predicates.length || !box.every((c) => c.kind === 'real' || c.kind === 'int')) {
    return { box: box.map((c) => ({ ...c })), revised: 0 };
  }
  const cur = box.map((c) => ({ ...c }));
  let revised = 0;
  for (let round = 0; round < rounds; round++) {
    const state = { changed: false, revised: 0 };
    for (const predicate of predicates) {
      if (!revisePredicate(predicate, cur, dims, state)) return { box: null, revised: revised + state.revised };
    }
    revised += state.revised;
    if (!state.changed) break;
  }
  return { box: cur, revised };
}

function flatten(nodes, tree) {
  if (tree.kind === 'num') {
    nodes.push({ kind: 'num', value: tree.value });
    return nodes.length - 1;
  }
  if (tree.kind === 'var') {
    nodes.push({ kind: 'var', index: tree.index });
    return nodes.length - 1;
  }
  if (tree.kind === 'neg' || tree.kind === 'square') {
    const arg = flatten(nodes, tree.arg);
    nodes.push({ kind: tree.kind, arg });
    return nodes.length - 1;
  }
  const left = flatten(nodes, tree.left);
  const right = flatten(nodes, tree.right);
  nodes.push({ kind: tree.kind, left, right });
  return nodes.length - 1;
}

function encodeAstNode(node, dimIndex, profileValues = null) {
  if (!node) return null;
  switch (node.kind) {
    case 'Number': return { kind: 'num', value: node.value };
    case 'Ident':
      return node.name === 'PI' ? { kind: 'num', value: Math.PI } : null;
    case 'Field': {
      const obj = node.object;
      if (obj?.kind === 'Ident' && obj.name === 'cfg' && dimIndex.has(node.field)) {
        return { kind: 'var', index: dimIndex.get(node.field) };
      }
      // A profile field is a compile-time constant record field, so its value is
      // a number at every point of the search (docs/ESIR-v0.2.md §1.50). Reading
      // it as one is what lets the inverse rules apply to a constraint written in
      // terms of the profile.
      if (obj?.kind === 'Ident' && obj.name === 'profile' && profileValues && profileValues.has(node.field)) {
        const v = profileValues.get(node.field);
        if (typeof v === 'number') return { kind: 'num', value: v };
      }
      return null;
    }
    case 'Cast': return encodeAstNode(node.expr, dimIndex, profileValues);
    case 'Unary': {
      if (node.op !== '-') return null;
      const arg = encodeAstNode(node.operand, dimIndex, profileValues);
      return arg ? { kind: 'neg', arg } : null;
    }
    case 'Binary': {
      if (!ARITHMETIC.has(node.op)) return null;
      const left = encodeAstNode(node.left, dimIndex, profileValues);
      const right = encodeAstNode(node.right, dimIndex, profileValues);
      if (!left || !right) return null;
      if (node.op === '*' && sameAstExpr(node.left, node.right)) return { kind: 'square', arg: left };
      return { kind: { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div' }[node.op], left, right };
    }
    default: return null;
  }
}

/** Encode one parser-AST comparison, or return null when HC4 does not support it. */
export function encodeAstPredicate(node, dims, profileValues = null) {
  if (!node || node.kind !== 'Binary' || !RELATIONS.has(node.op)) return null;
  const dimIndex = new Map(dims.map((d, i) => [d.name, i]));
  const lhs = encodeAstNode(node.left, dimIndex, profileValues);
  const rhs = encodeAstNode(node.right, dimIndex, profileValues);
  if (!lhs || !rhs) return null;
  const nodes = [];
  const l = flatten(nodes, lhs);
  const r = flatten(nodes, rhs);
  return { nodes, lhs: l, rhs: r, op: node.op };
}
