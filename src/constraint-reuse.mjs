// Constraint-level dependency analysis for I2 slice 1.
//
// This module deliberately analyses the checked source declarations, before a
// backend lowers them. The same analysis is attached to ESIR constraint
// records for native/C code generation and is also available to the
// interpreter through the runtime. A cache is used only when the complete
// transitive dependency closure is pure and every configuration read is known.

import { BUILTIN_NAMES } from './esir-expr.mjs';

const IMPURE_KINDS = new Set([
  'PrintStmt', 'Admit', 'Refuse', 'Observe', 'Fit', 'Replay', 'Provide',
  'race', 'par', 'Race', 'Par', 'Scope', 'Eigenstate',
  // Plain assignments replace a local binding with a copied value. Element
  // assignment is deliberately not in that exemption: although the runtime
  // currently copies arguments, a future reference/array alias must not make
  // a cached predicate silently depend on state outside its read-set.
  'IndexAssign',
]);

const KNOWN_KINDS = new Set([
  'Number', 'String', 'Bool', 'Ident', 'Unary', 'Binary', 'Field', 'Index',
  'ArrayLit', 'RecordLit', 'Range', 'Call', 'Cast', 'Convert', 'Replay',
  'Let', 'Assign', 'IndexAssign', 'ExprStmt', 'PrintStmt', 'Return', 'If',
  'While', 'For', 'Admit', 'Refuse', 'Observe', 'Fit', 'Provide', 'race',
  'par', 'Race', 'Par', 'Scope', 'Eigenstate',
]);

function facts() {
  return {
    cfgReads: new Set(),
    profileReads: new Set(),
    calls: new Set(),
    impure: false,
  };
}

function merge(target, source) {
  for (const field of ['cfgReads', 'profileReads', 'calls']) {
    for (const value of source[field]) target[field].add(value);
  }
  if (source.impure) target.impure = true;
}

// Names which are values without a local binding. The checker replaces
// quantity facts with numeric literals, so only enum variants and the built-in
// constants need to be recognized here. In particular, an unchecked quantity
// name is not silently treated as a proven constant by the reuse analysis.
function valueGlobals(declarations) {
  const globals = new Set(['PI', 'true', 'false']);
  for (const decl of declarations) {
    if (decl?.kind !== 'Space') continue;
    for (const dim of decl.dims || []) {
      const variants = dim?.type?.enum || dim?.type?.layout;
      for (const variant of variants || []) globals.add(variant);
    }
  }
  return globals;
}

// Function environments are created from parameters and local bindings. Collect
// those bindings before analyzing the body so ordinary helper functions remain
// cacheable; unknown names are not silently assumed to be pure globals.
function functionLocals(fn) {
  const locals = new Set();
  for (const param of fn.params || []) {
    if (param && typeof param.name === 'string') locals.add(param.name);
  }
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (['Let', 'For', 'Admit'].includes(node.kind) && typeof node.name === 'string') {
      locals.add(node.name);
    }
    for (const key of ['body', 'then', 'else_', 'branches']) {
      if (node[key] && typeof node[key] === 'object') visit(node[key]);
    }
  };
  visit(fn.body);
  return locals;
}

/**
 * Walk executable syntax, not checker metadata. Unknown node kinds are
 * impure rather than silently ignored: adding a language construct must not
 * accidentally make a previously pure constraint cacheable.
 */
// Keys whose values are executable syntax. Other object-valued properties are
// metadata unless they are unknown, in which case they are walked as syntax so
// a new construct cannot quietly become invisible to the analysis.
const EXECUTABLE_CHILD_KEYS = new Set([
  'expr', 'left', 'right', 'operand', 'object', 'index', 'iter', 'test',
  'then', 'else_', 'body', 'branches', 'args', 'elements', 'callee', 'lo', 'hi',
]);
const METADATA_CONTAINER_KEYS = new Set(['fields', 'pairs']);
const METADATA_CHILD_KEYS = new Set([
  'annotation', 'to', 'type', 'params', 'ret', 'contract', 'decl', 'strategy',
  'cost', 'derives', 'capabilities', 'inputs',
]);

