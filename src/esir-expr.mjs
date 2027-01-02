// Eigenstate — IR types, expressions and statements
//
// ESIR has described a program's *structure* since v0.2: transforms, their
// effects and calls, constraints, searches, spaces, records, profiles. What it
// never carried was the thing a backend actually has to emit — the expressions
// and statements inside a body. So `src/codegen/rust.mjs` walked the
// checker-annotated AST, and "a backend could be written against ESIR alone"
// was false in exactly one place (ESIR-v0.2 §1.9 said so).
//
// This module is that missing layer. Every expression and statement is lowered
// into a small normalized tree:
//
//   { k: 'binary', op: '+', l: {k:'ident', name:'a'}, r: {k:'num', v:1}, t: type }
//
// Two rules make it a *lowering* rather than an AST alias:
//
//   1. Nothing in the output is optional-by-convention. `Ident` in the AST is
//      several different things depending on check-time annotations (a local, an
//      enum variant, `PI`); here they are separate node kinds, decided once.
//      `Call` likewise becomes `call` (a user function) or `builtin`.
//   2. Types are resolved into the node (`t`, `from`/`to`, `lt`/`rt`), because a
//      backend needs them for integer/float literals, `{:?}` vs `{}`, and
//      `.clone()` at call sites. Whoever consumes the IR never asks "what was
//      this annotated with?".
//
// Totality (ESIR v0.2 totality): every kind the parser can produce is either lowered
// or refused *by name* here. A throw means "this lowering does not exist", never
// a silent fallback, and `tests/esir_expr.test.mjs` walks every construct the
// language has to assert that none of them throws.

import { unitToString } from './units.mjs';

function renderDim(dim) {
  if (!dim || dim.size === 0) return '1';
  const s = unitToString(dim);
  return s && s.length ? s : '1';
}

/**
 * A type as the IR carries it.
 *
 * Dimensionality becomes a string (`'L T^-2'`): the IR is data, and a `Map` of
 * base units is not something a backend, a serializer or a test wants to poke
 * at. The Rust type of a dimensioned value is `f64` either way, so nothing is
 * lost to the backend; a checker reading these sees the same units the
 * declaration names.
 */
export function typeToEsir(t) {
  if (!t) return { base: 'void', dimension: '1' };
  if (t.base === 'any') return { base: 'unknown', dimension: 'unknown' };
  if (t.base === 'record') return { base: 'record', name: t.record || t.name };
  if (t.base === 'enum' || t.base === 'enumlit') {
    return { base: 'enum', name: t.enumType, ...(t.layout ? { layout: true } : {}) };
  }
  if (t.base === 'int' || t.base === 'real') {
    return { base: t.base, dimension: t.dim ? renderDim(t.dim) : '1' };
  }
  // A fixed array: the length is part of the type, so a backend can emit
  // `[T; N]` from the IR without consulting the checker or the source.
  if (t.base === 'array') {
    return { base: 'array', elem: typeToEsir(t.elem), size: t.size };
  }
  return { base: t.base };
}

/** Builtins the language provides. Shared with the checker (single list). */
export const BUILTIN_NAMES = new Set([
  'abs', 'min', 'max', 'floor', 'ceil', 'round', 'sqrt', 'pow',
  'sin', 'cos', 'exp', 'log', 'len', 'push', 'print',
]);

/**
 * A lowering context. The only decision it needs help with is "is this callee a
 * builtin or a user function?" — the AST does not record it, and guessing from
 * the name at emission time is exactly the kind of late decision this module
 * exists to remove.
 */
