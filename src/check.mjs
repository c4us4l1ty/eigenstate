// Eigenstate — Static checker (Phase I: semantic foundation)
//
// One pass over the AST that:
//   * resolves every identifier, function, record field, and cfg access;
//   * infers/checks numeric types with int -> real promotion (inserting
//     explicit Cast nodes so the interpreter and the native backend agree);
//   * enforces dimensional correctness ("units are part of meaning"):
//     `real<km>` values cannot be added to `real<s>` values, function
//     arguments must match declared dimensions, and sqrt() may only halve
//     even exponents. Bare numeric literals are dimensionless but adopt the
//     dimension of the context that expects them.
//   * annotates nodes with `_type` for the Rust codegen.
//
// The checker is deliberately the gate for `check` and `compile`. The
// interpreter (evaluateProgram) remains lenient so it can serve as a
// reference evaluator for unchecked experiments; a program that passes the
// checker means the same thing in both engines.
//
// A dimension is a Map<base, exponent> as in units.mjs (empty = dimensionless).

import {
  parseUnit, sameUnit, addUnit, subUnit, unitToString, UNIT_DIMS,
  unitScale, mulUnitStr, divUnitStr, powUnitStr, mulScale, divScale, powScale, sqrtScale,
} from './units.mjs';
import { foldConstant } from './fold.mjs';
import { certifyBlocker, DEFAULT_CERTIFY_BUDGET } from './space.mjs';
import { describeExpr } from './exprtext.mjs';
import { allSearches } from './search-index.mjs';
import { provePostcondition, proveInvariant } from './discharge.mjs';
import { diagnosticFrom, isStackOverflow, overflowDiagnostic } from './diagnostics.mjs';
import { registerChecker } from './esir.mjs';
import { checkEffectDeclarations } from './effectcheck.mjs';

const BASE_DIMS = new Set(['M', 'L', 'T', 'Q']);
const BUILTIN_NAMES = new Set([
  'abs', 'min', 'max', 'floor', 'ceil', 'round', 'sqrt', 'pow',
  'sin', 'cos', 'exp', 'log', 'len', 'push', 'print',
]);

function dimless() { return new Map(); }
function cloneDim(d) { return d ? new Map(d) : null; }

// Canonical type constructors. A type is { base, dim?, record?, enumType?, variants? }.
const T_ANY = { base: 'any' };
const T_INT = () => T_NUM('int', dimless());
const T_REAL = () => T_NUM('real', dimless());

// A numeric type carries three things: the base, the dimension vector (what the
// quantity *is*) and — when the checker can track it — the unit string and its
// SI scale (which numbers the value is written in). `km` and `m` share the
// dimension `L` and differ only in that last pair, which is what unit
// conversion (below) acts on. `scale` is null only when the unit names something
// with no known factor; a scale is never guessed.
function T_NUM(base, dim, unit = null, scale = undefined) {
  const u = unit || null;
  const s = scale !== undefined ? scale : (u ? unitScale(u) : 1);
  return { base, dim, unit: u, scale: s };
}

/** `real<km>` when the unit is known, otherwise the dimension-based spelling. */
function unitLabel(t) {
  if (!t) return 'void';
  if (!isNumeric(t)) return typeToString(t);
  if (t.unit) return `${t.base}<${t.unit}>`;
  return typeToString(t);
}
const T_BOOL = () => ({ base: 'bool' });
const T_STRING = () => ({ base: 'string' });
const T_RANGE = () => ({ base: 'range' });
const T_VOID = () => ({ base: 'void' });

export function typeToString(t) {
  if (!t) return 'void';
  switch (t.base) {
    case 'int': case 'real': {
      const d = t.dim ? unitToString(t.dim) : 'dimensionless';
      return d === 'dimensionless' ? t.base : `${t.base}<${d}>`;
    }
    case 'record': return t.record;
    case 'array': return `[${typeToString(t.elem)}; ${t.size}]`;
    case 'enum': return `enum ${t.enumType}`;
    case 'enumlit': return `enumlit ${t.enumType}`;
    case 'named': return t.name;
    case 'service': return `service ${t.name}`;
    case 'cfg': return 'cfg';
    case 'profile': return 'profile';
    default: return t.base;
  }
}

function isNumeric(t) { return t && (t.base === 'int' || t.base === 'real'); }

// A fixed-size array type. The element type is an ordinary checker type, so
// `[real<km>; 3]` carries its dimension exactly like a scalar does.
function arrayType(elem, size) {
  return { base: 'array', elem, size };
}

// Slice 1 of arrays restricted element types to the scalars the native backend
// could copy without a heap allocation, and said so: "records and strings have
// clone semantics the native backend does not implement element-wise yet". That
// gap was real — `let b: Point = a` did not compile natively at all, because a
// read of a non-`Copy` place moves it in Rust and Eigenstate values are
// reusable — so slice 2 closed it in the emitter instead of keeping the
// restriction (docs/ESIR-v0.2.md §1.16). What is still refused is an element
// type with no storage in either engine: `void`, or a type the checker could not
// resolve.
function allowedArrayElem(t) {
  if (!t) return false;
  switch (t.base) {
    case 'int': case 'real': case 'bool': case 'string': return true;
    case 'enum': case 'enumlit': return true;
    case 'record': return true;
    case 'array': return allowedArrayElem(t.elem);
    default: return false;
  }
}

const ARRAY_ELEM_REASON =
  'array elements must be a value type both engines represent: int, real, bool, '
  + 'string, an enum variant, a record, or an array of one of those';
function isLiteralish(node) {
  if (!node) return null;
  if (node.kind === 'Number') return node;
  if (node.kind === 'Cast') return isLiteralish(node.expr);
  if (node.kind === 'Unary' && node.op === '-') return isLiteralish(node.operand);
  return null;
}

export function checkProgram(ast) {
  try {
    return checkProgramBody(ast);
  } catch (e) {
    // A long *flat* expression is the case that reaches this: 20 000 summed terms
    // recurse one `checkExpr` per operator, and the engine's stack ran out inside
    // the checker, surfacing as an uncaught RangeError with a Node traceback
    // (§1.77). The depth limit belongs to the engine, so the record says that.
    if (isStackOverflow(e)) {
      const diagnostic = overflowDiagnostic('checker');
      return { errors: [diagnostic.message], warnings: [], diagnostics: [diagnostic] };
    }
    throw e;
  }
}