function walk(node, out, userFns, services, parent = null, executable = true, nullable = false, scope = null) {
  const locals = scope?.locals || new Set();
  const globals = scope?.globals || new Set();
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out, userFns, services, parent, executable, false, scope);
    return;
  }
  // Null is meaningful only for an explicitly optional executable child (a
  // bare return or a missing else branch). Other executable null/scalar values
  // are malformed AST, not pure literals: ignoring them could let a cache hit
  // suppress the runtime error that the unchecked path would otherwise report.
  if (node === null || node === undefined || typeof node !== 'object') {
    if (executable && !nullable) out.impure = true;
    return;
  }
  const kind = node.kind;
  // An executable object without a kind is not metadata: record-field and
  // observation-pair descriptors are explicitly marked non-executable below.
  // Treating it as pure would make a hand-built/unknown AST cacheable.
  if (executable && !kind) out.impure = true;
  if (kind) {
    if (!KNOWN_KINDS.has(kind) || IMPURE_KINDS.has(kind)) out.impure = true;
    // `cfg.field` and `profile.field` have explicit read-set entries. A bare
    // cfg/profile value is different: it may be passed to a helper or aliased,
    // and its later field reads are not visible in this syntax tree. The
    // checker rejects those forms, but embedders can call the solver directly;
    // never turn that unchecked case into a constant-key cache.
    if (kind === 'Ident' && (node.name === 'cfg' || node.name === 'profile')
      && !(parent?.kind === 'Field' && parent.object === node)) {
      out.impure = true;
    }
    if (kind === 'Ident') {
      const name = node.name;
      const callTarget = parent?.kind === 'Call' && parent.callee === node;
      const callable = userFns.has(name) || BUILTIN_NAMES.has(name);
      const localValue = locals.has(name) || globals.has(name)
        || name === 'cfg' || name === 'profile';
      // A service value can close over mutable registry state. Named service
      // methods are already impure through the Call case; do not let an
      // unchecked bare value or field read slip through as a constant instead.
      if (services.has(name)) out.impure = true;
      // Function and builtin names are callable only in callee position. An
      // unknown name is not a proven enum/local/constant either; rejecting it
      // keeps the direct, unchecked embedder API fail closed.
      if ((!localValue && !(callable && callTarget)) || (callable && !callTarget)) {
        out.impure = true;
      }
    }
    if (kind === 'Field' && node.object?.kind === 'Ident') {
      if (node.object.name === 'cfg') out.cfgReads.add(node.field);
      if (node.object.name === 'profile') out.profileReads.add(node.field);
    }
    if (kind === 'Call') {
      const callee = node.callee;
      if (callee?.kind === 'Field') {
        // Service methods are replaceable dependencies and may have effects.
        out.impure = true;
      } else if (callee?.kind === 'Ident') {
        const name = callee.name;
        if (name === 'print' || name === 'push') out.impure = true;
        else if (userFns.has(name)) out.calls.add(name);
        else if (!BUILTIN_NAMES.has(name)) out.impure = true;
      } else {
        out.impure = true;
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('_')) continue;
    let childExecutable = false;
    let childNullable = false;
    if (executable) {
      childExecutable = EXECUTABLE_CHILD_KEYS.has(key);
      if (!childExecutable && !METADATA_CONTAINER_KEYS.has(key)
        && !METADATA_CHILD_KEYS.has(key) && value && typeof value === 'object') {
        childExecutable = true;
      }
      childNullable = childExecutable && ((key === 'else_' && kind === 'If')
        || (key === 'expr' && kind === 'Return'));
    } else {
      // Record fields and observation pairs are descriptors, not AST nodes;
      // their value expressions are nevertheless executable.
      childExecutable = key === 'expr' || key === 'value';
    }
    walk(value, out, userFns, services, node, childExecutable, childNullable, scope);
  }
}

function directFacts(body, userFns, services, scope) {
  const out = facts();
  walk(body, out, userFns, services, null, true, false, scope);
  return out;
}

/**
 * Per-function direct facts and their transitive purity fixed point.
 *
 * Split out of `analyzeProgramReuse` so the node-level memo
 * (`src/node-memo.mjs`) can ask the same question the constraint cache asks:
 * may this call be evaluated twice with one result? The fixed point is the
 * least one — a function is impure if it is *directly* impure or calls anything
 * impure, including through a cycle.
 */