export function makeLowering({ builtins = BUILTIN_NAMES } = {}) {
  // Which service a body belongs to, when it belongs to one. A method body may
  // call a sibling by its bare name (`fn twice(k) { return get(k) }`), and the
  // interpreter resolves that name to the sibling *before* any global function
  // of the same name (src/runtime.mjs `evalCall`). So the lowering resolves it
  // the same way, and `block(stmts, { service })` is how a caller says "these
  // statements are a method body of that service".
  let serviceScope = null;

  function expr(node) {
    if (node === null || node === undefined) return null;
    switch (node.kind) {
      case 'Number':
        return { k: 'num', v: node.value, t: typeToEsir(node._type) };
      case 'String':
        return { k: 'str', v: node.value, t: typeToEsir(node._type) };
      case 'Bool':
        return { k: 'bool', v: node.value, t: typeToEsir(node._type) };
      case 'Ident': {
        // The AST's `Ident` is several things; the IR picks one.
        if (node._type && node._type.base === 'enumlit') return { k: 'enumlit', variant: node.name, t: typeToEsir(node._type) };
        if (node.name === 'PI') return { k: 'const', name: 'PI', t: typeToEsir(node._type) };
        return { k: 'ident', name: node.name, t: typeToEsir(node._type) };
      }
      case 'Convert':
        // Unit conversion (ESIR-v0.2 §1.14). The factor is data, not a
        // decision: the AST already carries it, so a backend multiplies by the
        // same constant the interpreter does and the two cannot disagree about
        // the converted value.
        return {
          k: 'convert',
          e: expr(node.expr),
          factor: node.factor,
          from: node.from || null,
          to: node.to || null,
          t: typeToEsir(node._type),
        };
      case 'Cast':
        // The checker inserts casts to insert numeric promotion; a backend must
        // render them, so they are a node rather than an implicit widening.
        return { k: 'cast', e: expr(node.expr), from: typeToEsir(node.expr && node.expr._type), to: typeToEsir(node._type) };
      case 'Unary':
        return { k: 'unary', op: node.op, e: expr(node.operand), t: typeToEsir(node._type) };
      case 'Binary':
        return {
          k: 'binary',
          op: node.op,
          l: expr(node.left),
          r: expr(node.right),
          // Operand types are kept: `pow` folding and integer-vs-float
          // arithmetic depend on them, and re-deriving them is the backend's
          // whole problem in the first place.
          lt: typeToEsir(node.left && node.left._type),
          rt: typeToEsir(node.right && node.right._type),
          t: typeToEsir(node._type),
        };
      case 'Field':
        return { k: 'field', obj: expr(node.object), name: node.field, t: typeToEsir(node._type) };
      case 'RecordLit':
        return {
          k: 'recordlit',
          name: node.name,
          fields: (node.fields || []).map((f) => ({ name: f.name, e: expr(f.expr) })),
          t: typeToEsir(node._type),
        };
      case 'Call': {
        const callee = node.callee;
        if (callee && callee.kind === 'Field') {
          // A service method call: the IR keeps it distinct from a function
          // call, because it is not one — the native backend refuses the
          // `service` declaration rather than lowering the call.
          const obj = callee.object;
          if (!obj || obj.kind !== 'Ident') {
            throw new Error(`IR: cannot lower a call to '${callee.field}' on something that is not a service name`);
          }
          return {
            k: 'svcmethod',
            service: obj.name,
            method: callee.field,
            args: (node.args || []).map(expr),
            argTypes: (node.args || []).map((a) => typeToEsir(a._type)),
            t: typeToEsir(node._type),
          };
        }
        if (!callee || callee.kind !== 'Ident') {
          throw new Error(`IR: cannot lower a call whose target is '${callee && callee.kind}' — only named functions, builtins and service methods are callable`);
        }
        // A sibling method call: inside `svc.a`'s body, `b(x)` names
        // `svc.b` when that method exists and no parameter shadows it. The
        // interpreter binds siblings into the method's environment and looks
        // there first, so this is the same resolution, made once, in the IR.
        if (serviceScope && serviceScope.methods.has(callee.name) && !serviceScope.params.has(callee.name)) {
          return {
            k: 'svcmethod',
            service: serviceScope.service,
            method: callee.name,
            args: (node.args || []).map(expr),
            argTypes: (node.args || []).map((a) => typeToEsir(a._type)),
            t: typeToEsir(node._type),
          };
        }
        return {
          k: builtins.has(callee.name) ? 'builtin' : 'call',
          name: callee.name,
          args: (node.args || []).map(expr),
          argTypes: (node.args || []).map((a) => typeToEsir(a._type)),
          t: typeToEsir(node._type),
        };
      }
      case 'ArrayLit':
        return {
          k: 'arraylit',
          elems: node.elements.map(expr),
          elemType: typeToEsir(node._type && node._type.elem),
          t: typeToEsir(node._type),
        };
      case 'Range':
        return { k: 'range', lo: expr(node.lo), hi: expr(node.hi), t: typeToEsir(node._type) };
      // `replay log` in expression position: the chain head as an int
      // (docs/ESIR-v0.2.md §1.23).
      case 'Replay':
        return { k: 'replay', store: node.store, value: true, t: typeToEsir(node._type) };
      case 'Index':
        return { k: 'index', obj: expr(node.object), idx: expr(node.index), t: typeToEsir(node._type) };
      default:
        throw new Error(`IR: cannot lower expression kind '${node.kind}'`);
    }
  }

  function stmt(node) {
    switch (node.kind) {
      case 'Let':
        return { k: 'let', name: node.name, t: typeToEsir(node._type), e: expr(node.expr) };
      // `wt` is the type of the storage the statement destroys — the variable's
      // declared type for `=`, the element type for `[...] = ...`. Erasure
      // accounting (src/thermo.mjs) is charged from it in every engine, so the
      // number cannot be an interpreter-only opinion.
      case 'Assign':
        return { k: 'assign', name: node.name, e: expr(node.expr), wt: typeToEsir(node._erasureType ?? node._type) };
      case 'PathAssign': {
        // A path of exactly one index keeps the v0.2 encoding (`indexassign`,
        // documented in ESIR §2.6 and asserted by tests/arrays.test.mjs): every
        // program that existed before field assignment was expressible gets the
        // same IR, digest and lineage key it had. A longer path, or one that
        // names a field, is `pathassign` with the steps in order.
        if (node.steps.length === 1 && node.steps[0].k === 'index') {
          return {
            k: 'indexassign', name: node.name, idx: expr(node.steps[0].expr), e: expr(node.expr),
            wt: typeToEsir(node._erasureType),
          };
        }
        return {
          k: 'pathassign',
          name: node.name,
          // `idx` names the index step; `f` names the field step. Both carry
          // the storage width the write destroys (`wt`), so the two native
          // backends charge the same bits the interpreter charges.
          path: node.steps.map((step) => (step.k === 'index'
            ? { k: 'idx', e: expr(step.expr) }
            : { k: 'f', name: step.name })),
          e: expr(node.expr),
          wt: typeToEsir(node._erasureType),
        };
      }
      case 'ExprStmt':
        return { k: 'expr', e: expr(node.expr) };
      case 'PrintStmt':
        return { k: 'print', e: expr(node.expr), t: typeToEsir(node.expr && node.expr._type) };
      case 'Return':
        return { k: 'return', e: node.expr ? expr(node.expr) : null };
      case 'If':
        return {
          k: 'if',
          test: expr(node.test),
          then: block(node.then),
          else: node.else_ ? block(node.else_) : null,
        };
      case 'While':
        return { k: 'while', test: expr(node.test), body: block(node.body) };
      case 'For': {
        // A range keeps the v0.2 encoding byte for byte. Iterating a fixed array
        // is a new fact — bind one *element*, by value, per iteration — and it is
        // added as fields rather than a new node so no existing digest moves.
        const base = { k: 'for', name: node.name, iter: expr(node.iter), body: block(node.body) };
        if (node.iter._type?.base === 'array') {
          return { ...base, over: 'array', elem: typeToEsir(node.iter._type.elem) };
        }
        return base;
      }
      // A search written inside a function body: a statement that runs a
      // solver when the function runs. It lowers so the IR describes it (and so
      // `check` does not crash on a documented construct); the native backend
      // refuses it by name, because the generated program has no solver.
      case 'Eigenstate':
        return {
          k: 'eigenstate',
          space: node.space,
          mode: node.mode,
          constraints: [...(node.subjectTo || [])],
          strategy: node.strategy ? node.strategy.name : (node.strategyName || 'grid'),
          objectives: ((node.objectives || (node.objective ? [node.objective] : []))).map((o, i) => ({
            dir: o.dir,
            name: o.name || (i === 0 ? 'objective' : `objective_${i + 1}`),
            e: expr(o.expr),
          })),
        };
      // Constructs the native backend refuses by name still have to *lower*, so
      // that ESIR describes the whole language rather than one backend's subset.
      // A store is named, not valued: `replay log` carries the store's name,
      // which is what the backend needs to find the log (docs/ESIR-v0.2.md §1.23).
      case 'Replay':
        return { k: 'replay', store: node.store, value: Boolean(node.asExpr) };
      case 'Admit': case 'Refuse': case 'Observe': case 'Fit': case 'Provide':
        return {
          k: node.kind.toLowerCase(),
          name: node.name,
          ...(node.expr ? { e: expr(node.expr) } : {}),
        };
      case 'race': case 'par':
      case 'Race': case 'Par':
        // Concurrency branches are expressions (`parseConcurrency` pushes
        // `parseExpr` results); the parser produces the lowercase spellings
        // and the checker tolerates the capitalized ones, so both normalize
        // to one IR shape. Both backends lower them as of docs/ESIR-v0.2.md
        // §1.36: a `par` is every branch in source order, a `race` stops
        // between branches at the first that cannot fail.
        return {
          k: node.kind.toLowerCase(),
          branches: (node.branches || []).map((b) => expr(b)),
        };
      default:
        throw new Error(`IR: cannot lower statement kind '${node.kind}'`);
    }
  }

  function block(stmts, scope = null) {
    // Nested blocks (an `if` inside a method) call `block` with no scope and
    // must keep the enclosing one, so this saves and restores rather than
    // setting unconditionally.
    const previous = serviceScope;
    if (scope) {
      serviceScope = {
        service: scope.service,
        methods: new Set(scope.methods || []),
        params: new Set(scope.params || []),
      };
    }
    try {
      return (stmts || []).map(stmt);
    } finally {
      serviceScope = previous;
    }
  }

  /** A constraint body is a list of expressions, not a block. */
  function exprs(list) {
    return (list || []).map(expr);
  }

  return { expr, stmt, block, exprs };
}