function checkProgramBody(ast) {
  const errors = [];
  const warnings = [];
  // Diagnostics carry what an agent needs and a string cannot: a stable code,
  // a line, and the fix when the message already contains one. `errors` stays
  // the plain-string list every existing caller and test asserts on, so the
  // two representations cannot diverge.
  const diagnostics = [];
  const at = { line: null, declaration: null };
  const err = (msg) => {
    errors.push(msg);
    diagnostics.push(diagnosticFrom(msg, { line: at.line, declaration: at.declaration }));
  };

  const ctx = {
    fns: new Map(),        // name -> { params:[{name,type}], ret:type|null, decl }
    records: new Map(),    // name -> Map field -> type (decl.fields annotated)
    spaces: new Map(),     // name -> decl
    constraints: new Map(),
    services: new Map(),   // name -> Map method -> {params, ret}
    serviceDecls: new Map(), // name -> Service decl (for its `requires` list)
    stores: new Map(),
    enumLit: new Map(),    // variant -> enumType (dim name)
    enumTypes: new Map(),  // dim name -> { space, dim, variants }
    // A `quantity` names one dimension by naming a unit of it, and its facts
    // become checked constants. Both registries are filled in the pre-pass so a
    // signature may use a quantity declared later in the file.
    quantities: new Map(), // name -> { name, dimName, dim, unit, decl }
    consts: new Map(),     // fact name -> { value, dim, unit, quantity }
    // `budget name = N`: a program-wide bound on how many configurations the
    // searches of this program may evaluate. Enforced by both engines with the
    // same message (src/solver.mjs, src/codegen/rust.mjs).
    budgets: new Map(),    // name -> { name, limit, decl }
    // `law name { invariant { <bool over cfg> } }`: a law is a *named
    // predicate*. It joins the constraint namespace (a search names it in
    // `subject to [...]`) and both engines evaluate it per configuration, so
    // the difference from a `constraint` is the obligation it carries — a
    // proof obligation neither engine discharges (§8 I1).
    laws: new Map(),       // name -> Law decl (body filled by the law pass)
    // `contract C for f { requires .., ensures .. }`: checked pre/postconditions
    // on one function. Attached to the Fn decl in the contract pass so both
    // engines enforce the same clauses (§8 I1).
    contracts: new Map(),  // name -> Contract decl (typed in the contract pass)
    cfgFields: new Map(),  // field name -> type (union across spaces, first wins)
    costs: new Map(),      // name -> { name, unit, calibration } (cost-model declarations)
    profiles: new Map(),   // name -> { fields: Map<name,type>, values: Map<name,value> }
    profileFields: new Map(), // field name -> type (union across profiles, first wins)
    // Capability enforcement (ESIR-v0.2 §1.10). `root` is the authority the
    // program declares by naming capabilities at top level; `held` is what the
    // body being checked currently holds, and is narrowed by `fn f requires
    // [a, b]`. `where` names that body, for the refusal message.
    caps: new Set(),          // every capability the program declares
    root: new Set(),          // the same set: top-level declarations ARE authority
    held: new Set(),
    where: 'the program',
  };

  // Declared capabilities are known before anything is checked, because a
  // `requires` clause may appear textually before the declaration it names.
  for (const decl of ast.decls) {
    if (decl.kind === 'Capability') ctx.caps.add(decl.name);
  }
  ctx.root = new Set(ctx.caps);
  ctx.held = new Set(ctx.caps);

  /** Refuse a `requires` list that names something the program never declares. */
  const checkCapabilityList = (names, what) => {
    const seen = new Set();
    for (const name of names || []) {
      if (seen.has(name)) err(`${what}: capability '${name}' is listed twice`);
      seen.add(name);
      if (!ctx.caps.has(name)) {
        err(`${what} requires capability '${name}', which no 'capability ${name}' declaration provides`);
      }
    }
  };

  /** Authority held inside `body(fn)`: the declared list narrows, it never adds. */
  const heldInside = (decl) => (decl.capabilities
    ? new Set(decl.capabilities)
    : new Set(ctx.root));

  /** Refuse a gated call from a body that does not hold the capability. */
  const checkGating = (required, target) => {
    for (const name of required || []) {
      if (!ctx.held.has(name)) {
        err(`${target} requires capability '${name}', which ${ctx.where} does not hold; `
          + `add 'requires [${name}]' or widen the enclosing 'requires' list`);
      }
    }
  };

  // ---------- pre-pass: registry ----------
  const seenNames = new Map();
  const dupTop = (kind, name) => {
    const key = `${kind}:${name}`;
    if (seenNames.has(key)) err(`duplicate ${kind} '${name}'`);
    seenNames.set(key, true);
  };

  for (const decl of ast.decls) {
    at.line = decl.line ?? null;
    at.declaration = decl.name ?? null;
    // The native backend emits its own helpers and entry points with this
    // prefix (eig_mod, eig_cmp, eig_json_f64, eig_user_main, eig_sample_*,
    // eig_search_*). A user declaration with the same name produced a rustc
    // "duplicate definition" instead of a checker diagnostic.
    if (decl.name && /^eig_/.test(decl.name)) {
      err(`'${decl.name}': identifiers beginning with 'eig_' are reserved for the native backend`);
    }
    switch (decl.kind) {
      case 'Space': {
        dupTop('space', decl.name);
        ctx.spaces.set(decl.name, decl);
        const dimNames = new Set();
        for (const dim of decl.dims) {
          if (dimNames.has(dim.name)) err(`space '${decl.name}': duplicate dimension '${dim.name}'`);
          if (/^eig_/.test(dim.name)) err(`space '${decl.name}': dimension '${dim.name}' uses the reserved 'eig_' prefix`);
          dimNames.add(dim.name);
          if (dim.type && (dim.type.enum || dim.type.layout)) {
            const variants = dim.type.enum || dim.type.layout;
            const isLayout = Boolean(dim.type.layout);
            if (variants.length === 0) err(`space '${decl.name}': ${isLayout ? 'layout' : 'enum'} dimension '${dim.name}' has no variants`);
            if (isLayout) {
              const allowed = new Set(['aos', 'soa']);
              if (variants.length !== 2 || variants.some((v) => !allowed.has(v)) || new Set(variants).size !== 2) {
                err(`space '${decl.name}': layout dimension '${dim.name}' must declare exactly the variants { aos, soa }`);
              }
            }
            for (const v of variants) {
              if (ctx.enumLit.has(v) && ctx.enumLit.get(v) !== dim.name) {
                err(`enum variant '${v}' declared by both '${ctx.enumLit.get(v)}' and '${dim.name}'`);
              }
              ctx.enumLit.set(v, dim.name);
            }
            if (!ctx.enumTypes.has(dim.name)) {
              ctx.enumTypes.set(dim.name, { space: decl.name, dim: dim.name, variants: [...variants], layout: isLayout });
            }
            dim._type = { base: 'enum', enumType: dim.name, variants: [...variants], ...(isLayout ? { layout: true } : {}) };
          } else {
            dim._type = resolveTypeRef(dim.type, ctx, err, `space '${decl.name}' dimension '${dim.name}'`);
            // bool dimensions enumerate [false, true]; bounds are not part of
            // their meaning (see the parser note). Only int/real need them.
            if (dim._type.base !== 'bool') {
              const lo = foldConstant(dim.bounds?.lo);
              const hi = foldConstant(dim.bounds?.hi);
              if (lo === null || hi === null) {
                err(`space '${decl.name}': bounds of dimension '${dim.name}' must be compile-time constants`);
              } else if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
                err(`space '${decl.name}': bounds of dimension '${dim.name}' must be finite`);
              } else if (lo > hi) {
                err(`space '${decl.name}': dimension '${dim.name}' has empty range [${lo}, ${hi}]`);
              }
            }
          }
          if (!ctx.cfgFields.has(dim.name)) {
            ctx.cfgFields.set(dim.name, dim._type);
          } else if (typeToString(ctx.cfgFields.get(dim.name)) !== typeToString(dim._type)) {
            // Same rule as profile fields: constraint bodies are typed once
            // against the union of cfg fields, so a field with different
            // types in different spaces would be typed by declaration
            // order — silently unsound under one space, spuriously refused
            // under another. Refuse the conflict itself.
            err(`cfg field '${dim.name}' has conflicting types across spaces (${typeToString(ctx.cfgFields.get(dim.name))} vs ${typeToString(dim._type)}); a field name must have the same type in every space`);
          }
        }
        break;
      }
      case 'Budget': {
        dupTop('budget', decl.name);
        const limit = foldConstant(decl.limit);
        if (limit === null || !Number.isInteger(limit) || limit < 1) {
          err(`budget '${decl.name}': the limit must be a positive integer literal, got '${decl.limit ? describeExpr(decl.limit) : 'nothing'}'`);
          break;
        }
        ctx.budgets.set(decl.name, { name: decl.name, limit, decl });
        break;
      }
      case 'Quantity': {
        dupTop('quantity', decl.name);
        const dims = decl.dims || [];
        if (dims.length !== 1) {
          err(`quantity '${decl.name}': exactly one 'dimension' is required, found ${dims.length} — a quantity names one dimension`);
          break;
        }
        const d = dims[0];
        const dim = parseUnitChecked(d.unit, err, `quantity '${decl.name}' dimension '${d.name}'`);
        if (!dim) break;
        if (dim.size === 0) {
          err(`quantity '${decl.name}': dimension '${d.name}' is dimensionless ('${d.unit}'); a quantity states a dimension`);
          break;
        }
        d._type = T_NUM('real', dim, d.unit, unitScale(d.unit));
        ctx.quantities.set(decl.name, { name: decl.name, dimName: d.name, dim, unit: d.unit, decl });
        for (const fact of decl.facts || []) {
          const what = `quantity '${decl.name}' fact '${fact.name}'`;
          if (!fact.expr || fact.expr.kind !== 'Number') {
            err(`${what}: a fact's value must be a literal with its unit, e.g. '${fact.name} = 11.2 ${d.unit}'; a derived constant belongs in code`);
            continue;
          }
          const spelling = fact.unit || fact.expr.unit || null;
          if (!spelling) {
            err(`${what}: needs a unit — a quantity's constant is a dimensioned value, e.g. '${fact.name} = 11.2 ${d.unit}'`);
            continue;
          }
          const fdim = parseUnitChecked(spelling, err, what);
          if (!fdim) continue;
          const value = foldConstant(fact.expr);
          if (value === null || !Number.isFinite(value)) {
            err(`${what}: must be a finite compile-time constant`);
            continue;
          }
          if (!sameUnit(fdim, dim)) {
            err(`${what}: is ${spelling}, but the quantity is ${d.unit} — dimension mismatch`);
            continue;
          }
          if (ctx.consts.has(fact.name)) {
            err(`duplicate constant '${fact.name}' (declared by quantity '${ctx.consts.get(fact.name).quantity}')`);
            continue;
          }
          if (BUILTIN_NAMES.has(fact.name) || ctx.fns.has(fact.name) || ctx.enumLit.has(fact.name)) {
            err(`${what}: '${fact.name}' is already a ${BUILTIN_NAMES.has(fact.name) ? 'builtin' : 'function or enum variant'}; a constant may not shadow it`);
            continue;
          }
          ctx.consts.set(fact.name, { value, dim: fdim, unit: spelling, quantity: decl.name });
          fact._value = value;
          fact._type = T_NUM('real', fdim, spelling, unitScale(spelling));
        }
        break;
      }
      case 'Constraint':
        dupTop('constraint', decl.name);
        ctx.constraints.set(decl.name, decl);
        break;
      case 'Contract':
        dupTop('contract', decl.name);
        ctx.contracts.set(decl.name, decl);
        break;
      case 'Law':
        // Only the name is registered here: the invariant is typed against
        // `cfg`, and the union of cfg fields is not known until every space has
        // been seen, so the predicate is checked in the law pass below.
        dupTop('law', decl.name);
        ctx.laws.set(decl.name, decl);
        break;
      case 'Record': {
        dupTop('record', decl.name);
        const fields = new Map();
        for (const f of decl.fields) {
          if (fields.has(f.name)) err(`record '${decl.name}': duplicate field '${f.name}'`);
          f._type = resolveTypeRef(f.type, ctx, err, `record '${decl.name}' field '${f.name}'`);
          fields.set(f.name, f._type);
        }
        ctx.records.set(decl.name, fields);
        break;
      }
      case 'Fn':
      case 'Task': {
        dupTop('fn', decl.name);
        if (BUILTIN_NAMES.has(decl.name)) err(`function '${decl.name}' shadows a builtin`);
        const params = decl.params.map((p) => ({
          name: p.name,
          type: resolveTypeRef(p.type, ctx, err, `parameter '${p.name}' of '${decl.name}'`),
        }));
        const paramNames = new Set();
        for (const p of params) {
          if (paramNames.has(p.name)) err(`function '${decl.name}': duplicate parameter '${p.name}'`);
          paramNames.add(p.name);
        }
        // The entry point is called with no arguments by both engines; a
        // `main` with parameters bound nothing (interpreter printed
        // "undefined") and failed to link natively (rustc E0061).
        if (decl.name === 'main' && decl.params.length > 0) {
          err(`'main' is the entry point and takes no parameters (got ${decl.params.length})`);
        }
        const ret = decl.ret === null || decl.ret === undefined
          ? (decl.name === 'main' ? T_VOID() : null)
          : resolveTypeRef(decl.ret, ctx, err, `return type of '${decl.name}'`);
        ctx.fns.set(decl.name, { params, ret, decl });
        decl._sig = { params, ret };
        checkCapabilityList(decl.capabilities, `${decl.kind === 'Task' ? 'task' : 'function'} '${decl.name}'`);
        break;
      }
      case 'Service': {
        dupTop('service', decl.name);
        const methods = new Map();
        for (const m of decl.methods) {
          const params = m.params.map((p) => ({
            name: p.name,
            type: resolveTypeRef(p.type, ctx, err, `parameter '${p.name}' of service '${decl.name}.${m.name}'`),
          }));
          let ret = T_VOID();
          if (m.ret && m.ret !== 'void') {
            ret = resolveTypeRef(m.ret, ctx, err, `return type of service method '${decl.name}.${m.name}'`);
          }
          methods.set(m.name, { params, ret, decl: m });
          m._sig = { params, ret };
        }
        ctx.services.set(decl.name, methods);
        ctx.serviceDecls.set(decl.name, decl);
        checkCapabilityList(decl.capabilities, `service '${decl.name}'`);
        break;
      }
      case 'Store':
        dupTop('store', decl.name);
        ctx.stores.set(decl.name, decl);
        break;
      case 'Cost': {
        dupTop('cost', decl.name);
        if (!decl.unit || decl.unit.length === 0) {
          err(`cost model '${decl.name}': 'unit' must be a non-empty string naming what the objective counts`);
        }
        if (!decl.calibration || decl.calibration.length === 0) {
          err(`cost model '${decl.name}': 'calibration' must be a non-empty string (use \"none\" when uncalibrated)`);
        }
        // I5: a calibration claim is a measurement claim, so it carries its
        // provenance or it does not ship. `calibration: "none"` with
        // measurement metadata is the same dishonesty in reverse.
        const meta = [
          ['measured_on', typeof decl.measuredOn === 'string' && decl.measuredOn.length > 0],
          ['method', typeof decl.method === 'string' && decl.method.length > 0],
          ['samples', Number.isInteger(decl.samples) && decl.samples >= 1],
          ['uncertainty', typeof decl.uncertainty === 'number' && Number.isFinite(decl.uncertainty) && decl.uncertainty >= 0],
        ];
        if (decl.calibration && decl.calibration !== 'none') {
          for (const [field, ok] of meta) {
            if (!ok) {
              err(`cost model '${decl.name}': calibration '${decl.calibration}' is a measured claim, so it must declare ${field} (measured_on: "<where>", method: "<how>", samples: <positive int>, uncertainty: <non-negative number>)`);
            }
          }
        } else if (decl.calibration === 'none') {
          const present = meta.filter(([, ok]) => ok).map(([field]) => field);
          const rawPresent = ['measuredOn', 'method', 'samples', 'uncertainty'].filter((k) => decl[k] !== undefined);
          if (rawPresent.length > 0) {
            err(`cost model '${decl.name}': declares measurement metadata (${present.join(', ') || rawPresent.join(', ')}) but calibration is "none"; either calibrate it with measured_on/method/samples/uncertainty or drop the metadata`);
          }
        }
        if (decl.samples !== undefined && !(Number.isInteger(decl.samples) && decl.samples >= 1)) {
          err(`cost model '${decl.name}': 'samples' must be a positive integer, got ${decl.samples}`);
        }
        if (decl.uncertainty !== undefined && !(typeof decl.uncertainty === 'number' && Number.isFinite(decl.uncertainty) && decl.uncertainty >= 0)) {
          err(`cost model '${decl.name}': 'uncertainty' must be a finite non-negative number, got ${decl.uncertainty}`);
        }
        ctx.costs.set(decl.name, decl);
        break;
      }
      case 'Profile': {
        dupTop('profile', decl.name);
        const fields = new Map();
        const values = new Map();
        for (const f of decl.fields) {
          if (fields.has(f.name)) err(`profile '${decl.name}': duplicate field '${f.name}'`);
          const type = resolveTypeRef(f.type, ctx, err, `profile '${decl.name}' field '${f.name}'`);
          let value = null;
          if (f.expr && f.expr.kind === 'Bool') {
            if (type.base !== 'bool') err(`profile '${decl.name}': field '${f.name}' declares ${typeToString(type)} but has a bool value`);
            value = f.expr.value;
          } else {
            value = foldConstant(f.expr);
            if (value === null || !Number.isFinite(value)) {
              err(`profile '${decl.name}': field '${f.name}' must be a finite compile-time constant`);
              continue;
            }
            if (type.base === 'bool') err(`profile '${decl.name}': field '${f.name}' declares bool but has a numeric value`);
            else if (type.base === 'int' && !Number.isInteger(value)) err(`profile '${decl.name}': field '${f.name}' declares int but value ${value} is not an integer`);
            else if (type.base === 'int' && (value < -9223372036854775808 || value >= 9223372036854775808)) err(`profile '${decl.name}': field '${f.name}' declares int but value ${value} is outside the i64 range`);
            else if (!isNumeric(type)) err(`profile '${decl.name}': field '${f.name}' has unsupported type ${typeToString(type)} (profiles hold int/real/bool constants)`);
          }
          f._type = type;
          f._value = value;
          fields.set(f.name, type);
          values.set(f.name, value);
          if (!ctx.profileFields.has(f.name)) ctx.profileFields.set(f.name, type);
          else if (typeToString(ctx.profileFields.get(f.name)) !== typeToString(type)) {
            // Constraint bodies are type-checked once against the union of
            // profile fields, so a field whose type differs between
            // profiles would be typed by declaration order — silently
            // accepting dimensionally wrong code under one profile and
            // spuriously refusing valid code under another. Refuse the
            // conflict itself: a field name has one type in every profile.
            err(`profile field '${f.name}' has conflicting types across profiles (${typeToString(ctx.profileFields.get(f.name))} vs ${typeToString(type)}); a field name must have the same type in every profile`);
          }
        }
        ctx.profiles.set(decl.name, { fields, values, decl });
        break;
      }
      default:
        break;
    }
  }

  // A quantity's *name* is a type-level alias for a unit spelling, so it must
  // not be a unit (`real<km>` would silently mean the unit) and must not name a
  // record or enum type (`real<X>` would then be ambiguous to a reader).
  for (const q of ctx.quantities.values()) {
    if (UNIT_DIMS[q.name] || BASE_DIMS.has(q.name)) {
      err(`quantity '${q.name}': that name is already a unit; a quantity must be distinguishable from the unit it abbreviates`);
    }
    if (ctx.records.has(q.name)) err(`quantity '${q.name}': a record of the same name exists`);
    if (ctx.enumTypes.has(q.name)) err(`quantity '${q.name}': an enum dimension of the same name exists`);
  }

  // ---------- @derive Memo purity analysis ----------
  // A memoized function must be pure: no output, no admission/observation,
  // no service calls, no mutation — transitively through user functions.
  // The native backend enforces the same boundary by refusing services;
  // here the checker refuses to let a cache key stand in for effects.
  {
    const IMPURE_STMTS = new Set([
      'PrintStmt', 'Admit', 'Refuse', 'Observe', 'Fit', 'Replay', 'Provide',
      'race', 'par', 'Race', 'Par', 'Scope',
    ]);
    const KNOWN_DERIVES = new Set(['Memo', 'Serialize', 'Equal', 'Debug', 'Clone']);
    const walk = (node, visit) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
      visit(node);
      for (const [k, v] of Object.entries(node)) {
        if (k === '_type' || k === '_sig') continue;
        walk(v, visit);
      }
    };
    const callEdges = new Map();
    const impure = new Set();
    for (const [name, sig] of ctx.fns) {
      const edges = new Set();
      let direct = false;
      walk(sig.decl.body, (n) => {
        if (IMPURE_STMTS.has(n.kind)) direct = true;
        if (n.kind === 'Call') {
          if (n.callee?.kind === 'Ident') {
            const cn = n.callee.name;
            if (cn === 'print' || cn === 'push') direct = true;
            else if (ctx.fns.has(cn)) edges.add(cn);
            else if (!BUILTIN_NAMES.has(cn)) direct = true; // service/unknown: not provably pure
          } else if (n.callee?.kind === 'Field') {
            direct = true; // service method call
          }
        }
      });
      callEdges.set(name, edges);
      if (direct) impure.add(name);
      for (const d of sig.decl.derives || []) {
        if (!KNOWN_DERIVES.has(d)) warnings.push(`unknown @derive '${d}' on '${name}' (ignored)`);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [name, edges] of callEdges) {
        if (impure.has(name)) continue;
        for (const e of edges) {
          if (impure.has(e)) { impure.add(name); changed = true; break; }
        }
      }
    }
    for (const [name, sig] of ctx.fns) {
      if (!(sig.decl.derives || []).includes('Memo')) continue;
      if (impure.has(name)) {
        err(`@derive Memo on '${name}': function is not pure (it transitively calls print/push, admission/observation constructs, or service methods); memoization requires purity`);
      }
      for (const p of sig.params) {
        if (p.type.base === 'any') {
          err(`@derive Memo on '${name}': parameter '${p.name}' has no static type to key the cache`);
        }
      }
    }
  }

  // ---------- helpers bound to ctx/err ----------
  function literalAdopt(node, expected) {
    // Bare numeric literals adopt the expected dimension (and, for an
    // integer-valued literal, the expected base).
    const core = isLiteralish(node);
    if (!core || !isNumeric(expected)) return node;
    // A literal that already names a unit keeps it: `5 min` is a time in
    // minutes, and relabelling it as seconds would change the number 5.
    // The conversion (if one is needed) is inserted by `applyConversion`.
    if (literalUnit(node)) return node;
    if (expected.base === 'int') {
      if (!Number.isInteger(core.value)) {
        err(`literal ${core.value} cannot be an int`);
        return node;
      }
      // An integer-valued literal may adopt an int position only if every engine
      // can hold it *exactly*. i64 in Rust and C, but a double in the
      // interpreter: the two words disagree past 2^53, where the same source
      // literal printed one number in the interpreter and was refused by rustc in
      // the native backend (`9223372036854775807` printed 9223372036854776000).
      // Refusing here names the range instead of leaving the disagreement to a
      // backend, and the message says what to write instead.
      if (!Number.isSafeInteger(core.value)) {
        // The source digits are already gone by here (the parser read them into a
        // double), so the message names the range rather than echoing a number it
        // would have to round again.
        err(`this literal is outside the exact integer range (±2^53 = ±9007199254740991) that all engines share — an int here would print one number in the interpreter and fail to compile in the native backend; write it with a decimal point to make it a real (all three engines print the same digits for a real)`);
        // Typed as the position expects, so the reader gets one diagnostic about
        // the literal instead of that plus "expected int, got real".
        setTypeDeep(node, T_NUM('int', cloneDim(expected.dim), expected.unit, expected.scale));
        return node;
      }
      if (node._type?.base === 'real') {
        // e.g. 2.0 used where int expected: retype the core.
        setTypeDeep(node, T_NUM('int', cloneDim(expected.dim), expected.unit, expected.scale));
        return node;
      }
    }
    setTypeDeep(node, T_NUM(
      node._type?.base === 'real' && expected.base === 'real' ? 'real' : (node._type?.base || expected.base),
      cloneDim(expected.dim), expected.unit, expected.scale));
    if (expected.base === 'real') return promote(node, 'real');
    return node;
  }

  /**
   * Report array literals whose elements were written in different units and
   * that never met a declaration naming the element unit.
   *
   * `expect` clears `_unitMix` when it converts per element; reaching this
   * function with the flag still set means the program would have to pick a
   * unit by itself. That guess is exactly what `real<km> + real<m>` refuses.
   */
  function reportUnsettledArrays(node, seen = new Set()) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (node._unitMix) {
      node._unitMix = false;
      err('array literal mixes units; declare the element unit so the conversion can be inserted, '
        + "e.g. 'let xs: [real<km>; 3] = [...]'");
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith('_')) continue;
      if (Array.isArray(v)) v.forEach((x) => reportUnsettledArrays(x, seen));
      else if (v && typeof v === 'object') reportUnsettledArrays(v, seen);
    }
  }

  /** The unit a literal spells out (`5 min`), or null when it spells none. */
  function literalUnit(node) {
    if (!node) return null;
    if (typeof node.unit === 'string' && node.unit) return node.unit;
    if (node.kind === 'Cast') return literalUnit(node.expr);
    if (node.kind === 'Unary' && node.op === '-') return literalUnit(node.operand);
    return null;
  }

  function setTypeDeep(node, t) {
    node._type = t;
    if (node.kind === 'Cast') setTypeDeep(node.expr, node.expr._type?.base === 'real' || t.base === 'real' ? { ...node.expr._type, dim: cloneDim(t.dim), unit: t.unit, scale: t.scale } : t);
    else if (node.kind === 'Unary' && node.op === '-') setTypeDeep(node.operand, t);
  }

  function promote(node, toBase) {
    if (!node._type || node._type.base === toBase || node._type.base === 'any') return node;
    if (toBase === 'real' && node._type.base === 'int') {
      const cast = { kind: 'Cast', to: 'real', expr: node, _type: T_NUM('real', cloneDim(node._type.dim), node._type.unit, node._type.scale) };
      return cast;
    }
    return node;
  }

  // ---------------------------------------------------------- unit conversion
  //
  // The conversion itself is a node, not a runtime decision: the checker knows
  // both units at check time, so it inserts `value * factor` with a constant
  // factor and both engines execute the same single multiplication. That is the
  // same discipline as int->real promotion ("no implicit coercions downstream of
  // the checker"), and it is why `km`/`m` cannot drift between engines.

  /**
   * The factor taking a value of type `from` into type `to`.
   *
   * null  — no conversion needed (same unit, or the same scale under two
   *         spellings such as `J` and `N*m`);
   * false — a conversion *is* needed and the factor is not known; the error has
   *         been reported and the caller must leave the tree alone;
   * n     — multiply by n.
   */
  function conversionFactor(from, to, what) {
    if (!isNumeric(from) || !isNumeric(to)) return null;
    if (!from.dim || !to.dim) return null;
    if (!sameUnit(from.dim, to.dim)) return null; // dimension errors are the caller's
    if ((from.unit || null) === (to.unit || null)) return null;
    if (from.scale === null || from.scale === undefined || to.scale === null || to.scale === undefined) {
      const unknown = (from.scale === null || from.scale === undefined) ? from.unit : to.unit;
      err(`${what}: cannot convert ${unitLabel(from)} to ${unitLabel(to)} — no known conversion factor for '${unknown}'`);
      return false;
    }
    const factor = from.scale / to.scale;
    // Different spellings with the same scale (`J` and `N*m`, `m/s` and `m*s^-1`)
    // are the same numbers, so there is nothing to insert.
    return factor === 1 ? null : factor;
  }

  /** Wrap `node` in an explicit conversion, or report why it cannot be done. */
  function applyConversion(node, expected, what) {
    const factor = conversionFactor(node._type, expected, what);
    if (factor === null || factor === false) return node;
    if (expected.base === 'int') {
      err(`${what}: converting ${unitLabel(node._type)} to ${unitLabel(expected)} would scale an integer; declare the target as real`);
      return node;
    }
    return {
      kind: 'Convert',
      expr: node,
      factor,
      from: node._type.unit || null,
      to: expected.unit || null,
      _type: T_NUM(expected.base, cloneDim(expected.dim), expected.unit, expected.scale),
    };
  }

  /**
   * Refuse `a + b` (or `%`) across two units of the same dimension.
   *
   * Exactly one unit normally survives such an operation, so the checker would
   * be guessing which one the author meant — and the guess hides a factor of
   * 1000 inside a result. The message carries a concrete repair, using the
   * right operand's own text so it can be pasted back into the program.
   *
   * @returns {boolean} true when a diagnostic was emitted.
   */
  function refuseUnitMix(op, lt, rt, rightNode) {
    if ((lt.unit || null) === (rt.unit || null)) return false;
    // Same scale under a different spelling (`J` vs `N*m`) is the same number.
    if (lt.scale !== null && rt.scale !== null && lt.scale === rt.scale) return false;
    const targetUnit = lt.unit || rt.unit || 'target';
    const stem = rightNode && rightNode.kind === 'Ident' ? rightNode.name : 'rhs';
    const value = rightNode ? describeExpr(rightNode) : '…';
    // The suggested binding must be an identifier: a unit like `km/s` is not.
    // `b_in_km/s` was advice nobody could paste back.
    const unitTag = targetUnit.replace(/\^/g, '').replace(/[*/]/g, '_per_').replace(/[^A-Za-z0-9_]/g, '');
    const hint = `let ${stem}_in_${unitTag}: ${unitLabel(lt)} = ${value}`;
    err(`operator '${op}': cannot combine ${unitLabel(lt)} and ${unitLabel(rt)} — same dimension, different units; convert one of them first, e.g. '${hint}'`);
    return true;
  }

  /**
   * Unify the element types of an array literal.
   *
   * The rules are the scalar rules, applied pairwise: the same dimension, the
   * same unit (or a conversion the author must write, because picking a unit
   * silently is a guess), and int widening to real when the literal mixes
   * both. An enum variant is normalised to its enum type, which is what the
   * native backend stores (`&'static str`).
   */
  function unifyArrayElements(types) {
    let acc = null;
    let bad = false;
    let mixedUnits = false;
    for (let i = 0; i < types.length; i++) {
      const t = types[i];
      if (!t || t.base === 'any') continue;
      if (!acc) { acc = t; continue; }
      if (isNumeric(acc) && isNumeric(t)) {
        if (acc.dim && t.dim && !sameUnit(acc.dim, t.dim)) {
          err(`array literal: element ${i} is ${unitLabel(t)}, but element 0 is ${unitLabel(acc)} — dimension mismatch`);
          bad = true;
          continue;
        }
        const accUnit = acc.unit || null;
        const tUnit = t.unit || null;
        if (accUnit !== tUnit && acc.scale !== t.scale) {
          // The elements are written in different units of the same dimension.
          // If a declaration names the element unit, the conversion is not a
          // guess and `expect` inserts it per element; without one, the array
          // is refused (see `reportUnsettledArrays`).
          mixedUnits = true;
          continue;
        }
        if (acc.base === 'int' && t.base === 'real') acc = t;
        continue;
      }
      const enumish = (x) => x.base === 'enumlit' || x.base === 'enum';
      if (enumish(acc) && enumish(t) && acc.enumType === t.enumType) continue;
      if (typeToString(acc) !== typeToString(t)) {
        err(`array literal: element ${i} is ${typeToString(t)}, but element 0 is ${typeToString(acc)}`);
        bad = true;
      }
    }
    if (acc && acc.base === 'enumlit') {
      const known = ctx.enumTypes.get(acc.enumType);
      return { elem: { base: 'enum', enumType: acc.enumType, variants: known ? [...known.variants] : [] }, bad, mixedUnits };
    }
    return { elem: acc || T_ANY_DIFF(), bad, mixedUnits };
  }

  // Check `node` against `expected`; returns possibly-wrapped node.
  function expect(node, expected, what, env, opaque) {
    let out = checkExpr(node, env, opaque);
    const t = out._type;
    if (!t || t.base === 'any' || expected.base === 'any') return out;
    if (isNumeric(expected) && isNumeric(t)) {
      out = literalAdopt(out, expected);
      const t2 = out._type;
      if (t2.dim && expected.dim && !sameUnit(t2.dim, expected.dim)) {
        err(`${what}: dimension mismatch — expected ${typeToString(expected)}, got ${typeToString(t2)}`);
        return out;
      }
      const promoted = expected.base === 'real' && t2.base === 'int' ? promote(out, 'real') : out;
      if (expected.base === 'int' && t2.base === 'real') {
        err(`${what}: expected int, got real (${typeToString(t2)})`);
        return promoted;
      }
      return applyConversion(promoted, expected, what);
    }
    // Arrays unify element-wise. A literal adopts the expected element type
    // (so `[1, 2, 3]` fits `[real; 3]` with the same Cast nodes a scalar
    // would get), a differing unit converts once per element, and a wrong
    // length is refused rather than resized.
    if (expected.base === 'array' && t.base === 'array') {
      if (out._badArray) return out;
      if (out._unitMix && out.kind === 'ArrayLit' && isNumeric(expected.elem)) {
        // The declaration names the element unit, so this is the same
        // unambiguous conversion a scalar annotation performs — one Convert
        // node per element, executed identically by both engines.
        out.elements = out.elements.map((el) => applyConversion(
          isNumeric(el._type) && expected.elem.base === 'real' && el._type.base === 'int'
            ? promote(el, 'real')
            : el,
          expected.elem,
          what,
        ));
        out._unitMix = false;
        out._type = arrayType(expected.elem, expected.size);
        return out;
      }
      if (t.size !== expected.size) {
        err(`${what}: expected ${typeToString(expected)}, got ${typeToString(t)}`);
        return out;
      }
      if (out.kind === 'ArrayLit') {
        out.elements = out.elements.map((el) => {
          if (!isNumeric(expected.elem) || !isNumeric(el._type)) return el;
          let e = literalAdopt(el, expected.elem);
          if (expected.elem.base === 'real' && e._type && e._type.base === 'int') e = promote(e, 'real');
          if (e._type && e._type.dim && expected.elem.dim && !sameUnit(e._type.dim, expected.elem.dim)) {
            err(`${what}: element dimension mismatch — expected ${typeToString(expected.elem)}, got ${typeToString(e._type)}`);
            return e;
          }
          return applyConversion(e, expected.elem, what);
        });
        out._type = arrayType(expected.elem, expected.size);
        return out;
      }
      if (typeToString(t.elem) !== typeToString(expected.elem)) {
        err(`${what}: expected ${typeToString(expected)}, got ${typeToString(t)}`);
        return out;
      }
      return out;
    }
    if (expected.base === 'array' && t.base !== 'array' && t.base !== 'any') {
      err(`${what}: expected ${typeToString(expected)}, got ${typeToString(t)}`);
      return out;
    }
    if (expected.base === 'enum' && t.base === 'enumlit') {
      if (t.enumType !== expected.enumType) {
        err(`${what}: expected a '${expected.enumType}' variant, got '${t.enumType}' variant`);
      }
      return out;
    }
    if (expected.base === t.base) {
      if (t.base === 'record' && t.record !== expected.record) {
        err(`${what}: expected ${expected.record}, got ${t.record}`);
      } else if (t.base === 'named' && t.name !== expected.name) {
        err(`${what}: expected ${expected.name}, got ${t.name}`);
      } else if (t.base === 'enum' && t.enumType !== expected.enumType) {
        err(`${what}: expected '${expected.enumType}' value, got '${t.enumType}'`);
      }
      return out;
    }
    err(`${what}: expected ${typeToString(expected)}, got ${typeToString(t)}`);
    return out;
  }

  /**
   * `[1]` / `[1].f` — the path *before* `stopAt`, for a message that names the
   * storage being written rather than the step that failed: `m[1][5]` out of
   * bounds says `'m'[1]`, because that is the array whose length was violated.
   */
  function pathSoFar(node, stopAt) {
    let out = '';
    for (const step of node.steps) {
      if (step === stopAt) break;
      if (step.k === 'index') {
        const k = foldConstant(step.expr);
        out += `[${k === null ? '' : k}]`;
      } else {
        out += `.${step.name}`;
      }
    }
    return out;
  }

  function checkExpr(node, env, opaque = false) {
    switch (node.kind) {
      case 'Number': {
        // Base follows spelling first (`1.0`, `1e21` are real), then range: an
        // integer literal that no engine can hold *exactly* is real, because
        // typing it `int` made the engines disagree about the same value. The
        // range is the safe-integer range, not i64: the interpreter's numbers are
        // IEEE doubles, so `9223372036854775807` is 9223372036854775808 there,
        // printed as two different digits by the two engines and refused by
        // rustc in the native backend. i64 is exactly representable only up to
        // 2^53 in a double, which is 9007199254740991. Context adoption (a
        // literal taking the dimension/base its position expects) still applies
        // afterwards, via literalAdopt/promote, so `let x: int = …` is still
        // refused by name rather than typed real behind the reader's back.
        const exactInt = Number.isSafeInteger(node.value);
        node._type = (node.isReal || !exactInt) ? T_REAL() : T_INT();
        // A literal may name its own unit (`5 min`, `9800 km`). Its type is then
        // that unit — not the position's — so a differing target converts at the
        // boundary rather than reinterpreting the number.
        if (node.unit) {
          // A number written with a unit is a measurement, so it is real: an
          // `int<km>` would refuse every conversion for fear of truncation, and
          // `1 km + 1 m` is a question about units, not about integers.
          const dim = parseUnitChecked(node.unit, err, `literal '${node.value} ${node.unit}'`);
          node._type = T_NUM('real', dim || dimless(), node.unit, dim ? unitScale(node.unit) : null);
        }
        return node;
      }
      case 'String': node._type = T_STRING(); return node;
      case 'Bool': node._type = T_BOOL(); return node;
      case 'Convert': {
        // Already inserted by a previous check pass; re-checking must not scale
        // it twice (the factor is a property of the node, not of the pass).
        node.expr = checkExpr(node.expr, env, opaque);
        node._type = T_NUM(node._type.base, cloneDim(node._type.dim), node._type.unit, node._type.scale);
        return node;
      }
      case 'Cast': {
        node.expr = checkExpr(node.expr, env, opaque);
        node._type = T_NUM(node.to, cloneDim(node.expr._type?.dim), node.expr._type?.unit, node.expr._type?.scale);
        return node;
      }
      case 'Ident': {
        if (node.name === 'PI') { node._type = T_REAL(); return node; }
        if (env && env.has(node.name)) { node._type = env.get(node.name); return node; }
        // A local shadows a quantity constant; the constant is the fallback, so
        // `let escape = 0.0` inside a function means the local, not the fact.
        if (ctx.consts.has(node.name)) {
          // A quantity fact is a constant: substitute it as a literal carrying
          // its unit, so every engine sees a number and conversions are the
          // same ones a written literal would get.
          const c = ctx.consts.get(node.name);
          return {
            kind: 'Number',
            value: c.value,
            isReal: true,
            unit: c.unit,
            line: node.line,
            _type: T_NUM('real', c.dim, c.unit, unitScale(c.unit)),
            _fromConstant: c.quantity,
          };
        }
        if (ctx.enumLit.has(node.name)) {
          node._type = { base: 'enumlit', enumType: ctx.enumLit.get(node.name) };
          return node;
        }
        if (opaque) { node._type = T_ANY; return node; }
        if (BUILTIN_NAMES.has(node.name) || ctx.fns.has(node.name)) {
          err(`function '${node.name}' used as a value`);
          node._type = T_ANY_DIFF();
          return node;
        }
        err(`unbound identifier '${node.name}'`);
        node._type = T_ANY_DIFF();
        return node;
      }
      case 'Unary': {
        if (node.op === '!') {
          node.operand = expect(node.operand, T_BOOL(), `operand of '!'`, env, opaque);
          node._type = T_BOOL();
          return node;
        }
        node.operand = checkExpr(node.operand, env, opaque);
        const t = node.operand._type;
        if (t?.base === 'any') { node._type = T_ANY; return node; }
        if (!isNumeric(t)) {
          err(`unary '-' requires a number, got ${typeToString(t)}`);
          node._type = T_ANY_DIFF();
          return node;
        }
        node._type = t;
        return node;
      }
      case 'Binary': return checkBinary(node, env, opaque);
      case 'Field': {
        node.object = checkExpr(node.object, env, opaque);
        const t = node.object._type;
        if (t?.base === 'any') { node._type = T_ANY; return node; }
        if (t?.base === 'record') {
          const fields = ctx.records.get(t.record);
          if (!fields || !fields.has(node.field)) {
            err(`record '${t.record}' has no field '${node.field}'`);
            node._type = T_ANY_DIFF();
            return node;
          }
          node._type = fields.get(node.field);
          return node;
        }
        if (t?.base === 'cfg') {
          const scope = t.space ? ctx.spaces.get(t.space) : null;
          const pool = scope
            ? new Map(scope.dims.map((d) => [d.name, d._type]))
            : ctx.cfgFields;
          if (!pool.has(node.field)) {
            err(`cfg has no dimension '${node.field}'`);
            node._type = T_ANY_DIFF();
            return node;
          }
          node._type = pool.get(node.field);
          return node;
        }
        if (t?.base === 'profile') {
          const pool = t.profileName
            ? ctx.profiles.get(t.profileName)?.fields
            : ctx.profileFields;
          if (!pool || !pool.has(node.field)) {
            err(`profile has no field '${node.field}'`);
            node._type = T_ANY_DIFF();
            return node;
          }
          node._type = pool.get(node.field);
          return node;
        }
        if (t?.base === 'service') {
          err(`service method '${node.field}' used as a value`);
          node._type = T_ANY_DIFF();
          return node;
        }
        err(`field access '.${node.field}' on ${typeToString(t)}`);
        node._type = T_ANY_DIFF();
        return node;
      }
      case 'ArrayLit': {
        if (!node.elements || node.elements.length === 0) {
          err('array literal is empty; an array has a fixed length of at least 1');
          node._type = arrayType(T_ANY_DIFF(), 0);
          node._badArray = true;
          return node;
        }
        node.elements = node.elements.map((e) => checkExpr(e, env, opaque));
        const { elem, bad, mixedUnits } = unifyArrayElements(node.elements.map((e) => e._type));
        if (bad) {
          // One mistake, one diagnostic: downstream `expect`s must not pile on.
          node._type = arrayType(T_ANY_DIFF(), node.elements.length);
          node._badArray = true;
          return node;
        }
        // A mixed int/real literal widens to real, exactly as `1 + 2.0` does.
        if (isNumeric(elem) && elem.base === 'real') {
          node.elements = node.elements.map((e) => {
            let x = literalAdopt(e, elem);
            if (x._type && x._type.base === 'int') x = promote(x, 'real');
            return x;
          });
        }
        if (elem && !allowedArrayElem(elem)) {
          err(`array literal: ${ARRAY_ELEM_REASON}; got ${typeToString(elem)}`);
          node._type = arrayType(T_ANY_DIFF(), node.elements.length);
          node._badArray = true;
          return node;
        }
        node._type = arrayType(elem, node.elements.length);
        if (mixedUnits) node._unitMix = true;
        return node;
      }
      case 'Index': {
        node.object = checkExpr(node.object, env, opaque);
        node.index = checkExpr(node.index, env, opaque);
        const ot = node.object._type;
        const it = node.index._type;
        const k = foldConstant(node.index);
        if (it && isNumeric(it) && it.base === 'real') {
          // A fractional or dimensioned index is one mistake with one name; it
          // is not an int/real conversion the way a value position is.
          err(`array index must be an integer, got ${k !== null ? k : typeToString(it)}`);
          node.index._type = T_ANY_DIFF();
        } else if (it && it.base !== 'any' && !(isNumeric(it) && it.base === 'int')) {
          err(`array index must be an integer, got ${typeToString(it)}`);
          node.index._type = T_ANY_DIFF();
        }
        if (ot && ot.base === 'array') {
          node._type = ot.elem;
          if (k !== null && Number.isInteger(k) && (k < 0 || k >= ot.size)) {
            err(`index ${k} is out of bounds for ${typeToString(ot)}; valid indices are 0..${ot.size - 1}`);
          }
        } else if (ot && ot.base !== 'any') {
          err(`indexing requires an array, got ${typeToString(ot)}`);
          node._type = T_ANY_DIFF();
        } else {
          node._type = T_ANY_DIFF();
        }
        return node;
      }
      case 'Range': {
        node.lo = expect(node.lo, T_INT(), 'range lower bound', env, opaque);
        node.hi = expect(node.hi, T_INT(), 'range upper bound', env, opaque);
        node._type = T_RANGE();
        return node;
      }
      case 'RecordLit': {
        const fields = ctx.records.get(node.name);
        if (!fields) {
          err(`unknown record type '${node.name}'`);
          for (const f of node.fields) f.expr = checkExpr(f.expr, env, opaque);
          node._type = T_ANY_DIFF();
          return node;
        }
        const seen = new Set();
        for (const f of node.fields) {
          if (seen.has(f.name)) err(`record literal '${node.name}': duplicate field '${f.name}'`);
          seen.add(f.name);
          if (!fields.has(f.name)) {
            err(`record '${node.name}' has no field '${f.name}'`);
            f.expr = checkExpr(f.expr, env, opaque);
          } else {
            f.expr = expect(f.expr, fields.get(f.name), `field '${f.name}' of '${node.name}'`, env, opaque);
          }
        }
        for (const required of fields.keys()) {
          if (!seen.has(required)) err(`record literal '${node.name}' is missing field '${required}'`);
        }
        // Canonical field order: declaration order, not the order the literal
        // spells them. The text contract prints fields in declaration order, and
        // the interpreter builds its record value by walking this list, so one
        // canonical order here is what makes `P { y: 1.5, x: 2 }` and
        // `P { x: 2, y: 1.5 }` print the same bytes in all three engines.
        if (node.fields.length === fields.size) {
          const byName = new Map(node.fields.map((f) => [f.name, f]));
          node.fields = [...fields.keys()].map((name) => byName.get(name)).filter(Boolean);
        }
        node._type = { base: 'record', record: node.name };
        return node;
      }
      // `replay log` in expression position: the chain head as an int, or 0 for
      // an empty log (docs/SYNTAX-v0.2.md §4.10). A replay that cannot verify the
      // chain stops the run before it has a value to give.
      case 'Replay': {
        if (!ctx.stores.has(node.store)) err(`replay of unknown store '${node.store}'`);
        node._type = T_INT();
        return node;
      }
      case 'Call': return checkCall(node, env, opaque);
      default:
        err(`checker: unsupported expression kind '${node.kind}'`);
        node._type = T_ANY_DIFF();
        return node;
    }
  }

  function T_ANY_DIFF() { return { base: 'any' }; }

  function unifyNumericPair(node, env, opaque, op) {
    // Returns [leftNode, rightNode, promotedType|null]. Handles literal
    // dimension adoption and int->real promotion for binary operators.
    let l = checkExpr(node.left, env, opaque);
    let r = checkExpr(node.right, env, opaque);
    const lt = l._type, rt = r._type;
    if (lt?.base === 'any' || rt?.base === 'any') return [l, r, T_ANY];
    if (!isNumeric(lt) || !isNumeric(rt)) {
      err(`operator '${op}' requires numbers, got ${typeToString(lt)} and ${typeToString(rt)}`);
      return [l, r, T_ANY];
    }
    if (!sameUnit(lt.dim, rt.dim)) {
      if (isLiteralish(l)) { l = literalAdopt(l, rt); }
      else if (isLiteralish(r)) { r = literalAdopt(r, lt); }
    }
    const base = (lt.base === 'real' || rt.base === 'real') ? 'real' : 'int';
    if (base === 'real') {
      l = promote(l, 'real');
      r = promote(r, 'real');
    }
    return [l, r, T_NUM(base, cloneDim(l._type.dim), l._type.unit, l._type.scale)];
  }

  function checkBinary(node, env, opaque) {
    const op = node.op;
    if (op === '&&' || op === '||') {
      node.left = expect(node.left, T_BOOL(), `left operand of '${op}'`, env, opaque);
      node.right = expect(node.right, T_BOOL(), `right operand of '${op}'`, env, opaque);
      node._type = T_BOOL();
      return node;
    }
    if (op === '==' || op === '!=') {
      let l = checkExpr(node.left, env, opaque);
      let r = checkExpr(node.right, env, opaque);
      const lt = l._type, rt = r._type;
      if (lt?.base === 'any' || rt?.base === 'any') { node.left = l; node.right = r; node._type = T_BOOL(); return node; }
      if (isNumeric(lt) && isNumeric(rt)) {
        const [l2, r2] = unifyNumericPair(node, env, opaque, op);
        node.left = l2;
        node.right = (l2._type?.base === 'any') ? r2 : applyConversion(r2, l2._type, `right operand of '${op}'`);
        if (!sameUnit(l2._type.dim, r2._type.dim)) {
          err(`operator '${op}': dimension mismatch — ${typeToString(l2._type)} vs ${typeToString(r2._type)}`);
        }
        node._type = T_BOOL();
        return node;
      }
      const enumCombo = (a, b) =>
        (a.base === 'enum' || a.base === 'enumlit') && (b.base === 'enum' || b.base === 'enumlit');
      if (enumCombo(lt, rt)) {
        if (lt.enumType !== rt.enumType) err(`operator '${op}': cannot compare '${lt.enumType}' with '${rt.enumType}'`);
      } else if (lt.base !== rt.base ||
                 (lt.base === 'record' && lt.record !== rt.record) ||
                 (lt.base === 'named' && lt.name !== rt.name) ||
                 (lt.base === 'service')) {
        err(`operator '${op}': cannot compare ${typeToString(lt)} with ${typeToString(rt)}`);
      }
      node.left = l; node.right = r;
      node._type = T_BOOL();
      return node;
    }
    if (op === '<' || op === '>' || op === '<=' || op === '>=') {
      const [l, r, promoted] = unifyNumericPair(node, env, opaque, op);
      node.left = l;
      // A comparison produces a boolean, so converting one side into the other's
      // unit changes no stored number — it is a statement about the same
      // physical quantities. This is what makes `cfg.x > 0.5 km` mean what it
      // says when `cfg.x` is typed in metres.
      node.right = promoted === T_ANY ? r : applyConversion(r, l._type, `right operand of '${op}'`);
      if (promoted !== T_ANY && !sameUnit(l._type.dim, r._type.dim)) {
        err(`operator '${op}': dimension mismatch — ${typeToString(l._type)} vs ${typeToString(r._type)}`);
      }
      node._type = T_BOOL();
      return node;
    }
    if (op === '+' || op === '-') {
      const [l, r, promoted] = unifyNumericPair(node, env, opaque, op);
      node.left = l; node.right = r;
      if (promoted !== T_ANY && !sameUnit(l._type.dim, r._type.dim)) {
        err(`operator '${op}': dimension mismatch — ${typeToString(l._type)} and ${typeToString(r._type)} cannot be combined`);
        node._type = T_ANY_DIFF();
        return node;
      }
      // Unlike a comparison, `+` produces a number, and which unit that number
      // is in is a decision. The checker refuses to make it silently: the
      // difference between `1 km` and `1 m` is a factor of 1000 hidden inside a
      // result, which is exactly the class of bug units exist to prevent.
      // (Same scale under a different spelling — `J` vs `N*m` — is the same
      // number and passes.)
      if (promoted !== T_ANY) refuseUnitMix(op, l._type, r._type, node.right);
      node._type = promoted === T_ANY ? T_ANY : promoted;
      return node;
    }
    if (op === '*') {
      let l = checkExpr(node.left, env, opaque);
      let r = checkExpr(node.right, env, opaque);
      if (l._type?.base === 'any' || r._type?.base === 'any') { node.left = l; node.right = r; node._type = T_ANY; return node; }
      if (!isNumeric(l._type) || !isNumeric(r._type)) {
        err(`operator '*': requires numbers, got ${typeToString(l._type)} and ${typeToString(r._type)}`);
        node._type = T_ANY_DIFF(); node.left = l; node.right = r; return node;
      }
      const base = (l._type.base === 'real' || r._type.base === 'real') ? 'real' : 'int';
      if (base === 'real') { l = promote(l, 'real'); r = promote(r, 'real'); }
      node.left = l; node.right = r;
      node._type = T_NUM(base, addUnit(l._type.dim, r._type.dim),
        mulUnitStr(l._type.unit, r._type.unit),
        mulScale(l._type.scale, r._type.scale));
      return node;
    }
    if (op === '/') {
      let l = checkExpr(node.left, env, opaque);
      let r = checkExpr(node.right, env, opaque);
      if (l._type?.base === 'any' || r._type?.base === 'any') { node.left = l; node.right = r; node._type = T_ANY; return node; }
      if (!isNumeric(l._type) || !isNumeric(r._type)) {
        err(`operator '/': requires numbers, got ${typeToString(l._type)} and ${typeToString(r._type)}`);
        node._type = T_ANY_DIFF(); node.left = l; node.right = r; return node;
      }
      l = promote(l, 'real'); r = promote(r, 'real');
      node.left = l; node.right = r;
      node._type = T_NUM('real', subUnit(l._type.dim, r._type.dim),
        divUnitStr(l._type.unit, r._type.unit),
        divScale(l._type.scale, r._type.scale));
      return node;
    }
    if (op === '%') {
      node.left = expect(node.left, T_INT(), `left operand of '%'`, env, opaque);
      node.right = expect(node.right, T_INT(), `right operand of '%'`, env, opaque);
      if (node.left._type.base !== 'any' && node.right._type.base !== 'any' &&
          !sameUnit(node.left._type.dim, node.right._type.dim)) {
        err(`operator '%': dimension mismatch — ${typeToString(node.left._type)} vs ${typeToString(node.right._type)}`);
      }
      // A literal zero divisor is a definite error. A variable divisor that
      // happens to be zero is a *runtime* error in both engines (the
      // interpreter raises, the native backend calls eig_mod which panics):
      // previously rustc refused the literal case outright and the variable
      // case silently produced NaN (interpreter) or a panic (native).
      const divisor = foldConstant(node.right);
      if (divisor === 0) err(`operator '%': divisor is zero`);
      node._type = T_NUM('int', cloneDim(node.left._type.dim), node.left._type.unit, node.left._type.scale);
      return node;
    }
    err(`checker: unknown operator '${op}'`);
    node._type = T_ANY_DIFF();
    return node;
  }

  function checkCall(node, env, opaque) {
    const callee = node.callee;
    const arity = (want, name) => {
      if (node.args.length !== want) err(`call to '${name}': expected ${want} argument(s), got ${node.args.length}`);
    };
    if (callee.kind === 'Ident' && BUILTIN_NAMES.has(callee.name)) {
      return checkBuiltinCall(node, callee.name, env, opaque);
    }
    if (callee.kind === 'Ident' && ctx.fns.has(callee.name)) {
      const sig = ctx.fns.get(callee.name);
      // `requires` on a function is both a precondition for entering it and the
      // authority its body holds. Without the precondition a body that holds
      // nothing could hand authority *up* to a callee that declares more —
      // amplification, which is the one thing a capability rule must not allow.
      checkGating(sig.decl && sig.decl.capabilities,
        `${sig.service ? 'service' : 'function'} '${sig.service ? `${sig.service}.` : ''}${callee.name}'`);
      arity(sig.params.length, callee.name);
      node.args = node.args.map((a, i) =>
        i < sig.params.length ? expect(a, sig.params[i].type, `argument ${i + 1} ('${sig.params[i].name}') of '${callee.name}'`, env, opaque) : checkExpr(a, env, opaque));
      node._type = sig.ret || T_VOID();
      return node;
    }
    if (callee.kind === 'Field') {
      // Service method call: svcName.method(args)
      const obj = callee.object;
      if (obj.kind === 'Ident' && ctx.services.has(obj.name)) {
        const method = ctx.services.get(obj.name).get(callee.field);
        if (!method) err(`service '${obj.name}' has no method '${callee.field}'`);
        else {
          // A gated service is callable only where its capabilities are held.
          const svcDecl = ctx.serviceDecls.get(obj.name);
          checkGating(svcDecl && svcDecl.capabilities,
            `service '${obj.name}' method '${callee.field}'`);
          arity(method.params.length, `${obj.name}.${callee.field}`);
          node.args = node.args.map((a, i) =>
            i < method.params.length ? expect(a, method.params[i].type, `argument ${i + 1} of '${obj.name}.${callee.field}'`, env, opaque) : checkExpr(a, env, opaque));
          node._type = method.ret;
          return node;
        }
        node._type = T_ANY_DIFF();
        return node;
      }
      node.callee.object = checkExpr(callee.object, env, opaque);
      err(`only named functions and service methods can be called`);
      node._type = T_ANY_DIFF();
      return node;
    }
    if (callee.kind === 'Ident') {
      if (opaque) { node._type = T_ANY; return node; }
      err(env && env.has(callee.name)
        ? `'${callee.name}' is a value, not a function`
        : `unknown function '${callee.name}'`);
      node._type = T_ANY_DIFF();
      return node;
    }
    err(`unsupported call target`);
    node._type = T_ANY_DIFF();
    return node;
  }

  // Fail-closed numeric argument typing for builtins (H0).
  //
  // Before this, every builtin's fallback branch assigned `{base:'any'}`
  // without a diagnostic, so `abs("hello")`, `sqrt(true)`, `floor("x")`,
  // `sin("x")` and `pow("x", 2)` passed `eigenstate check` with no error and
  // only failed later inside rustc (or produced NaN in the interpreter).
  //
  // A *known* non-numeric argument is now an error. Two cases stay
  // tolerated, both deliberate and documented (SYNTAX-v0.2 §5):
  //   * `any` — indexing and other constructs outside the typed core;
  //   * opaque mode — contract/law/budget bodies, which are declarations of
  //     intent and tolerate free identifiers.
  // Returns the argument type when numeric, else null.
  function numericArgOf(node, builtin) {
    const t = node ? node._type : null;
    if (!t || t.base === 'any') return null;
    if (!isNumeric(t)) {
      err(`builtin '${builtin}': expected a numeric argument, got ${typeToString(t)}`);
      return null;
    }
    return t;
  }

  // The text contract, in one place (docs/ESIR-v0.2.md §1.26 and §1.27). It is
  // now total over values, so there is exactly one thing `print` cannot take: a
  // call that returns nothing.
  //
  //   int / real / bool / string / enum   as itself (the scalar printers)
  //   [v, w, …]                            brackets and ", ", each element by these rules
  //   { f: v, g: w }                       braces, field names in DECLARATION order
  //
  // Every engine implements the same recursion, which is why a record inside an
  // array inside a record is one rule and not a special case. While the recursion
  // did not exist, this function was the refusal that kept the engines from
  // disagreeing (the interpreter would have printed `[object Object]` and Rust its
  // Debug form); the agreement is now measured in tests/aggregate_text.test.mjs.
  function printableType(t) {
    if (!t) return true;
    return t.base !== 'void';
  }

  function requirePrintable(node, where) {
    const t = node ? node._type : null;
    if (printableType(t)) return;
    err(`${where}: cannot print a value of type ${typeToString(t)}` +
        (t.base === 'void' ? ' (the call returns no value)' : ''));
  }

  // A void expression cannot be bound: `let x = f()` where `f` returns
  // nothing made the interpreter bind null and the native backend emit a
  // `()` binding that only rustc rejected.
  function requireValue(node, where) {
    const t = node ? node._type : null;
    if (t && t.base === 'void') err(`${where}: expression has no value (function returns nothing)`);
  }

  function checkBuiltinCall(node, name, env, opaque) {
    const arity = (want) => {
      if (node.args.length !== want) err(`call to builtin '${name}': expected ${want} argument(s), got ${node.args.length}`);
    };
    switch (name) {
      case 'abs': {
        arity(1);
        node.args = node.args.map((a) => checkExpr(a, env, opaque));
        const t = numericArgOf(node.args[0], name);
        if (t) node._type = T_NUM(t.base, cloneDim(t.dim), t.unit, t.scale);
        else node._type = T_ANY_DIFF();
        return node;
      }
      case 'min': case 'max': {
        arity(2);
        let l = node.args[0] ? checkExpr(node.args[0], env, opaque) : null;
        let r = node.args[1] ? checkExpr(node.args[1], env, opaque) : null;
        const lt = numericArgOf(l, name);
        const rt = numericArgOf(r, name);
        if (lt && rt) {
          if (!sameUnit(l._type.dim, r._type.dim)) {
            if (isLiteralish(l)) l = literalAdopt(l, r._type);
            else if (isLiteralish(r)) r = literalAdopt(r, l._type);
          }
          if (!sameUnit(l._type.dim, r._type.dim)) err(`builtin '${name}': dimension mismatch — ${typeToString(l._type)} vs ${typeToString(r._type)}`);
          const base = (l._type.base === 'real' || r._type.base === 'real') ? 'real' : 'int';
          if (base === 'real') { l = promote(l, 'real'); r = promote(r, 'real'); }
          // `min(a, b)`/`max(a, b)` compare, so a differing unit is converted
          // into the first argument's unit rather than changing either number.
          r = applyConversion(r, l._type, `second argument of '${name}'`);
          node.args = [l, r];
          node._type = T_NUM(base, cloneDim(l._type.dim), l._type.unit, l._type.scale);
        } else node._type = T_ANY_DIFF();
        return node;
      }
      case 'floor': case 'ceil': case 'round': {
        arity(1);
        node.args = node.args.map((a) => checkExpr(a, env, opaque));
        const t = numericArgOf(node.args[0], name);
        if (t) node._type = T_NUM('int', cloneDim(t.dim), t.unit, t.scale);
        else node._type = T_ANY_DIFF();
        return node;
      }
      case 'sqrt': {
        arity(1);
        let a = node.args[0] ? checkExpr(node.args[0], env, opaque) : null;
        if (!a) { node._type = T_ANY_DIFF(); return node; }
        const at = numericArgOf(a, name);
        if (at) {
          a = promote(a, 'real');
          node.args[0] = a;
          const out = new Map();
          let ok = true;
          for (const [k, v] of a._type.dim) {
            if (v % 2 !== 0) { err(`sqrt: dimension ${unitToString(a._type.dim)} has odd exponent for '${k}'; fractional dimensions are not representable`); ok = false; }
            else out.set(k, v / 2);
          }
          // sqrt halves the exponents, so a unit string does not survive in
          // general (`km` -> `km^1/2` is not representable); the *scale* does,
          // which is what a conversion needs.
          node._type = ok ? T_NUM('real', out, null, sqrtScale(a._type.scale)) : T_ANY_DIFF();
        } else node._type = T_ANY_DIFF();
        return node;
      }
      case 'pow': {
        arity(2);
        if (node.args[0]) node.args[0] = checkExpr(node.args[0], env, opaque);
        if (node.args[1]) node.args[1] = expect(node.args[1], { base: 'int', dim: dimless() }, `exponent of 'pow'`, env, opaque);
        const b = numericArgOf(node.args[0], name);
        const k = foldConstant(node.args[1]);
        if (b) {
          if (k !== null && Number.isInteger(k)) {
            const out = new Map();
            for (const [d, v] of b.dim) {
              const nv = v * k;
              if (nv !== 0) out.set(d, nv);
            }
            node.args[0] = promote(node.args[0], 'real');
            node._type = T_NUM('real', out, powUnitStr(b.unit, k), powScale(b.scale, k));
          } else if (b.dim.size === 0) {
            node.args[0] = promote(node.args[0], 'real');
            node._type = T_REAL();
          } else {
            err(`pow: a dimensioned base requires a constant integer exponent`);
            node._type = T_ANY_DIFF();
          }
        } else node._type = T_ANY_DIFF();
        return node;
      }
      case 'sin': case 'cos': case 'exp': case 'log': {
        arity(1);
        let a = node.args[0] ? checkExpr(node.args[0], env, opaque) : null;
        if (!a) { node._type = T_ANY_DIFF(); return node; }
        if (numericArgOf(a, name)) {
          if (a._type.dim.size !== 0 && !isLiteralish(a)) {
            err(`builtin '${name}': argument must be dimensionless, got ${typeToString(a._type)}`);
          }
          a = promote(a, 'real');
          node.args[0] = a;
          node._type = T_REAL();
        } else node._type = T_ANY_DIFF();
        return node;
      }
      case 'print': {
        node.args = node.args.map((a) => checkExpr(a, env, opaque));
        if (node.args[0]) requirePrintable(node.args[0], "builtin 'print'");
        node._type = node.args[0]?._type || T_ANY_DIFF();
        return node;
      }
      case 'len': {
        arity(1);
        const arg = checkExpr(node.args[0], env, opaque);
        node.args[0] = arg;
        const lt = arg ? arg._type : null;
        if (lt && lt.base === 'array') {
          // The length is in the type, so this is a constant. Folding it here is
          // what makes `len` the same fact in all three engines: the IR carries a
          // number literal, the backends emit it, and the interval evaluator a
          // constraint runs under never has to know `len` exists.
          return {
            kind: 'Number', value: lt.size, isReal: false, unit: '',
            line: node.line, _type: T_INT(), _foldedFrom: 'len',
          };
        }
        if (lt && lt.base === 'string') {
          // Bytes, not code units: the interpreter counts UTF-8 bytes too, so
          // `len("héllo")` is 6 in every engine rather than 5 in one of them.
          node._type = T_INT();
          return node;
        }
        if (lt && lt.base !== 'any') {
          err(`len: expected an array or a string, got ${typeToString(lt)}`);
        }
        node._type = T_INT();
        return node;
      }
      case 'push': {
        node.args = node.args.map((a) => checkExpr(a, env, opaque));
        node._type = T_ANY_DIFF();
        return node;
      }
      default:
        node._type = T_ANY_DIFF();
        return node;
    }
  }

  function guaranteedReturn(stmts) {
    if (!stmts || stmts.length === 0) return false;
    const last = stmts[stmts.length - 1];
    if (last.kind === 'Return') return true;
    if (last.kind === 'If' && last.else_) return guaranteedReturn(last.then) && guaranteedReturn(last.else_);
    return false;
  }

  function checkBlock(stmts, env, fnCtx, opaque = false) {
    for (let i = 0; i < stmts.length; i++) {
      stmts[i] = checkStmt(stmts[i], env, fnCtx, opaque);
    }
    return stmts;
  }

  function checkStmt(node, env, fnCtx, opaque = false) {
    const previousLine = at.line;
    if (node && Number.isInteger(node.line)) at.line = node.line;
    try {
      return checkStmtInner(node, env, fnCtx, opaque);
    } finally {
      at.line = previousLine;
    }
  }

  function checkStmtInner(node, env, fnCtx, opaque = false) {
    switch (node.kind) {
      case 'Let': {
        if (node.annotation) {
          const expected = resolveTypeRef(node.annotation, ctx, err, `let '${node.name}'`);
          node.expr = expect(node.expr, expected, `let '${node.name}'`, env, opaque);
          env.set(node.name, expected);
          node._type = expected;
        } else {
          node.expr = checkExpr(node.expr, env, opaque);
          reportUnsettledArrays(node.expr);
          requireValue(node.expr, `let '${node.name}'`);
          env.set(node.name, node.expr._type || T_ANY_DIFF());
          node._type = node.expr._type;
        }
        return node;
      }
      case 'PathAssign': {
        // One rule for every assignment target: walk the path, refining the
        // type at each step with the same rules a *read* of that path uses
        // (int index into an array, an existing field of a record), then hold
        // the value to the type the path ends at.
        const last = node.steps[node.steps.length - 1];
        const where = last && last.k === 'field' ? `field '${last.name}'` : `element`;
        if (!env.has(node.name)) {
          err(`assignment to undeclared variable '${node.name}'`);
          for (const step of node.steps) {
            if (step.k === 'index') step.expr = checkExpr(step.expr, env, opaque);
          }
          node.expr = checkExpr(node.expr, env, opaque);
          return node;
        }
        let t = env.get(node.name);
        let bad = t && t.base === 'any';
        for (const step of node.steps) {
          if (bad) {
            if (step.k === 'index') step.expr = checkExpr(step.expr, env, opaque);
            continue;
          }
          if (step.k === 'index') {
            step.expr = expect(step.expr, T_INT(), `index into '${node.name}'`, env, opaque);
            if (!t || t.base !== 'array') {
              err(`'${node.name}'${pathSoFar(node, step)} is not an array; element assignment needs an array`);
              bad = true;
              continue;
            }
            const k = foldConstant(step.expr);
            if (k !== null && Number.isInteger(k) && (k < 0 || k >= t.size)) {
              err(`index ${k} is out of bounds for '${node.name}'${pathSoFar(node, step)} of length ${t.size}; valid indices are 0..${t.size - 1}`);
            }
            t = t.elem;
          } else {
            if (!t || t.base !== 'record') {
              err(`field '${step.name}' on ${typeToString(t)}; field assignment needs a record`);
              bad = true;
              continue;
            }
            const fields = ctx.records.get(t.record);
            if (!fields || !fields.has(step.name)) {
              err(`record '${t.record}' has no field '${step.name}'`);
              bad = true;
              continue;
            }
            t = fields.get(step.name);
          }
        }
        if (bad) {
          node.expr = checkExpr(node.expr, env, opaque);
          return node;
        }
        node.expr = expect(node.expr, t, where, env, opaque);
        // Erasure accounting (src/thermo.mjs): the write destroys whatever the
        // path names, and the width is that storage type's. The site follows
        // the last step — a field write and an element write are different
        // shapes of destruction, so the report can tell them apart.
        node._erasureType = t;
        return node;
      }
      case 'Assign': {
        if (!env.has(node.name)) {
          err(`assignment to undeclared variable '${node.name}'`);
          node.expr = checkExpr(node.expr, env, opaque);
          return node;
        }
        node.expr = expect(node.expr, env.get(node.name), `assignment to '${node.name}'`, env, opaque);
        // Rebinding destroys the previous value: charge the variable's declared
        // width at run time (src/thermo.mjs, `bitsForType`).
        node._erasureType = env.get(node.name);
        return node;
      }
      case 'ExprStmt': node.expr = checkExpr(node.expr, env, opaque); return node;
      case 'PrintStmt':
        node.expr = checkExpr(node.expr, env, opaque);
        requirePrintable(node.expr, 'print');
        return node;
      case 'Return': {
        if (node.expr !== null && node.expr !== undefined) {
          if (fnCtx) {
            if (!fnCtx.ret || fnCtx.ret.base === 'void') {
              err(`function '${fnCtx.name}' returns a value but declares no return type`);
              node.expr = checkExpr(node.expr, env, opaque);
            } else {
              node.expr = expect(node.expr, fnCtx.ret, `return value of '${fnCtx.name}'`, env, opaque);
            }
          } else {
            node.expr = checkExpr(node.expr, env, opaque);
          }
        } else if (fnCtx && fnCtx.ret && fnCtx.ret.base !== 'void') {
          err(`function '${fnCtx.name}' must return ${typeToString(fnCtx.ret)}`);
        }
        return node;
      }
      case 'If': {
        node.test = expect(node.test, T_BOOL(), 'if condition', env, opaque);
        checkBlock(node.then, env, fnCtx, opaque);
        if (node.else_) checkBlock(node.else_, env, fnCtx, opaque);
        return node;
      }
      case 'While': {
        node.test = expect(node.test, T_BOOL(), 'while condition', env, opaque);
        checkBlock(node.body, env, fnCtx, opaque);
        return node;
      }
      case 'For': {
        node.iter = checkExpr(node.iter, env, opaque);
        const it = node.iter._type;
        if (it?.base === 'range') env.set(node.name, T_INT());
        else if (it?.base === 'array') {
          // The loop binds one *element*, by value: each iteration is a fresh
          // binding of a copy, so a write to `x` inside the body cannot reach the
          // array (the same rule an element read follows in every engine).
          env.set(node.name, it.elem);
          if (it.elem?.base === 'any') err(`for loop iterates over ${typeToString(it)}; its element type is unknown`);
        } else if (it?.base !== 'any') {
          err(`for loop iterates over ${typeToString(it)}; only integer ranges and fixed arrays can be iterated`);
          env.set(node.name, T_ANY_DIFF());
        } else env.set(node.name, T_ANY_DIFF());
        checkBlock(node.body, env, fnCtx, opaque);
        return node;
      }
      case 'Admit': {
        node.expr = checkExpr(node.expr, env, opaque);
        if (node.unit) {
          const dim = parseUnitChecked(node.unit, err, `admit '${node.name}'`);
          const t = node.expr._type;
          if (dim && t && isNumeric(t)) {
            if (isLiteralish(node.expr)) {
              node.expr = literalAdopt(node.expr, { base: t.base, dim });
            } else if (!sameUnit(t.dim, dim)) {
              err(`admit '${node.name}': unit '${node.unit}' (${unitToString(dim)}) does not match expression dimension ${unitToString(t.dim)}`);
            }
          }
        }
        env.set(node.name, node.expr._type || T_ANY_DIFF());
        return node;
      }
      case 'Refuse': node.expr = checkExpr(node.expr, env, opaque); return node;
      case 'Observe': {
        for (const p of node.pairs) p.value = checkExpr(p.value, env, opaque);
        return node;
      }
      case 'Fit': return node;
      case 'Replay': {
        if (!ctx.stores.has(node.store)) err(`replay of unknown store '${node.store}'`);
        return node;
      }
      case 'Provide': return node;
      case 'race': case 'par': case 'Race': case 'Par': {
        node.branches = node.branches.map((b) => checkExpr(b, env, opaque));
        return node;
      }
      case 'Scope': {
        const inner = new Map(env);
        checkBlock(node.body, inner, fnCtx, opaque);
        return node;
      }
      case 'Eigenstate': {
        // A search written inside a function body. It is checked (so the
        // report points at the real mistakes in it), then refused: a search
        // statement produces no value an expression can read, and neither
        // engine runs one — the interpreter used to return `null` here and
        // silently skip the search, which is the failure mode this project
        // refuses (docs/ESIR-v0.2.md S2). Declaring it at top level is the
        // form both engines execute.
        checkEigenstateDecl(node, env, opaque);
        const where = fnCtx && fnCtx.name ? `function '${fnCtx.name}'` : 'a body';
        err(`eigenstate search inside ${where}: no engine runs a search statement, and it has no result an expression can read — declare the search at top level`);
        return node;
      }
      case 'Space': case 'Constraint': case 'Contract': case 'Service':
        err(`declaration '${node.kind.toLowerCase()}' cannot be used as a statement here`);
        return node;
      default:
        err(`checker: unsupported statement kind '${node.kind}'`);
        return node;
    }
  }

  // ---------------------------------------------------------------- strategy
  // `need` names what the strategy's number slot means, because the slot is
  // shared: a sample count, or a tolerance. They are validated differently
  // (`subsample 64` is an integer, `certify 0.01` must not be) and a shared
  // message would be wrong for one of them.
  const STRATEGIES = new Map([
    ['grid', { need: null }],
    ['subsample', { need: 'count' }],
    ['certify', { need: 'tolerance', budget: true }],
  ]);

  function resolveStrategy(decl) {
    const name = decl.strategyName || 'grid';
    const spec = STRATEGIES.get(name);
    if (!spec) {
      err(`unknown search strategy '${name}'; available: ${[...STRATEGIES.keys()].join(', ')}`);
      return { name, k: null };
    }
    if (spec.need && !decl.strategyCount) {
      err(name === 'certify'
        ? `search strategy 'certify' needs a tolerance, e.g. 'strategy certify 0.01'`
        : `search strategy '${name}' needs a sample count, e.g. 'strategy ${name} 64'`);
      return { name, k: null };
    }
    if (!spec.need && decl.strategyCount) {
      err(`search strategy 'grid' takes no sample count: it evaluates every enumerated point`);
      return { name, k: null };
    }
    if (!spec.need) return { name, k: null };
    if (name === 'certify') return resolveCertify(decl);
    let k = null;
    try {
      k = foldCount(decl.strategyCount);
    } catch {
      err(`search strategy '${name}': the sample count must be a compile-time integer literal`);
      return { name, k: null };
    }
    if (!Number.isFinite(k) || k < 1 || !Number.isInteger(k)) {
      err(`search strategy '${name}': the sample count must be a positive integer`);
      return { name, k: null };
    }
    return { name, k };
  }

  // `certify` is validated as a *guarantee*, not as a knob: the tolerance is
  // the number the search promises to be within, and a tolerance that is not a
  // positive compile-time constant is a promise that cannot be kept or checked.
  // The mode/objective restrictions are here because the proof below is
  // single-objective by construction — a Pareto set has no "gap".
  function resolveCertify(decl) {
    let tol = null;
    try {
      tol = foldCount(decl.strategyCount);
    } catch {
      err(`search strategy 'certify': the tolerance must be a compile-time numeric literal`);
      return { name: 'certify', tolerance: null, budget: null };
    }
    if (!Number.isFinite(tol) || !(tol > 0)) {
      err(`search strategy 'certify': the tolerance must be a positive finite number, got '${describeExpr(decl.strategyCount)}'`);
      return { name: 'certify', tolerance: null, budget: null };
    }
    let budget = DEFAULT_CERTIFY_BUDGET;
    if (decl.strategyBudget) {
      const b = foldCount(decl.strategyBudget);
      if (!Number.isInteger(b) || b < 1) {
        err(`search strategy 'certify': the box budget must be a positive integer, got '${describeExpr(decl.strategyBudget)}'`);
        return { name: 'certify', tolerance: tol, budget: null };
      }
      budget = b;
    }
    if (decl.mode !== 'one') {
      err(`search strategy 'certify' proves a gap for a single objective, so it needs mode 'one', not '${decl.mode}'`);
      return { name: 'certify', tolerance: tol, budget };
    }
    if ((decl.objectives || []).length !== 1) {
      err(`search strategy 'certify' needs exactly one objective, got ${(decl.objectives || []).length}`);
      return { name: 'certify', tolerance: tol, budget };
    }
    return { name: 'certify', tolerance: tol, budget };
  }

  // Compile-time folding for the sample count: literals and arithmetic on
  // literals only. Anything else is refused above rather than resolved at
  // runtime, because the sample size determines what the evidence means.
  function foldCount(node) {
    if (!node) return NaN;
    switch (node.kind) {
      case 'Number': return node.value;
      case 'Unary': return node.op === '-' ? -foldCount(node.operand) : foldCount(node.operand);
      case 'Binary': {
        const l = foldCount(node.left);
        const r = foldCount(node.right);
        switch (node.op) {
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return l / r;
          default: return NaN;
        }
      }
      default: return NaN;
    }
  }

  function checkEigenstateDecl(decl, outerEnv, opaque = false) {
    const space = ctx.spaces.get(decl.space);
    if (!space) err(`eigenstate search references unknown space '${decl.space}'`);
    for (const name of decl.subjectTo || []) {
      if (!ctx.constraints.has(name)) err(`eigenstate search references unknown constraint '${name}'`);
    }
    let profile = null;
    if (decl.profile) {
      profile = ctx.profiles.get(decl.profile) || null;
      if (!profile) err(`eigenstate search references unknown profile '${decl.profile}'`);
    }
    // Search strategy (ESIR v0.2 S-1..S-3). A strategy is named, and the
    // guarantee it provides is *derived from the name*, never asserted by the
    // program: `grid` is optimal over the enumerated grid, `subsample` is the
    // best of k seeded points with no claim about the rest.
    decl.strategy = resolveStrategy(decl);
    // A configuration budget counts sampled configurations. `certify` does not
    // sample: it evaluates boxes of the space under interval enclosures, so a
    // count of configurations would be a number about a different thing.
    if (decl.strategy && decl.strategy.name === 'certify' && ctx.budgets.size > 0) {
      const b = [...ctx.budgets.keys()].sort().join(', ');
      err(`search over space '${decl.space}' uses 'certify': budget ${b} counts sampled configurations, `
        + 'and a certified search evaluates boxes of the space instead — drop the budget or the strategy');
    }
    // Cost-model typing (ESIR v0.2 C-3): an objective is a declared model,
    // not a measurement. Resolve the referenced model, or leave the objective
    // explicitly uncalibrated so no report can imply a measurement.
    decl.cost = null;
    if (decl.costName) {
      const model = ctx.costs.get(decl.costName);
      if (!model) {
        err(`eigenstate search references unknown cost model '${decl.costName}'`);
      } else {
        decl.cost = { name: model.name, unit: model.unit, calibration: model.calibration };
        if (model.calibration !== 'none') {
          decl.cost.measuredOn = model.measuredOn;
          decl.cost.method = model.method;
          decl.cost.samples = model.samples;
          decl.cost.uncertainty = model.uncertainty;
        }
      }
    }
    let objectives = decl.objectives || (decl.objective ? [decl.objective] : []);
    // `energy` is measured, never declared (ARCH §8 I5). The measurement now
    // exists — `eigenstate measure --energy` reads a RAPL package counter around
    // each execution (src/energy.mjs) — and the refusal survives it for a
    // sharper reason than "no profile exists": energy is a property of a *run*
    // on this host (a counter delta minus a measured idle baseline), not a
    // function of a configuration, so it cannot be an objective. A search
    // evaluates configurations it never ran as processes; there is no counter
    // reading for them, and a model that invented one would be a declared
    // number wearing a measured unit. Refused by name, with the fix, rather
    // than left to surface as a bare "unbound identifier".
    const energyObjective = objectives.find(
      (o) => o.expr && o.expr.kind === 'Ident' && o.expr.name === 'energy');
    if (energyObjective) {
      err("objective 'energy' has no calibrated model: energy is measured, not declared — and it is "
        + 'measured per run (a counter delta around one execution, minus an idle baseline), not per '
        + 'configuration, so `minimize energy` is refused by name (ARCH §8 I5). '
        + "Minimise a declared logical-work cost instead, e.g. 'cost ops { unit: \"abstract_ops\" calibration: \"none\" }', "
        + 'and report measured energy beside the record with `eigenstate measure <file> --energy`');
      objectives = objectives.filter((o) => o !== energyObjective);
    }
    const env = cfgEnv(space ? decl.space : null, decl.profile || null, outerEnv);
    const seenNames = new Set();
    objectives.forEach((o, idx) => {
      o.expr = checkExpr(o.expr, env, opaque);
      const t = o.expr._type;
      if (t && !(isNumeric(t) || t.base === 'any')) {
        err(`objective ${idx + 1} of eigenstate search must be numeric, got ${typeToString(t)}`);
      }
      const nm = o.name || (idx === 0 ? 'objective' : `objective_${idx + 1}`);
      if (seenNames.has(nm)) err(`duplicate objective name '${nm}' in eigenstate search`);
      seenNames.add(nm);
      o._name = nm;
    });
    if (decl.mode === 'one' && objectives.length > 1) {
      err(`eigenstate search mode 'one' needs a single total order, but ${objectives.length} objectives are declared; use mode pareto`);
    }
    // profile.* reads in constraints/objectives must be satisfiable by the
    // profile this search actually runs under.
    const profileReads = new Set();
    for (const cname of decl.subjectTo || []) {
      const c = ctx.constraints.get(cname);
      if (c) collectRootFields(c.body, 'profile', profileReads);
    }
    for (const o of objectives) collectRootFields(o.expr, 'profile', profileReads);
    if (profileReads.size > 0 && !decl.profile) {
      err(`eigenstate search reads profile.${[...profileReads][0]} but declares no profile`);
    } else if (profile) {
      for (const f of profileReads) {
        if (!profile.fields.has(f)) err(`profile '${decl.profile}' has no field '${f}' read by this search`);
      }
    }
    if (decl.limit !== null && decl.limit !== undefined) {
      const v = foldConstant(decl.limit);
      if (v === null) err(`eigenstate search limit must be a compile-time constant`);
      else if (!Number.isInteger(v) || v < 0) err(`eigenstate search limit must be a non-negative integer`);
    }
    if (!['all', 'one', 'pareto'].includes(decl.mode)) {
      err(`eigenstate search mode '${decl.mode}' is not one of all/one/pareto`);
    }
    // A certified search refuses *at check time* what it could not enclose. The
    // alternative — discovering mid-search that the guarantee was never on
    // offer — is the failure mode this feature exists to end.
    if (decl.strategy && decl.strategy.name === 'certify') {
      const cctx = {
        dims: new Set((space ? space.dims : []).map((d) => d.name)),
        functions: new Set(ctx.fns.keys()),
        enumLiterals: new Set(ctx.enumLit.keys()),
        profileFields: profile ? profile.fields : null,
      };
      for (const o of objectives) {
        const why = certifyBlocker(o.expr, cctx);
        if (why) err(`search strategy 'certify': cannot enclose the objective '${o._name}': ${why}`);
      }
      for (const cname of decl.subjectTo || []) {
        const c = ctx.constraints.get(cname);
        if (!c) continue;
        for (const line of c.body) {
          const why = certifyBlocker(line, cctx);
          if (why) err(`search strategy 'certify': cannot enclose constraint '${cname}': ${why}`);
        }
      }
    }
    if (decl.strategy && decl.strategy.name === 'certify') {
      const layout = (space?.dims || []).find((d) => d._type?.layout);
      if (layout) {
        err(`search over space '${decl.space}' uses 'certify': layout dimension '${layout.name}' is a representation choice, not an enclosure coordinate; use strategy grid or subsample`);
      }
    }
    decl._objectives = objectives;
    return decl;
  }

  function cfgEnv(spaceName, profileName, outerEnv) {
    const env = new Map(outerEnv || []);
    env.set('cfg', { base: 'cfg', space: spaceName });
    if (profileName !== undefined) env.set('profile', { base: 'profile', profileName });
    return env;
  }

  function collectRootFields(node, rootName, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((n) => collectRootFields(n, rootName, out)); return out; }
    if (node.kind === 'Field' && node.object?.kind === 'Ident' && node.object.name === rootName) {
      out.add(node.field);
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '_type' || k === '_sig') continue;
      collectRootFields(v, rootName, out);
    }
    return out;
  }

  // ---------- contract pass: requires/ensures on one named function --------
  //
  // After the registry pass (the target function's signature must exist even if
  // it is declared later) and before the main pass. A clause is typed against
  // the *function's* parameters — not in the old opaque mode — so `requires
  // x >= 0.0` is dimension-checked like any other expression, and a typo in a
  // parameter name is an error instead of a silently free identifier.
  //
  // The map below is per-run, not read from `fnDecl.contract`: `checkProgram` is
  // called more than once on the same AST in this repository (the codegen
  // snapshot suite does), and a second run must produce the same answer rather
  // than reporting the first run's attachment as a duplicate.
  const contracted = new Map();
  for (const decl of ast.decls) {
    if (decl.kind !== 'Contract') continue;
    at.line = decl.line ?? null;
    at.declaration = decl.name ?? null;
    const what = `contract '${decl.name}'`;
    if (!decl.forFn) {
      err(`${what}: no function is named, so no engine checks it — write 'contract ${decl.name} for <fn> { requires <bool>, ensures <bool> }'`);
      continue;
    }
    const sig = ctx.fns.get(decl.forFn);
    if (!sig) {
      err(`${what}: names unknown function '${decl.forFn}'`);
      continue;
    }
    const fnDecl = sig.decl;
    if (contracted.has(decl.forFn)) {
      err(`duplicate contract for function '${decl.forFn}' (already constrained by '${contracted.get(decl.forFn)}')`);
      continue;
    }
    contracted.set(decl.forFn, decl.name);
    if ((decl.params || []).length > 0) {
      // A contract's parameter list is documentation when it matches; a
      // mismatch would describe a function that does not exist.
      const want = sig.params.map((p) => `${p.name}: ${typeToString(p.type)}`).join(', ');
      const got = decl.params.map((p) => {
        const t = resolveTypeRef(p.type, ctx, err, `${what} parameter '${p.name}'`);
        return `${p.name}: ${t ? typeToString(t) : '?'}`;
      }).join(', ');
      if (want !== got) {
        err(`${what}: its parameters (${got}) do not match '${decl.forFn}' (${want}) — a contract states the clauses of one function`);
        continue;
      }
    }
    const env = new Map(sig.params.map((p) => [p.name, p.type]));
    let ok = true;
    if (decl.requires) {
      decl.requires = expect(decl.requires, T_BOOL(), `${what} requires`, env);
      ok = ok && decl.requires._type && decl.requires._type.base !== 'any';
    }
    if (decl.ensures) {
      if (!sig.ret || sig.ret.base === 'void') {
        err(`${what}: 'ensures' needs a return value to describe, but '${decl.forFn}' returns nothing`);
        continue;
      }
      const renv = new Map(env);
      renv.set('result', sig.ret);
      decl.ensures = expect(decl.ensures, T_BOOL(), `${what} ensures`, renv);
      ok = ok && decl.ensures._type && decl.ensures._type.base !== 'any';
    }
    if (!decl.requires && !decl.ensures) {
      err(`${what}: declares neither 'requires' nor 'ensures', so it constrains nothing`);
      continue;
    }
    if (!ok) continue;
    // The attachment the engines read. `desc` is what evidence and error
    // messages quote, and it is fixed here so both engines quote the same text.
    fnDecl.contract = {
      name: decl.name,
      requires: decl.requires ? describeExpr(decl.requires) : null,
      ensures: decl.ensures ? describeExpr(decl.ensures) : null,
      decl,
    };
  }

  // ---------- law pass: a law is a named predicate over a configuration ----
  //
  // Run after the registry pass and before the main pass, for two reasons: the
  // predicate reads `cfg.<dim>`, whose type comes from the union of every
  // space's fields, and a search declared *earlier* in the file must still see
  // the law's profile reads when it is checked. Doing it here makes the check
  // independent of declaration order, which a check that a program's meaning
  // depends on must be.
  for (const decl of ast.decls) {
    if (decl.kind !== 'Law') continue;
    at.line = decl.line ?? null;
    at.declaration = decl.name ?? null;
    const what = `law '${decl.name}'`;
    // A law and a constraint are both named predicates in one namespace: a
    // search names either in `subject to [...]`, and two declarations sharing
    // a name would make that name ambiguous.
    if (ctx.constraints.has(decl.name)) {
      err(`duplicate declaration '${decl.name}': a law and a constraint are both named predicates, and a search names one of them — rename one`);
      continue;
    }
    if (decl.over && decl.over.kind === 'pair') {
      err(`${what}: a two-state invariant over (${decl.over.names.join(', ')}) is a statement about a stepper, `
        + 'and no engine here evaluates or proves one — write \'invariant { <predicate over cfg> }\' so both engines can check it');
      continue;
    }
    if (decl.over && decl.over.kind === 'target' && decl.over.name !== 'cfg') {
      err(`${what}: an invariant is evaluated over 'cfg' (with the fields of the search's profile), not over '${decl.over.name}'`);
      continue;
    }
    if (decl.target !== null) {
      err(`${what}: nothing evaluates an equation form — write the predicate both engines check as `
        + `'law ${decl.name} { invariant { <predicate over cfg> } }' and name it in a search's 'subject to [...]'`);
      continue;
    }
    if (!decl.invariant) {
      err(`${what}: a law must declare an invariant — 'law ${decl.name} { invariant { <predicate over cfg> } }'`);
      continue;
    }
    const lawEnv = cfgEnv(null, null, null);
    const predicate = expect(decl.invariant, T_BOOL(), `${what} invariant`, lawEnv);
    decl.invariant = predicate;
    // The constraint-shaped view the search machinery consumes. Registering it
    // here (rather than a second evaluation path in each engine) is why a law
    // costs no codegen: it *is* a named predicate, checked per configuration.
    decl.body = [predicate];
    ctx.constraints.set(decl.name, decl);
  }

  // ---------- main pass ----------
  at.line = null;
  at.declaration = null;
  for (const decl of ast.decls) {
    at.line = decl.line ?? null;
    at.declaration = decl.name ?? null;
    switch (decl.kind) {
      case 'Fn':
      case 'Task': {
        const sig = ctx.fns.get(decl.name);
        const env = new Map();
        for (const p of sig.params) env.set(p.name, p.type);
        const fnCtx = { name: decl.name, ret: sig.ret };
        // A declared `requires` list *narrows* the authority the body holds; a
        // body without one inherits everything the program declares.
        const outerHeld = ctx.held;
        const outerWhere = ctx.where;
        ctx.held = heldInside(decl);
        ctx.where = `${decl.kind === 'Task' ? 'task' : 'function'} '${decl.name}'`;
        try {
          checkBlock(decl.body, env, fnCtx);
        } finally {
          ctx.held = outerHeld;
          ctx.where = outerWhere;
        }
        if (sig.ret && sig.ret.base !== 'void' && !guaranteedReturn(decl.body)) {
          err(`function '${decl.name}' may complete without returning ${typeToString(sig.ret)}`);
        }
        break;
      }
      case 'Service': {
        const methods = ctx.services.get(decl.name);
        // A method body may call its siblings by name (`twice` calling `get`).
        // The siblings are installed in `ctx.fns` only for the duration of this
        // service's check, so two services may use the same method name without
        // becoming ambiguous to each other; a sibling that shadows a top-level
        // function is refused, because the body would then mean something
        // different from a call of the same name elsewhere in the program.
        const installed = [];
        for (const m of decl.methods) {
          if (ctx.fns.has(m.name) || BUILTIN_NAMES.has(m.name)) {
            err(`service '${decl.name}': method '${m.name}' shadows a ${ctx.fns.has(m.name) ? 'function' : 'builtin'} of the same name`);
            continue;
          }
          const sig = methods.get(m.name);
          ctx.fns.set(m.name, { params: sig.params, ret: sig.ret, decl: m, service: decl.name });
          installed.push(m.name);
        }
        for (const m of decl.methods) {
          const sig = methods.get(m.name);
          const env = new Map();
          for (const p of sig.params) env.set(p.name, p.type);
          const outerHeld = ctx.held;
          const outerWhere = ctx.where;
          // A method body executes with the program's authority; `requires` on
          // a service is about its *callers*, not about the method itself.
          ctx.held = new Set(ctx.root);
          ctx.where = `service '${decl.name}' method '${m.name}'`;
          try {
            checkBlock(m.body, env, { name: `${decl.name}.${m.name}`, ret: sig.ret });
          } finally {
            ctx.held = outerHeld;
            ctx.where = outerWhere;
          }
          if (sig.ret.base !== 'void' && !guaranteedReturn(m.body)) {
            err(`service method '${decl.name}.${m.name}' may complete without returning ${typeToString(sig.ret)}`);
          }
        }
        for (const name of installed) ctx.fns.delete(name);
        break;
      }
      case 'Constraint': {
        const env = cfgEnv(null, null, null);
        decl.body = decl.body.map((expr) => expect(expr, T_BOOL(), `constraint '${decl.name}'`, env));
        break;
      }
      case 'Eigenstate':
        checkEigenstateDecl(decl, null);
        break;
      case 'Contract':
        // Typed against its target function in the contract pass; nothing left.
        break;
      case 'Quantity':
        // Dimension and facts were resolved in the pre-pass, where the names
        // are needed before any signature is checked. Nothing is left to do:
        // a quantity has no body, only a type alias and constants.
        break;
      case 'Law':
        // Validated and typed in the law pass; nothing is left to check here.
        break;
      case 'Store': {
        // A record's value must be encodable by the chain rule both engines
        // share (src/store.mjs): int, bool or string. A real is refused here,
        // where the author can see it, because a float has no text form
        // JavaScript and Rust agree on — `1e21`, `1e-7` and `0.1` all render
        // differently — and a digest computed from a drifting rendering is a
        // chain that breaks for no reason. This is the one place the encoding
        // reaches back into the language, and it says so.
        for (const rec of decl.records || []) {
          rec.expr = checkExpr(rec.expr, new Map());
          const base = rec.expr._type ? rec.expr._type.base : null;
          if (base === 'real') {
            err(`store '${decl.name}' record '${rec.name}': a store holds int, bool or string values — `
              + 'a real has no encoding both engines render identically; record an int, or a string');
          } else if (base !== null && !['int', 'bool', 'string'].includes(base)) {
            err(`store '${decl.name}' record '${rec.name}': a store holds int, bool or string values, not ${typeToString(rec.expr._type)}`);
          }
        }
        break;
      }
      case 'Budget':
        // Validated in the pre-pass (a budget is a number, and a search must be
        // able to see it); there is no body to check.
        break;
      case 'Scope': {
        // A scope is the one place authority is *narrowed*, and the narrowing
        // has to be checked rather than declared (ESIR-v0.2 §1.10). The block
        // holds exactly the capabilities it names — never more, even when the
        // program holds more — so a gated call inside it is refused unless the
        // scope grants what the callee requires. That is attenuation: the body
        // runs with less authority than its surroundings, and the checker is
        // what makes that true.
        //
        // The interpreter also builds a restricted service registry for the body
        // (src/runtime.mjs runScope), so an unchecked AST gets a runtime refusal
        // instead of silently holding more than the source says.
        checkCapabilityList(decl.capabilities, `scope '${decl.name}'`);
        const outerHeld = ctx.held;
        const outerWhere = ctx.where;
        ctx.held = new Set(decl.capabilities || []);
        ctx.where = `scope '${decl.name}'`;
        try {
          checkStmt(decl, new Map(), null);
        } finally {
          ctx.held = outerHeld;
          ctx.where = outerWhere;
        }
        break;
      }
      default:
        break; // Space, Record already handled; Capability carries no checkable exprs
    }
  }

  // A budget bounds configurations, and only a search evaluates configurations.
  // A declaration with nothing to bound is refused rather than accepted and
  // forgotten — that is exactly the "registered, never enforced" shape this
  // slice removes.
  // A search can be a declaration *or* a statement inside a function body, so
  // both rules below ask the shared index rather than the decl list
  // (src/search-index.mjs).
  const searches = allSearches(ast).map((e) => e.node);
  if (ctx.budgets.size > 0 && searches.length === 0) {
    for (const name of [...ctx.budgets.keys()].sort()) {
      err(`budget '${name}': bounds the configurations a search evaluates, but the program declares no 'eigenstate' search`);
    }
  }

  // A law constrains the searches that name it and nothing else, because that
  // is what the engines do with it: the predicate is evaluated per
  // configuration of a search that lists it in `subject to [...]`. A law no
  // search names would therefore be enforced nowhere, which is the state this
  // slice exists to end — so it is refused rather than accepted and ignored.
  const namedBySearch = new Set();
  for (const d of searches) for (const n of d.subjectTo || []) namedBySearch.add(n);
  for (const name of [...ctx.laws.keys()].sort()) {
    if (!namedBySearch.has(name)) {
      err(`law '${name}': no search names it, so both engines would check nothing — add it to a search's 'subject to [...]', or delete it`);
    }
  }

  // A clause or invariant the static analysis can *refute* is reported.
  //
  // A postcondition that is false for every input in its analysed domain can
  // never hold, so the function cannot return successfully anywhere; an
  // invariant false for every configuration in its box makes the search admit
  // nothing. The analysis covers a fragment and the runtime check still exists,
  // so this is a warning and not an error — but leaving it unsaid would hide
  // the one result a proof attempt is best at producing.
  for (const d of ast.decls) {
    if (d.kind === 'Contract' && d.ensures) {
      const fn = ast.decls.find((f) => (f.kind === 'Fn' || f.kind === 'Task') && f.name === d.forFn);
      if (!fn) continue;
      const p = provePostcondition(fn, d);
      // Stashed for the IR, so `check` and `check --json` cannot disagree about
      // what was proved (and the analysis runs once per check, not twice).
      d._proof = p;
      if (p.status === 'refuted') {
        warnings.push(`ES0406 contract '${d.name}': '${p.subject}' is false for every input in the analysed domain `
          + `(${p.domain}), so no call to '${d.forFn}' can satisfy it — check the body or the clause`);
      }
    }
    if (d.kind === 'Law' && d.invariant) {
      const spaces = ast.decls.filter((sp) => sp.kind === 'Space' && namedBySearch.has(d.name)
        && searches.some((e) => e.space === sp.name && (e.subjectTo || []).includes(d.name)));
      const p = proveInvariant(d, spaces);
      d._proof = p;
      if (p.status === 'refuted') {
        warnings.push(`ES0406 law '${d.name}': '${p.subject}' is false for every configuration in the box `
          + `(${p.domain}), so a search that names it admits nothing — check the invariant or the space`);
      }
    }
  }

  // Declared effects (`fn f(x: int) -> int ! {print}`) — the one check that
  // cannot run while the declaration is being typed, because it folds the call
  // graph: a body's effects include what its callees do, transitively, and a
  // callee may be declared later in the file (docs/ESIR-v0.2.md §1.38). The
  // derivation is a second implementation of ESIR's fold on purpose; a test
  // compares the two over the whole corpus.
  for (const v of checkEffectDeclarations(ast)) {
    at.line = v.line ?? null;
    at.declaration = v.declaration ?? null;
    err(v.message);
  }

  return { errors, warnings, diagnostics };
}

