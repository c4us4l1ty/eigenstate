// Eigenstate — Runtime
// Evaluator, services (dependency injection), contracts, structured
// concurrency, and the state model. The canonical reference for Eigenstate
// execution semantics.

import { contractMessage } from './contract.mjs';
import { intArithmeticMessage, intModuloMessage } from './int-range.mjs';
import { indexBoundsMessage } from './array-bounds.mjs';
import { bitsForType } from './thermo.mjs';
import { headAsInt } from './store.mjs';
import { NodeMemo } from './node-memo.mjs';

// ---------------------------------------------------------------------------
// Printed form of a value
//
// `print` is observable output, so it is part of execution semantics. The
// interpreter previously used JavaScript's String(number), which disagrees
// with Rust's `Display` for f64 in exactly the cases that survive a
// round-trip check: exponent thresholds (JS prints 1e+21, Rust prints
// 1000000000000000000000; JS prints 1e-7, Rust prints 0.0000001), signed
// zero, and infinity (JS "Infinity", Rust "inf").
//
// formatNumber reimplements Rust's `Display` for f64: the shortest string
// that round-trips, written positionally (never exponential), with "-0",
// "inf", "-inf" and "NaN". Both engines now print identical finite values.
// ---------------------------------------------------------------------------

export function formatNumber(x) {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const neg = x < 0;
  // toExponential() with no argument yields the shortest round-trip digits.
  const [mant, expStr] = Math.abs(x).toExponential().split('e');
  const digits = mant.replace('.', '');
  const exp = Number(expStr);
  let out;
  if (exp >= 0) {
    out = digits.length <= exp + 1
      ? digits + '0'.repeat(exp + 1 - digits.length)
      : `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
  } else {
    out = `0.${'0'.repeat(-exp - 1)}${digits}`;
  }
  return neg ? `-${out}` : out;
}

/**
 * The one text form, recursively (docs/ESIR-v0.2.md §1.26, §1.27).
 *
 * An array is `[a, b, c]` and a record is `{ f: v, g: w }`, each element rendered
 * by these same rules; scalars are as themselves. The record's field order is
 * the value's own key order, which the checker makes declaration order by
 * canonicalising every record literal, so this does not have to carry type
 * information around (and cannot: the interpreter's values are plain objects).
 * There is no type name in the text — a name only some engines could print is
 * exactly the kind of divergence this contract exists to prevent.
 */
export function formatValue(v) {
  if (typeof v === 'number') return formatNumber(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return `[${v.map(formatValue).join(', ')}]`;
  if (v !== null && typeof v === 'object') {
    const parts = Object.keys(v).map((k) => `${k}: ${formatValue(v[k])}`);
    // A record with no fields prints `{}`, not `{  }`: the emitters write the
    // braces and then the fields, and there is nothing between them.
    return parts.length === 0 ? '{}' : `{ ${parts.join(', ')} }`;
  }
  return String(v);
}

/**
 * Aggregates are values, not references — all the way down.
 *
 * A compiled engine copies a `[T; N]` and a `struct` on assignment, on argument
 * passing, on return, and on element write, because both are plain values in
 * Rust and C. The interpreter has to as well, or a write *through* a copy would
 * be visible through the original: `let b = a; b[0].f = 1` must leave `a[0].f`
 * alone.
 *
 * The copy is recursive because an element can itself be an aggregate (a record
 * holding an array, an array of arrays). Scalars return immediately, so an
 * array of numbers costs the same single pass it always did; the recursion only
 * does work where there is real structure to duplicate. That is also why this
 * cannot be `structuredClone`: records are plain objects produced by the
 * interpreter, and this must stay callable on a value the language made.
 */
export function copyValue(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i += 1) out[i] = copyValue(v[i]);
    return out;
  }
  const out = {};
  for (const key of Object.keys(v)) out[key] = copyValue(v[key]);
  return out;
}

/** One bounds rule, shared by reads and writes, with the same message shape. */
function checkIndex(array, idx, length) {
  if (!Array.isArray(array)) {
    throw new RuntimeError(`indexing requires an array, got ${typeof array === 'number' ? 'a number' : typeof array}`);
  }
  if (typeof idx !== 'number' || !Number.isInteger(idx)) {
    throw new RuntimeError(`array index must be an integer, got ${formatValue(idx)}`);
  }
  if (idx < 0 || idx >= length) {
    // The one sentence every engine prints for this (src/array-bounds.mjs,
    // docs/ESIR-v0.2.md §1.33): it was a panic in Rust and nothing at all — a
    // read past the struct — in C.
    throw new RuntimeError(indexBoundsMessage(idx, length));
  }
}

export class RuntimeError extends Error {
  constructor(msg, pos) { super(msg); this.pos = pos; this.name = 'RuntimeError'; }
}

export class ContractError extends Error {
  constructor(msg) { super(msg); this.name = 'ContractError'; }
}

// ---------------------------------------------------------------------------
// Services — Blood-style replaceable dependencies
// A function declares services it needs; tests provide a fake.
// ---------------------------------------------------------------------------

export class ServiceRegistry {
  constructor() { this.services = new Map(); }
  register(name, impl) { this.services.set(name, impl); }
  provide(name, impl) { this.services.set(name, impl); }
  has(name) { return this.services.has(name); }
  get(name) {
    if (!this.services.has(name)) {
      throw new RuntimeError(`Service '${name}' not provided`);
    }
    return this.services.get(name);
  }
}

// ---------------------------------------------------------------------------
// Truthiness
// ---------------------------------------------------------------------------

export function truthy(v) {
  return v !== false && v !== null && v !== undefined && v !== 0 && v !== '';
}

// ---------------------------------------------------------------------------
// Expression evaluator (async — function calls return Promises)
// ---------------------------------------------------------------------------

/**
 * I2 slice 2: the node-level memo sits in front of the evaluator, not inside it.
 *
 * A hit returns before the node counter below, which is exactly the semantics
 * the counter documents — a hit is work that did not happen. The memo is inert
 * outside a search (`rt.nodeMemo.active` is false), so ordinary evaluation pays
 * one boolean read per node and nothing else.
 */
export async function evalExpr(node, env, services, rt) {
  const memo = rt && rt.nodeMemo;
  if (memo && memo.active && env && env.cfg && node && node.kind && memo.tracking(node)) {
    const cached = memo.get(node, env.cfg);
    if (cached !== undefined) return cached;
    const value = await evalExprNode(node, env, services, rt);
    memo.set(node, env.cfg, value);
    return value;
  }
  return evalExprNode(node, env, services, rt);
}

async function evalExprNode(node, env, services, rt) {
  // Optional I2 measurement hook. This is deliberately a counter, not a
  // second evaluator: every actual expression evaluation is observed exactly
  // once, including nested subexpressions and calls. Cache hits never reach
  // this function, so they correctly contribute zero newly evaluated nodes.
  if (rt && rt.evaluationStats) {
    const stats = rt.evaluationStats;
    stats.nodes += 1;
    // Solver evaluation phases use async-local context so overlapping async
    // evaluations cannot overwrite one another's category. The stats field is
    // retained as a fallback for direct embedders that drive evalExpr alone.
    const category = rt.evaluationContext?.getStore() || stats.category || 'other';
    stats[category] = (stats[category] || 0) + 1;
  }
  switch (node.kind) {
    case 'Number': return node.value;
    case 'String': return node.value;
    case 'Bool': return node.value;
    case 'Ident': {
      if (node.name === 'true') return true;
      if (node.name === 'false') return false;
      if (node.name === 'PI') return Math.PI;
      if (env && node.name in env) return env[node.name];
      // Enum variants are literals: `cfg.kind == fast` and
      // `if solver == analytic` denote the variant's name. Registering them
      // on the runtime (program.mjs collects them from every space) makes
      // them usable inside ordinary function bodies, not just constraints.
      if (rt && rt.enumLiterals && rt.enumLiterals.has(node.name)) return node.name;
      // A registered service is a value: `db.get(3)` resolves `db` to the
      // service's method table. This is the only way a service call reaches its
      // implementation, so without it `service` declarations were checked and
      // registered but unreachable ("Unbound identifier 'db'"). Capability
      // gating around the call is *not* implemented — `scope`/`capability` are
      // recorded, not enforced (docs/ESIR-v0.2.md §3) — so a service call here
      // is ungated, and the docs say so.
      if (services && services.has(node.name)) return services.get(node.name);
      throw new RuntimeError(`Unbound identifier '${node.name}'`);
    }
    case 'Convert':
      // A unit conversion the checker inserted (`src/check.mjs`). The factor is
      // a compile-time constant, so this is one multiplication — the same one
      // the native backend performs, which is why the two engines cannot
      // disagree about the converted value.
      return Number(await evalExpr(node.expr, env, services, rt)) * node.factor;
    case 'Cast':
      // Checker-inserted numeric promotion (int -> real). Also the runtime
      // home for dimension adoption no-ops: dimensions are compile-time only.
      return Number(await evalExpr(node.expr, env, services, rt));
    case 'RecordLit': {
      const out = {};
      for (const f of node.fields) {
        out[f.name] = await evalExpr(f.expr, env, services, rt);
      }
      return out;
    }
    case 'ArrayLit': {
      const out = [];
      for (const e of node.elements) out.push(await evalExpr(e, env, services, rt));
      return out;
    }
    case 'Binary': return await evalBinary(node, env, services, rt);
    case 'Unary': {
      const v = await evalExpr(node.operand, env, services, rt);
      if (node.op !== '-') return !v;
      // Integer negation of zero is +0 (see the arithmetic note above).
      return (node._type?.base === 'int' && v === 0) ? 0 : -v;
    }
    case 'Field': {
      const obj = await evalExpr(node.object, env, services, rt);
      if (obj === null || obj === undefined) {
        throw new RuntimeError(`Cannot access field '${node.field}' on null`);
      }
      return obj[node.field];
    }
    case 'Index': {
      const obj = await evalExpr(node.object, env, services, rt);
      const idx = await evalExpr(node.index, env, services, rt);
      checkIndex(obj, idx, Array.isArray(obj) ? obj.length : 0);
      // A fixed array holds a fixed number of elements; the declared length is
      // the type's, and the runtime value always has it (the checker inserts
      // no resizing), so the value's own length is the right bound.
      return obj[idx];
    }
    case 'Call': return await evalCall(node, env, services, rt);
    case 'Range': {
      const lo = await evalExpr(node.lo, env, services, rt);
      const hi = await evalExpr(node.hi, env, services, rt);
      const out = [];
      const step = 1;
      if (lo <= hi) {
        for (let i = lo; i <= hi; i += step) out.push(i);
      } else {
        for (let i = lo; i >= hi; i -= step) out.push(i);
      }
      return out;
    }
    default:
      // `replay <store>` in expression position: the chain head as an int
      // (docs/SYNTAX-v0.2.md §4.10). The statement form below uses the same
      // handler, so the two spellings cannot disagree about the chain — and the
      // *effect* is recorded here as well as there. It was not, for a while: the
      // IR derives `replay` for the expression kind (`src/effects.mjs`'s
      // EXPRESSION_EFFECT) and the trace only recorded the statement, so
      // `print replay log` performed an effect that the run did not report. A
      // derived effect the engine performs but does not observe is exactly the
      // asymmetry the sweep exists to find, and it did not: the sweep checked
      // observed ⊆ derived. The coverage half of F6 (docs/ESIR-v0.2.md §1.37)
      // asked the converse question and the answer was this line.
      if (node.kind === 'Replay') {
        rt.recordEffect('replay');
        return rt.replay(node, env, services);
      }
      throw new RuntimeError(`Cannot evaluate node kind '${node.kind}'`);
  }
}

// Structural value equality for `==` / `!=`: records (plain objects) and
// arrays (plain JS arrays) compare fieldwise/elementwise, as the Rust
// backend's derived `PartialEq` and the C backend's generated helpers do.
// Plain `==` here was reference equality, so two equal-valued records or
// arrays compared unequal in the interpreter while both native backends
// said equal — a divergence the records parity tests surfaced. Scalars
// keep JS `===` semantics (so NaN is unequal and -0 equals 0, matching
// f64 `PartialEq` in both native backends).
function valuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && valuesEqual(a[k], b[k]));
  }
  return false;
}

async function evalBinary(node, env, services, rt) {
  if (node.op === '&&') {
    return truthy(await evalExpr(node.left, env, services, rt)) &&
           truthy(await evalExpr(node.right, env, services, rt));
  }
  if (node.op === '||') {
    return truthy(await evalExpr(node.left, env, services, rt)) ||
           truthy(await evalExpr(node.right, env, services, rt));
  }
  const l = await evalExpr(node.left, env, services, rt);
  const r = await evalExpr(node.right, env, services, rt);
  // JavaScript has a signed zero; i64 does not. `-((0 % 7))` is -0 in JS and
  // 0 in Rust, which made the engines print different digits for the same
  // integer result. Integer-typed results are canonicalized so that zero is
  // +0; real results keep the sign (both engines print "-0" for -0.0).
  // An `int` is an integer in ±(2^53 - 1) (§1.31), and `+`/`-`/`*` can leave
  // that range: the interpreter's answer was a double past it — a value the
  // type does not have — Rust's was a panic, and C's a wrap, so the same
  // program was three programs (docs/ESIR-v0.2.md §1.32, src/int-range.mjs).
  // `%` cannot leave it — the remainder of two ints is no larger than the
  // divisor, which is an int — so it keeps the plain canonicalisation.
  const canon = (v) => (node._type?.base === 'int' && v === 0 ? 0 : v);
  const checked = (v, op) => {
    if (node._type?.base === 'int' && (v > 9007199254740991 || v < -9007199254740991)) {
      throw new RuntimeError(intArithmeticMessage(op));
    }
    return canon(v);
  };
  switch (node.op) {
    case '+': return checked(l + r, '+');
    case '-': return checked(l - r, '-');
    case '*': return checked(l * r, '*');
    case '/': return l / r;
    case '%':
      if (r === 0) throw new RuntimeError(intModuloMessage());
      return canon(l % r);
    case '==': return valuesEqual(l, r);
    case '!=': return !valuesEqual(l, r);
    case '<': return l < r;
    case '>': return l > r;
    case '<=': return l <= r;
    case '>=': return l >= r;
    default: throw new RuntimeError(`Unknown operator '${node.op}'`);
  }
}

/**
 * Refuse a gated service call (ESIR-v0.2 §1.10).
 *
 * `capability` declarations are the program's root authority; a function's
 * `requires [..]` list narrows it. The checker refuses a gated call from a body
 * that does not hold the capability, and this is the same refusal at runtime,
 * so a caller that skips `checkProgram` cannot reach a service the checker
 * would have refused.
 */
function checkCapabilityGate(fn, rt) {
  const required = fn && (fn.__serviceRequires
    || (Array.isArray(fn.__capabilities) ? fn.__capabilities : null));
  if (!required || required.length === 0) return;
  const held = rt ? rt.heldCapabilities() : null;
  for (const name of required) {
    if (!held || !held.has(name)) {
      const what = fn.__serviceRequires ? `service '${fn.__serviceName}'` : `function '${fn.__esName}'`;
      throw new RuntimeError(
        `${what} requires capability '${name}', which is not held here; `
        + `declare 'capability ${name}' and do not narrow the enclosing 'requires' list`,
      );
    }
  }
}

async function evalCall(node, env, services, rt) {
  let fn;
  if (node.callee.kind === 'Ident') {
    // A service method calling a sibling resolves through the environment
    // (makeDefaultService binds siblings there). Siblings are plain JS
    // functions, not Eigenstate Fn wrappers, so they are applied directly
    // rather than through callFn.
    const local = env && env[node.callee.name];
    if (typeof local === 'function' && local.__serviceMethod) {
      const args = await Promise.all(node.args.map((a) => evalExpr(a, env, services, rt)));
      checkCapabilityGate(local, rt);
      return await local.apply(null, args);
    }
    fn = rt.lookupFn(node.callee.name);
    if (!fn) throw new RuntimeError(`Unknown function '${node.callee.name}'`);
  } else if (node.callee.kind === 'Field') {
    const obj = await evalExpr(node.callee.object, env, services, rt);
    fn = obj[node.callee.field];
    if (typeof fn !== 'function') {
      throw new RuntimeError(`'${node.callee.field}' is not callable`);
    }
    const args = await Promise.all(node.args.map((a) => evalExpr(a, env, services, rt)));
    checkCapabilityGate(fn, rt);
    return fn.apply(obj, args);
  } else {
    throw new RuntimeError('Invalid call target');
  }
  const args = (await Promise.all(node.args.map((a) => evalExpr(a, env, services, rt)))).map(copyValue);
  checkCapabilityGate(fn, rt);
  return await rt.callFn(fn, args, env, services);
}

// ---------------------------------------------------------------------------
// Statement evaluator
// ---------------------------------------------------------------------------

// A thrown "return" signal.
export class ReturnSignal {
  constructor(value) { this.value = value; }
}

export async function evalStmt(node, env, services, rt) {
  switch (node.kind) {
    case 'Let': {
      // A `let` inside a loop body runs again on the same storage, so it
      // destroys whatever the previous iteration bound. The rule is syntactic
      // (loop depth), not dynamic (has this name been bound before): an emitted
      // binary can implement the former at every site and cannot implement the
      // latter without a guard on every binding, and two engines that disagree
      // about this number are worse than one that reports less.
      const value = copyValue(await evalExpr(node.expr, env, services, rt));
      if (rt.thermo.loopDepth > 0) rt.recordRebind(node, 'loop_let');
      env[node.name] = value;
      return null;
    }
    case 'Assign': {
      const value = copyValue(await evalExpr(node.expr, env, services, rt));
      rt.recordRebind(node);
      env[node.name] = value;
      return null;
    }
    case 'PathAssign': {
      // Evaluate every index in path order, then the value — the same order the
      // compiled backends use, where all of it happens before the first mutable
      // borrow so an index may read the array being written (`a[0] = a[1] + 1`).
      const indices = [];
      for (const step of node.steps) {
        if (step.k === 'index') indices.push(await evalExpr(step.expr, env, services, rt));
      }
      const assigned = copyValue(await evalExpr(node.expr, env, services, rt));
      let container = env[node.name];
      let next = 0;
      for (let i = 0; i < node.steps.length; i += 1) {
        const step = node.steps[i];
        const lastStep = i === node.steps.length - 1;
        if (step.k === 'index') {
          const idx = indices[next];
          next += 1;
          checkIndex(container, idx, Array.isArray(container) ? container.length : 0);
          if (lastStep) container[idx] = assigned;
          else container = container[idx];
        } else {
          if (container === null || typeof container !== 'object' || Array.isArray(container)) {
            throw new RuntimeError(`field '${step.name}' on ${formatValue(container)}; field assignment needs a record`);
          }
          if (lastStep) container[step.name] = assigned;
          else container = container[step.name];
        }
      }
      // Writing through a path destroys whatever the path names: a field, or an
      // element when the path ends at an index.
      const last = node.steps[node.steps.length - 1];
      rt.recordRebind(node, last && last.k === 'field' ? 'field' : 'element');
      return null;
    }
    case 'ExprStmt':
      return await evalExpr(node.expr, env, services, rt);

    case 'PrintStmt':
      rt.recordEffect('print');
      console.log(formatValue(await evalExpr(node.expr, env, services, rt)));
      return null;

    case 'Return':
      throw new ReturnSignal(node.expr !== null ? copyValue(await evalExpr(node.expr, env, services, rt)) : null);

    case 'If': {
      const test = truthy(await evalExpr(node.test, env, services, rt));
      if (test) {
        for (const s of node.then) await evalStmt(s, env, services, rt);
      } else if (node.else_) {
        for (const s of node.else_) await evalStmt(s, env, services, rt);
      }
      return null;
    }

    case 'For': {
      // The sequence is taken once, before the first iteration, and iterated as
      // a value: an array `for` walks a copy, so a body that writes to the array
      // changes the array and not the walk (the emitted engines copy the same
      // way — without this the interpreter printed the *new* element where both
      // binaries printed the old one). A range is already materialised from
      // bounds evaluated once, which is the same rule.
      const iter = copyValue(await evalExpr(node.iter, env, services, rt));
      for (const item of iter) {
        // A `for x in xs` binds an element by value: the element is a copy, so a
        // write to `x` in the body cannot reach the array it came from. Range
        // iteration binds an int, for which the copy is the identity.
        env[node.name] = copyValue(item);
        rt.thermo.loopDepth += 1;
        try {
          for (const s of node.body) await evalStmt(s, env, services, rt);
        } finally {
          rt.thermo.loopDepth -= 1;
        }
      }
      return null;
    }

    case 'While': {
      while (truthy(await evalExpr(node.test, env, services, rt))) {
        rt.thermo.loopDepth += 1;
        try {
          for (const s of node.body) await evalStmt(s, env, services, rt);
        } finally {
          rt.thermo.loopDepth -= 1;
        }
      }
      return null;
    }

    case 'race':
    case 'Race':
      rt.recordEffect('race');
      // The parser produces the lowercase spellings; the capitalized ones are
      // checker tolerance. These cases only ever fired for hand-built ASTs
      // until the support-matrix work caught the casing drift — a checker-
      // admitted race/par statement used to crash here as "Cannot execute
      // statement kind 'race'" while every backend refused it by name.
      return await runRace(node.branches, env, services, rt);

    case 'par':
    case 'Par':
      rt.recordEffect('par');
      return await runPar(node.branches, env, services, rt);

    case 'Provide':
      rt.recordEffect('provide');
      return null;

    case 'Admit':
      rt.recordEffect('admit');
      return await rt.admit(node, env, services);

    case 'Refuse':
      rt.recordEffect('refuse');
      return await rt.refuse(node, env, services);

    case 'Observe':
      rt.recordEffect('observe');
      return await rt.observe(node, env, services);

    case 'Fit':
      rt.recordEffect('fit');
      return await rt.fit(node, env, services);

    case 'Replay':
      rt.recordEffect('replay');
      return await rt.replay(node, env, services);

    case 'Scope':
      // The `scope` effect is recorded inside `runScope`, which both entry
      // points (a declaration run by src/program.mjs and a statement here) share.
      return await rt.runScope(node, env, services);

    case 'Eigenstate':
      // A search statement is refused by the checker (no engine runs one, and
      // it has no value). Returning `null` here — which this did — silently
      // skipped a search the author wrote. The throw is what an unchecked run
      // gets instead of silence.
      throw new RuntimeError('a search statement is not executed by any engine; declare the eigenstate search at top level');

    default:
      throw new RuntimeError(`Cannot execute statement kind '${node.kind}'`);
  }
}

// ---------------------------------------------------------------------------
// Structured concurrency — race / par
// ---------------------------------------------------------------------------

/**
 * A branch *succeeds* when it evaluated to a value that is neither `false` nor
 * nothing. This is the whole success rule for `race`, and it is stated here
 * rather than left to JavaScript truthiness: `0` and `""` succeed (they are
 * values), `false` and a void call do not.
 */
function branchSucceeded(v) {
  return v !== undefined && v !== null && v !== false;
}

/**
 * `race { A B C }` (docs/SYNTAX-v0.2.md §4.12, docs/ESIR-v0.2.md §1.36):
 * evaluate the branches **in source order, to completion**, and stop at the
 * first one that succeeds. There is no preemption — `race` decides *between*
 * branches, never inside one — which is why the loop below is a scan and not a
 * scheduler.
 *
 * It used to be neither: each branch was started by `map` before any of them
 * finished, so the `settled` flag never stopped a branch from starting, and a
 * `race` whose first branch printed `1` and returned `1` still ran the other two
 * (the first program in tests/concurrency.test.mjs is exactly that). A race that
 * runs every branch is a synonym for `par`, and the only thing the interpreter
 * was actually demonstrating was the order in which JS promises resolve.
 */
async function runRace(branches, env, services, rt) {
  for (const b of branches) {
    const v = await evalExpr(b, env, services, rt);
    if (branchSucceeded(v)) return v;
  }
  return undefined;
}

/**
 * `par { A B C }`: every branch, to completion, in source order. The values are
 * collected and discarded (a `par` is a statement — the parser admits it only
 * where a statement goes), so what a reader can observe is which branches ran
 * and in what order.
 *
 * `Promise.all` over `map` *started* every branch before the first one finished,
 * so two chatty branches interleaved their output (`1 2 1 2`, not `1 1 2 2`) —
 * an artefact of the microtask queue, not a scheduling rule anything could
 * implement twice. Both compiled backends evaluate a `par` as a sequence, so the
 * reference semantics is the sequence.
 */
async function runPar(branches, env, services, rt) {
  const values = [];
  for (const b of branches) values.push(await evalExpr(b, env, services, rt));
  return values;
}

// ---------------------------------------------------------------------------
// Function invocation
// ---------------------------------------------------------------------------

export async function callFn(fn, args, callerEnv, services, rt) {
  if (fn && fn.__eigenstate) {
    if (rt && fn.__esName) {
      rt.fnCalls.set(fn.__esName, (rt.fnCalls.get(fn.__esName) || 0) + 1);
    }
    if (rt && fn.__memo && fn.__esName) {
      // @derive Memo: pure-function memoization with in-flight dedup. The
      // cache stores the pending promise immediately, so concurrent
      // evaluations of the same call (the solver scores objectives with
      // Promise.all) join the in-flight computation instead of duplicating
      // it — exactly one miss per distinct argument, deterministically.
      // Callers receive a clone, preserving value semantics.
      const key = `${fn.__esName}(${args.map(serializeForMemo).join(',')})`;
      let stats = rt.memoStats.get(fn.__esName);
      if (!stats) { stats = { hits: 0, misses: 0 }; rt.memoStats.set(fn.__esName, stats); }
      const cached = rt.memoCache.get(key);
      if (cached !== undefined) {
        stats.hits++;
        return cloneMemoValue(await cached);
      }
      stats.misses++;
      const pending = executeEigenstateFn(fn, args, services, rt);
      rt.memoCache.set(key, pending);
      pending.catch(() => {
        if (rt.memoCache.get(key) === pending) rt.memoCache.delete(key);
      });
      return cloneMemoValue(await pending);
    }
    return executeEigenstateFn(fn, args, services, rt);
  }
  if (typeof fn === 'function') return fn(...args);
  throw new RuntimeError('Attempted to call a non-function');
}

async function executeEigenstateFn(fn, args, services, rt) {
  const env = {};
  fn.params.forEach((p, i) => { env[p.name] = args[i]; });
  // The postcondition describes the *call*, so it reads the arguments as they
  // were passed — not the body's leftover bindings. A body may reassign a
  // parameter (`x = x + 1.0`), and the emitted binary necessarily keeps its own
  // copy of the argument in the wrapper; before this snapshot, `ensures result
  // <= x` passed in the interpreter (x had been reassigned) and failed in the
  // binary (x was still the argument) — a divergence found by probing a body
  // that mutates its parameter. `copyValue` keeps an array argument from being
  // mutated under the snapshot by `a[i] = e` in the body.
  const postEnv = {};
  fn.params.forEach((p, i) => { postEnv[p.name] = copyValue(args[i]); });
  // `contract C for f { requires .., ensures .. }`: checked here because this is
  // the one place an Eigenstate function body runs, including the memo path, so
  // a clause cannot be bypassed by calling `f` from somewhere new. A memoized
  // repeat call is served from the cache and re-checks neither clause: the
  // cached value passed them for the same arguments (docs/SYNTAX-v0.2.md §4.9).
  const contract = fn.__contract || null;
  if (contract && contract.requires) {
    const ok = await evalExpr(contract.decl.requires, env, services, rt);
    if (!truthy(ok)) {
      throw new RuntimeError(contractMessage('requires', contract.name, fn.__esName, contract.requires));
    }
  }
  // A declared `requires [..]` list narrows the authority the body holds; a
  // body without one inherits the root set (runtime.mjs heldCapabilities).
  const narrow = fn.__capabilities && rt;
  if (narrow) rt.heldStack.push(new Set(fn.__capabilities));
  // Loop depth is *syntactic*: a `let` inside a loop body is charged because
  // the site re-runs on the same storage, and a fresh call frame is fresh
  // storage however the call was reached. The interpreter used to carry the
  // caller's depth into the callee, so `f()` called from a loop charged every
  // `let` in `f`'s body (and the emitted binaries, which see only the callee's
  // own nesting, did not) — found by sweeping the examples, pinned in
  // tests/erasure_parity_corpus.test.mjs and tests/erasure_parity.test.mjs.
  const callerDepth = rt ? rt.thermo.loopDepth : 0;
  if (rt) rt.thermo.loopDepth = 0;
  // The effect trace attributes what the body does to *this* transform; nested
  // calls push their own frame, so an effect is recorded where it happens and the
  // closure is what carries it upward (F6). A region the IR cannot name (only
  // top-level declarations get `__esName`) pushes `'(anonymous)'`, which the sweep
  // reports as unclaimed rather than absorbing into the caller.
  if (rt) rt.transformStack.push(fn.__esName || '(anonymous)');
  let value;
  try {
    for (const s of fn.body) {
      await evalStmt(s, env, services, rt);
    }
    value = undefined;
  } catch (e) {
    if (!(e instanceof ReturnSignal)) throw e;
    value = e.value;
  } finally {
    if (narrow) rt.heldStack.pop();
    if (rt) {
      rt.thermo.loopDepth = callerDepth;
      rt.transformStack.pop();
    }
  }
  if (contract && contract.ensures) {
    // `result` is bound to the value the body produced, exactly as the checker
    // typed it. The postcondition is evaluated *after* the capability frame
    // has been popped, so a clause cannot read capabilities the body held.
    const renv = { ...postEnv, result: value };
    const ok = await evalExpr(contract.decl.ensures, renv, services, rt);
    if (!truthy(ok)) {
      throw new RuntimeError(contractMessage('ensures', contract.name, fn.__esName, contract.ensures));
    }
  }
  return value;
}

// Canonical serialization of a memo argument. Records serialize by sorted
// field name so construction-site field order cannot split the cache.
export function serializeForMemo(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  switch (typeof v) {
    case 'number': return `n:${v}`;
    case 'string': return `s:${JSON.stringify(v)}`;
    case 'boolean': return `b:${v}`;
    case 'object': {
      if (Array.isArray(v)) return `[${v.map(serializeForMemo).join(',')}]`;
      const keys = Object.keys(v).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${serializeForMemo(v[k])}`).join(',')}}`;
    }
    default: return `x:${String(v)}`;
  }
}

function cloneMemoValue(v) {
  if (v === null || typeof v !== 'object') return v;
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
}

// ---------------------------------------------------------------------------
// Runtime context
// ---------------------------------------------------------------------------

export class Runtime {
  constructor() {
    this.fns = new Map();
    this.spaces = new Map();
    this.constraints = new Map();
    this.costs = new Map();       // cost-model declarations (metadata only)
    this.contracts = new Map();
    this.services = new ServiceRegistry();
    this.states = new Map();       // state cells
    this.transforms = new Map();   // transform declarations
    this.laws = new Map();         // law declarations
    this.stores = new Map();       // store declarations (chained logs)
    this.capabilities = new Map(); // capability declarations
    this.records = new Map();      // record type declarations
    this.profiles = new Map();     // profile name -> { name, values }
    this.enumLiterals = new Set(); // enum variant names usable as literals
    this.rootCapabilities = new Set(); // capability declarations: the program's authority
    this.heldStack = [];           // `fn f requires [..]` narrows while its body runs
    this.memoCache = new Map();    // @derive Memo: key -> Promise<value> (in-flight dedup)
    this.memoStats = new Map();    // @derive Memo: fn name -> { hits, misses }
    this.fnCalls = new Map();      // eigenstate fn name -> invocation count (evidence)
    this.admitted = new Map();     // admitted facts / quantities
    this.refused = [];             // refused statements (negative knowledge)
    this.observations = new Map(); // observation id -> pairs
    this.budgets = new Map();      // budget declarations
    // F6 effect totality, the observed half: when a caller enables the trace,
    // every effect site records itself against the transform whose body is
    // running. `tests/effects.test.mjs` holds these observations to the IR's
    // derived closure on the whole corpus — the derived set is a claim, the
    // observed set is a measurement.
    this.effectTrace = null;       // Map<transform, Set<effect>> or null (off)
    this.transformStack = [];      // innermost transform name, for attribution
    // I2 slice 2 (src/node-memo.mjs): per-search cache of pure, scalar
    // subexpression values, keyed by the configuration fields the subtree reads.
    // Inert unless a search begins it, and consulted only for an environment
    // that carries `cfg`, so `main` never sees it.
    this.nodeMemo = new NodeMemo();
    // thermodynamic accounting accumulators
    this.thermo = {
      ops: 0, bitsErased: 0, minHeat: 0, measured: 0, T: 300,
      // Where the erasures came from, and how many sites could not be charged.
      // A site whose declared type is unknown is *reported*, never guessed: the
      // accounting is only worth printing if a gap is visible.
      sites: { rebind: 0, element: 0, field: 0, loop_let: 0, admit: 0, refuse: 0, unaccounted: 0 },
      // How deep the interpreter currently is inside loop bodies. A `let`
      // inside one runs again on the same storage, so it destroys what the
      // previous iteration bound — the rule the emitters implement statically
      // (and therefore the only rule they *can* implement without a guard on
      // every binding).
      loopDepth: 0,
    };
  }

  lookupFn(name) { return this.fns.get(name); }

  /** Start recording effects (no-op if already on, never off once on). */
  enableEffectTrace() {
    if (!this.effectTrace) this.effectTrace = new Map();
    return this.effectTrace;
  }

  /**
   * Record one performed effect against the transform whose body is running.
   *
   * Effects outside any transform (a top-level statement, a search's own journal
   * write) are attributed to `'(top level)'` — not silently dropped: an effect
   * with no owner is exactly the kind of hole the trace exists to expose.
   */
  recordEffect(name) {
    if (!this.effectTrace) return;
    const owner = this.transformStack.length > 0
      ? this.transformStack[this.transformStack.length - 1]
      : '(top level)';
    let set = this.effectTrace.get(owner);
    if (!set) { set = new Set(); this.effectTrace.set(owner, set); }
    set.add(name);
  }

  /** Capabilities held right now: the innermost narrowing, else the root set. */
  heldCapabilities() {
    return this.heldStack.length > 0 ? this.heldStack[this.heldStack.length - 1] : this.rootCapabilities;
  }

  callFn(fn, args, env, services) {
    return callFn(fn, args, env, services, this);
  }

  // ---- thermodynamic accounting ----
  /**
   * Bits destroyed by the write this node performs, from the declared type the
   * checker attached (`node._erasureType`) and, failing that, the declared type
   * of the binding (`node._type`). Returns 0 and records an unaccounted site
   * when neither is known: a guessed width would be a number with no meaning.
   */
  erasureBits(node) {
    const type = node?._erasureType ?? node?._type ?? null;
    if (type === null || type === undefined) return null;
    try {
      return bitsForType(type, this.records);
    } catch {
      return null;
    }
  }

  /**
   * Charge one destructive write. A site whose width cannot be derived is
   * counted as unaccounted with 0 bits — never guessed — so the report can say
   * "this number is short" instead of quietly being wrong.
   */
  recordRebind(node, site = 'rebind') {
    const bits = this.erasureBits(node);
    if (bits === null) {
      this.recordErasure(0, this.thermo.T, 'unaccounted');
      return;
    }
    this.recordErasure(bits, this.thermo.T, site);
  }

  // Count an irreversible erasure of `bits` bits at temperature T.
  recordErasure(bits, T = this.thermo.T, site = 'rebind') {
    this.thermo.ops += 1;
    this.thermo.bitsErased += bits;
    if (site === 'unaccounted') this.thermo.sites.unaccounted += 1;
    else if (Object.hasOwn(this.thermo.sites, site)) this.thermo.sites[site] += 1;
    // Landauer minimum heat: k_B * T * ln(2) per bit
    const kB = 1.380649e-23;
    this.thermo.minHeat += bits * kB * T * Math.LN2;
  }

  // ---- 2501-grade primitives (default impls; overridden by program.mjs) ----
  async admit(node, env, services) {
    const value = await evalExpr(node.expr, env, services, this);
    this.admitted.set(node.name, { value, unit: node.unit, node });
    // The admitted name is also bound in the current environment, matching
    // the checker's model (`admit x = e` behaves like a let with evidence).
    if (env) env[node.name] = value;
    this.recordErasure(1, this.thermo.T, 'admit'); // admitting a fact erases the "unknown" state
    return value;
  }

  async refuse(node, env, services) {
    const value = await evalExpr(node.expr, env, services, this);
    this.refused.push({ name: node.name, value, reason: node.reason });
    this.recordErasure(1, this.thermo.T, 'refuse');
    return value;
  }

  async observe(node, env, services) {
    const pairs = [];
    for (const p of node.pairs) {
      pairs.push({
        name: p.name,
        value: await evalExpr(p.value, env, services, this),
        unit: p.unit,
      });
    }
    this.observations.set(node.id, pairs);
    return pairs;
  }

  fit(node, env, services) {
    // Delegated to the law-fitting search; returns admissible laws.
    return this.fitLaws(node, env, services);
  }

  fitLaws(node, env, services) {
    // Placeholder: the full law-fitting search lives in the solver. Here we
    // return the observations that the fit should consider.
    const obs = [];
    for (const [id, pairs] of this.observations) {
      const relevant = pairs.filter((p) => node.inputs.includes(p.name));
      if (relevant.length > 0) obs.push({ id, pairs: relevant });
    }
    return { target: node.target, inputs: node.inputs, observations: obs };
  }

  replay(node, env, services) {
    const store = this.stores.get(node.store);
    if (!store) throw new RuntimeError(`Unknown store '${node.store}'`);
    // The head digest as an int, so `print replay log` is an observable both
    // engines can be compared on (docs/SYNTAX-v0.2.md §4.10). A failure to
    // verify the chain throws before this returns anything.
    return headAsInt(store.replay().head);
  }

  async runScope(node, env, services) {
    // F6: a scope body is executable code with a derived effect set of its own
    // (src/esir.mjs records `effects`/`effectsClosure` on the scope node), so the
    // trace attributes what the body does to `scope:<name>` — the name the IR
    // uses — rather than to `(top level)`, where nothing could be compared
    // against it. Entering the scope is itself the `scope` effect.
    this.transformStack.push(`scope:${node.name}`);
    this.recordEffect('scope');
    try {
      return await this.runScopeBody(node, env, services);
    } finally {
      this.transformStack.pop();
    }
  }

  async runScopeBody(node, env, services) {
    // Authority narrows; it never widens. The body runs against a registry
    // holding only the services whose required capabilities are all granted by
    // the scope, so a call the checker refused cannot secretly succeed here
    // (an unchecked AST reaches this path) and a call it allowed does not
    // depend on the outer registry still having what the scope did not grant.
    const granted = new Set(node.capabilities || []);
    const scopedServices = new ServiceRegistry();
    for (const [name, impl] of services.services) {
      const required = (impl && impl.__capabilities) || [];
      if (required.every((cap) => granted.has(cap))) scopedServices.register(name, impl);
    }
    for (const cap of granted) {
      if (this.capabilities.has(cap)) scopedServices.register(cap, this.capabilities.get(cap));
    }
    const scopeEnv = { ...env };
    for (const s of node.body) {
      await evalStmt(s, scopeEnv, scopedServices, this);
    }
    return null;
  }
}