export function analyzeFunctionFacts(decls) {
  const declarations = Array.isArray(decls) ? decls : (decls?.decls || []);
  const functions = declarations.filter((d) => d && (d.kind === 'Fn' || d.kind === 'Task'));
  const userFns = new Set(functions.map((d) => d.name));
  const services = new Set(declarations.filter((d) => d && d.kind === 'Service').map((d) => d.name));
  const globals = valueGlobals(declarations);
  const byName = new Map();

  for (const fn of functions) {
    const scope = { locals: functionLocals(fn), globals };
    const direct = directFacts(fn.body, userFns, services, scope);
    if (!Array.isArray(fn.body)) direct.impure = true;
    // Contracts run at the call boundary and are part of the dependency
    // closure, not documentation that can be ignored by an optimizer. The
    // ensures clause alone has the additional `result` binding.
    const contract = fn.contract?.decl;
    if (contract?.requires) {
      merge(direct, directFacts(contract.requires, userFns, services, scope));
    }
    if (contract?.ensures) {
      const ensuresScope = { locals: new Set([...scope.locals, 'result']), globals };
      merge(direct, directFacts(contract.ensures, userFns, services, ensuresScope));
    }
    byName.set(fn.name, direct);
  }

  // Purity is a least fixed point. This handles recursion and cycles without
  // recursively descending into a call graph that may be cyclic.
  let changed = true;
  while (changed) {
    changed = false;
    for (const direct of byName.values()) {
      if (direct.impure) continue;
      for (const called of direct.calls) {
        if (byName.get(called)?.impure) {
          direct.impure = true;
          changed = true;
          break;
        }
      }
    }
  }
  return { byName, userFns, services, globals, declarations };
}

/**
 * Return a map keyed by function name: `{ pure, cfgReads, profileReads }`.
 * Used by the node-level memo, which may only cache a call site when the callee
 * cannot do anything observable.
 */
export function analyzeFunctionPurity(decls) {
  const { byName } = analyzeFunctionFacts(decls);
  const purity = new Map();
  for (const [name, direct] of byName) {
    purity.set(name, {
      pure: !direct.impure,
      cfgReads: [...direct.cfgReads].sort(),
      profileReads: [...direct.profileReads].sort(),
    });
  }
  return purity;
}

/**
 * Return a map keyed by constraint name. Each value has sorted read sets and
 * a `pure` bit for the transitive call closure. `pure` is false for unknown
 * calls, service calls, mutation, output, replay, and unsupported syntax.
 */
export function analyzeProgramReuse(decls) {
  const { byName, userFns, services, globals, declarations } = analyzeFunctionFacts(decls);

  // Reads also flow through the call graph. Arguments are visited at the
  // caller, so a helper reading a parameter does not need to invent a global
  // cfg/profile dependency; a helper that directly names cfg/profile does.
  let changed = true;
  while (changed) {
    changed = false;
    for (const direct of byName.values()) {
      const before = direct.cfgReads.size + direct.profileReads.size;
      for (const called of direct.calls) {
        const callee = byName.get(called);
        if (!callee) continue;
        for (const field of callee.cfgReads) direct.cfgReads.add(field);
        for (const field of callee.profileReads) direct.profileReads.add(field);
      }
      if (before !== direct.cfgReads.size + direct.profileReads.size) changed = true;
    }
  }

  const constraints = declarations.filter((d) => d && (d.kind === 'Constraint' || d.kind === 'Law'));
  const result = new Map();
  for (const constraint of constraints) {
    const scope = { locals: new Set(), globals };
    const direct = directFacts(constraint.body, userFns, services, scope);
    if (!Array.isArray(constraint.body)) direct.impure = true;
    const all = facts();
    merge(all, direct);
    const visited = new Set();
    const visitCalls = (calls) => {
      for (const called of calls) {
        if (visited.has(called)) continue;
        visited.add(called);
        const callee = byName.get(called);
        if (!callee) {
          all.impure = true;
          continue;
        }
        merge(all, callee);
        visitCalls(callee.calls);
      }
    };
    visitCalls(direct.calls);
    result.set(constraint.name, {
      cfgReads: [...all.cfgReads].sort(),
      profileReads: [...all.profileReads].sort(),
      pure: !all.impure,
    });
  }
  return result;
}

/** Build the dimension-index projection used by an interpreter search. */
export function constraintReusePlan(decl, space, analysis) {
  // A constraint declaration has one cache, even if a search names it more
  // than once. The solver still visits every subjectTo occurrence for
  // filtering and evidence; only the plan/cache namespace is deduplicated.
  const names = [...new Set(decl.subjectTo || [])];
  const plans = [];
  for (const name of names) {
    const info = analysis.get(name);
    const readDims = info
      ? info.cfgReads.map((field) => space.dims.findIndex((dim) => dim.name === field))
      : [];
    const cacheable = Boolean(
      info?.pure
      && readDims.every((d) => d >= 0)
      && (info.profileReads.length === 0 || decl.profile),
    );
    plans.push({
      name,
      cacheable,
      readDims: cacheable ? [...new Set(readDims)].sort((a, b) => a - b) : [],
      // Profile values are constants for one search. The cache is also local
      // to the search, so profile identity is part of the cache namespace.
      profileReads: info ? [...info.profileReads] : [],
    });
  }
  return plans;
}