function parseUnitChecked(unitStr, err, what) {
  const names = unitStr.match(/[a-zA-Z]+/g) || [];
  for (const n of names) {
    if (!UNIT_DIMS[n] && !BASE_DIMS.has(n) && n.length !== 1) {
      err(`${what}: unknown unit '${n}'`);
      return null;
    }
  }
  try {
    return parseUnit(unitStr);
  } catch (e) {
    err(`${what}: ${e.message}`);
    return null;
  }
}

export function resolveTypeRef(ref, ctx, err, what) {
  const fail = err || (() => {});
  if (ref === null || ref === undefined) return T_ANY_DIFF();
  if (typeof ref === 'object' && ref.array) {
    const raw = String(ref.array.size);
    const size = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(size) || size < 1) {
      fail(`${what}: array length must be a positive integer literal, got '${raw}'`);
      return { ...T_ANY };
    }
    if (size > 1000000) {
      fail(`${what}: array length ${size} is implausibly large; a fixed array is part of the value, not a data structure`);
      return { ...T_ANY };
    }
    const elem = resolveTypeRef(ref.array.elem, ctx, fail, what);
    if (!allowedArrayElem(elem)) {
      fail(`${what}: ${ARRAY_ELEM_REASON}; got ${typeToString(elem)}`);
      return arrayType(elem, size);
    }
    return arrayType(elem, size);
  }
  if (typeof ref === 'object' && ref.base) {
    // { base: 'real'|'int', unit: 'km/s' }
    const base = ref.base;
    if (!ref.unit) return base === 'int' ? T_INT() : T_REAL();
    // A declared quantity stands for the unit it was declared with: `real<velocity>`
    // is `real<km/s>` with the dimension checked once, at the declaration.
    const quantity = ctx && ctx.quantities && ctx.quantities.get(ref.unit);
    if (quantity) return T_NUM(base, quantity.dim, quantity.unit, unitScale(quantity.unit));
    const dim = parseUnitChecked(ref.unit, fail, what);
    // The unit string is kept on the type: `km` and `m` share the dimension `L`
    // and differ only here, which is what unit conversion acts on.
    return T_NUM(base, dim || dimless(), ref.unit, dim ? unitScale(ref.unit) : null);
  }
  switch (ref) {
    case 'real': return T_REAL();
    case 'int': return T_INT();
    case 'bool': return T_BOOL();
    case 'string': return T_STRING();
    case 'void': return T_VOID();
    default: break;
  }
  if (ctx && ctx.records && ctx.records.has(ref)) return { base: 'record', record: ref };
  if (ctx && ctx.enumTypes && ctx.enumTypes.has(ref)) {
    const info = ctx.enumTypes.get(ref);
    return { base: 'enum', enumType: ref, variants: [...info.variants], ...(info.layout ? { layout: true } : {}) };
  }
  if (ctx && ctx.services && ctx.services.has(ref)) return { base: 'service', name: ref };
  if (ctx && ctx.quantities && ctx.quantities.has(ref)) {
    fail(`${what}: '${ref}' is a quantity; write 'real<${ref}>' or 'real<${ctx.quantities.get(ref).unit}>'`);
    return { ...T_ANY };
  }
  return { base: 'named', name: String(ref) };
}

export function assertChecked(ast) {
  const { errors } = checkProgram(ast);
  if (errors.length > 0) {
    throw new Error(`Eigenstate check failed (${errors.length} error(s)):\n` +
      errors.map((e) => `  - ${e}`).join('\n'));
  }
  return ast;
}

// Register this checker with the IR layer (ARCHITECTURE-v1 §5, violation 2):
// backends call `assertCheckedAst` from `src/esir.mjs`, so the dependency
// points checker → IR and no backend imports this module. Importing this
// module is what makes AST compilation possible; see `registerChecker`.
registerChecker(checkProgram);
