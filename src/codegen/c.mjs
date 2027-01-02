// Eigenstate — C99 code generator (the second backend)
//
// Why this exists: ESIR-v0.2 §1.9 claimed "a backend could be written against
// ESIR alone", and the only evidence was a test that emptied the AST's
// declarations and diffed the Rust bytes. That is evidence that the *Rust*
// backend reads the IR, not that the IR is sufficient for a backend that was
// never written. This file is the second one: it consumes `ir.module` and
// nothing else — no AST walk, no checker annotation, no Rust-specific decision —
// and it emits C99 that produces the same evidence record on stdout.
//
// What it lowers (and what it refuses, by name, through BACKEND_SUPPORT.c):
//   * spaces with real / integer / enum / bool dimensions at a resolution;
//   * constraint predicates (including laws, which enter the IR as constraints);
//   * `grid` searches with one or more objectives, `mode all | one | pareto`,
//     and an optional limit;
//   * profiles (a struct of folded constants);
//   * functions: statements (let/assign/index-assign/if/while/for/return/
//     print/expression statements) and the expression kinds the Rust backend
//     handles, except the builtins it refuses — including fixed-size arrays
//     and record declarations as value structs, and a user `main` that runs
//     before the searches, exactly as in the Rust backend. `@derive Memo`
//     functions keep their body under a `__es_body` name behind a caching
//     wrapper (per-function cache keyed by the parameter values), and a
//     `contract C for f` keeps the body under `__es_inner` behind a checking
//     wrapper — both as in the Rust backend.
//
//   * `certify` searches — interval branch and bound, emitted by
//     `src/codegen/c_certify.mjs` — over the reference's whole fragment: the
//     algebraic and transcendental enclosures, and `subject to` narrowing
//     through the HC4 node table both compiled backends share
//     (`src/codegen/hc4-ir.mjs`, docs/ESIR-v0.2.md §1.43). The emitted binary
//     reports the interpreter's certificate field for field, counters included —
//     including for a search that reads a profile (§1.44).
//
// It does not lower: tasks, services, race/par and scope.
// Each of those is a refusal with its name, not a silently different program.
//
// The numbers must match the interpreter, and the *sampling rule* is the thing
// that decides whether they do: `src/codegen/sampling.mjs` computes the sample
// list once and both backends print it. `tests/backend_conformance.test.mjs`
// runs the same obligations against every backend, so the claim "a backend can
// be written against ESIR alone" is checked rather than asserted.

import { buildEsir, assertCheckedAst, assertCheckedIr } from '../esir.mjs';
import { evidenceLineage } from '../lineage.mjs';
import { dimSamples } from './sampling.mjs';
import { contractMessage } from '../contract.mjs';
import { intArithmeticMessage, intModuloMessage, intRangeMessage } from '../int-range.mjs';
import { indexBoundsMessage } from '../array-bounds.mjs';
import { bitsForType } from '../thermo.mjs';
import { effectiveBudget, budgetMessage } from '../budget.mjs';
import { certifyPrelude, emitCertifySearch, ivExpr } from './c_certify.mjs';
import { storeSupport } from './c_store.mjs';
import { FDLIBM_C } from './fdlibm.mjs';

const ESIR_VERSION = '0.2.0';

/** A C identifier from an Eigenstate name (never a C keyword). */
const C_KEYWORDS = new Set(['auto', 'break', 'case', 'char', 'const', 'continue',
  'default', 'do', 'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if',
  'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed',
  'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
  'volatile', 'while', '_Bool', '_Complex', '_Imaginary', 'bool', 'true', 'false']);
function escIdent(name) {
  const s = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  return C_KEYWORDS.has(s) ? `${s}_` : s;
}

/**
 * The emitted name of a service method (`docs/ESIR-v0.2.md` §1.39): a service
 * method is a function defined once, called directly. The `eig_` prefix is
 * reserved for the backend (a user identifier may not begin with it), so a
 * mangled name cannot collide with a declaration.
 */
function serviceFnName(service, method) {
  return `eig_svc_${escIdent(service)}_${escIdent(method)}`;
}

/** A C string literal body: the one place escaping happens. */
function cString(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/** A double literal that C parses to exactly the same value. */
function cDouble(v) {
  if (Object.is(v, -0)) return '-0.0';
  if (!Number.isFinite(v)) throw new Error(`codegen: non-finite constant ${v} cannot be emitted`);
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return `${v}.0`;
  let s = String(v);
  if (!/[.eE]/.test(s)) s += '.0';
  return s;
}

function cTypeOf(type, what) {
  if (!type) throw new Error(`codegen: ${what} has no type in the IR`);
  if (type.base === 'real') return 'double';
  if (type.base === 'int') return 'int64_t';
  if (type.base === 'bool') return 'bool';
  if (type.base === 'enum' || type.base === 'string') return 'const char *';
  if (type.base === 'void') return 'void';
  throw new Error(`codegen: the C backend cannot represent ${what} of type '${type.base}'`);
}

/** Folded numeric constant from an IR node, or null. */
function foldedNumber(node) {
  if (!node) return null;
  if (node.k === 'num') return node.v;
  if (node.k === 'unary' && node.op === '-') {
    const v = foldedNumber(node.e);
    return v === null ? null : -v;
  }
  if (node.k === 'binary' && node.l && node.r) {
    const l = foldedNumber(node.l);
    const r = foldedNumber(node.r);
    if (l === null || r === null) return null;
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r === 0 ? null : l / r;
      default: return null;
    }
  }
  return null;
}

/** Walk every object in the IR, calling `visit` on each (as rust.mjs does). */
function walkIr(node, visit) {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkIr(child, visit);
    return;
  }
  visit(node);
  for (const value of Object.values(node)) walkIr(value, visit);
}

export function compileC(ast, options = {}) {
  const resolution = Math.max(1, Math.floor(options.resolution ?? 16));
  // Evidence emission mode (ARCHITECTURE-v1 §12 footprint classes), as in
  // the Rust backend: 'full' prints the record, 'none' compiles it out,
  // 'on-request' prints only when EIGENSTATE_EVIDENCE is set. Default
  // 'full' keeps generated code byte-identical.
  const evidenceMode = options.evidence ?? 'full';
  if (evidenceMode !== 'full' && evidenceMode !== 'none' && evidenceMode !== 'on-request') {
    throw new Error(`codegen: unknown evidence mode '${evidenceMode}'; available: full, none, on-request`);
  }
  // Checked-program gate, without importing the checker (ARCHITECTURE-v1 §5):
  // from IR, validate the marker; from an AST, run the registered checker.
  if (options.ir) assertCheckedIr(options.ir); else assertCheckedAst(ast);
  const ir = options.ir || buildEsir(ast, { checked: true });
  // Same decision as `compile --support`: the records in `BACKEND_SUPPORT`,
  // applied by buildEsir with the status index (probation rule included).
  const unsupported = ir.support.c.refused;
  if (unsupported.length > 0) {
    throw new Error(
      'codegen: the C backend does not yet lower: ' + unsupported.join(', ')
      + '. Run the program with the interpreter (`eigenstate run`) or use --backend rust.');
  }

  const m = ir.module;
  // `exp`/`log`/`sin`/`cos` are the interpreter's scalar semantics, and C's
  // library functions are not the same functions: glibc's `exp` differs from
  // V8's fdlibm by one ulp on some arguments (issue #71). The Rust backend has
  // emitted V8's fdlibm since §1.13; this backend now emits the same algorithm
  // translated to C, so a program that calls one of the four computes the
  // interpreter's number rather than the host's (docs/ESIR-v0.2.md §1.29).
  let needsFdlibm = false;
  // The builtins whose result is an `int` (docs/ESIR-v0.2.md §1.31): each used
  // name gets the conversion helper emitted below, so a program that never calls
  // one carries nothing.
  const intBuiltins = new Set();
  // Integer arithmetic that can leave the int range (docs/ESIR-v0.2.md §1.32),
  // by operator: each used one gets a checked helper below.
  const intOps = new Set();
  // A subscript whose index is a value is checked (docs/ESIR-v0.2.md §1.33);
  // a constant index is in range or the checker refused the program, so it
  // needs no runtime test and emits exactly what it emitted before.
  let needsIndexCheck = false;
  walkIr(m, (node) => {
    if (!node) return;
    if ((node.k === 'index' || node.k === 'indexassign') && node.idx && node.idx.k !== 'num') needsIndexCheck = true;
    if (node.k === 'idx' && node.e && node.e.k !== 'num') needsIndexCheck = true;
    if (node.k === 'binary' && node.t && node.t.base === 'int' && ['+', '-', '*', '%'].includes(node.op)) {
      intOps.add(node.op);
    }
    if (node.k !== 'builtin') return;
    if (['exp', 'log', 'sin', 'cos'].includes(node.name)) needsFdlibm = true;
    if (['floor', 'ceil', 'round'].includes(node.name)) intBuiltins.add(node.name);
  });
  // Stores (docs/ESIR-v0.2.md §1.23): the chain rule from `src/store.mjs`, emitted
  // only for a program that declares one. The seed expressions are evaluated by
  // this module's own expression emitter, so a store record cannot be encoded by
  // a different arithmetic than the one the rest of the program uses.
  const storeLines = storeSupport({
    stores: m.stores || [],
    storeDir: options.storeDir || null,
    ident: escIdent,
    // The seed's value as a C expression, emitted against a context with no
    // locals: a store declaration is top level, so its records may not read a
    // function's bindings — the checker enforcing that is what lets the init
    // function be emitted where it is (below the user's functions, above `main`).
    seedExpr: (rec) => emitExpr(rec.value, { decl: null, locals: new Map(), counters: new Map() }),
  });
  const spaces = new Map(m.spaces.map((sp) => [sp.name, sp]));
  const constraints = new Map(m.constraints.map((c) => [c.name, c]));
  const searches = m.searches;
  const lines = [];

  // C consumes the same purity-checked transitive read-set as Rust. If the
  // IR does not prove a constraint cacheable, retain its original path.
  const cReusePlan = (decl, space) => {
    if (options.constraintReuse === false) return null;
    const plans = [];
    for (const name of [...new Set(decl.constraints)]) {
      const constraint = constraints.get(name);
      const reuse = constraint?.reuse;
      const readDims = reuse
        ? reuse.cfgReads.map((field) => space.dimensions.findIndex((dim) => dim.name === field))
        : [];
      const cacheable = Boolean(
        reuse?.pure
        && readDims.every((d) => d >= 0)
        && (reuse.profileReads.length === 0 || decl.profile),
      );
      plans.push({
        name,
        constraint,
        cacheable,
        readDims: cacheable ? [...new Set(readDims)].sort((a, b) => a - b) : [],
      });
    }
    return plans;
  };
  const activeCReusePlan = (decl, space) => {
    const plans = cReusePlan(decl, space);
    return plans?.some((plan) => plan.cacheable) ? plans : null;
  };

  // ---- typed expression and statement emission (IR nodes) ----
  // One printer serves searches (constraints/objectives over cfg/profile)
  // and fn bodies (locals/parameters): the context says which identifiers
  // exist. Types come from the IR (`node.t`), so an int stays int64_t and a
  // real is double, exactly as the Rust printer decides from the same
  // records; `/` is always real division (the language types int/int as
  // real), `%` is integer-only (the checker admits no other form).
  //
  // Bindings carry their C name explicitly: a `let` that shadows an outer
  // binding (legal in the language and in Rust, illegal as a C
  // redeclaration in one scope) gets a fresh suffixed name, and its
  // initializer is emitted against the outer binding first — the order
  // both the language and Rust evaluate it in.
  const fnDecls = m.transforms || [];
  const fnByName = new Map(fnDecls.map((t) => [t.name, t]));
  let stmtUniq = 0;

  // Fixed-size arrays and records are value types: structs (an array wraps
  // its elements in `.v[]`), so parameters, locals and returns copy exactly
  // as the Rust backend's do (assignment and index-assignment mutate the
  // local copy). Every typedef the module mentions is registered before
  // emission — records from the module's own declarations, arrays by the
  // prescan below — and emitted in dependency order: a record may hold an
  // array or another record, and an array may hold a record, so neither
  // kind can simply precede the other.
  const recordDecls = new Map((m.records || []).map((r) => [r.name, r]));
  const typedefNodes = new Map(); // type key -> { name, deps: [key], line }
  const typedefOrder = []; // registration order; emission is a DFS over it
  let arrCount = 0;
  function typeKey(t) {
    if (t.base === 'array') return `array[${typeKey(t.elem)};${t.size}]`;
    return `${t.base}${t.name ? `:${t.name}` : ''}`;
  }
  function ensureTypedef(t) {
    // Registers array/record type `t` (and its dependencies) if new and
    // returns its type key; scalars return null (cTypeOf names them).
    if (t.base === 'array') {
      const key = typeKey(t);
      if (!typedefNodes.has(key)) {
        const name = `EigArr_${arrCount++}`;
        const node = { name, deps: [], line: null };
        typedefNodes.set(key, node);
        typedefOrder.push(key);
        node.deps = [ensureTypedef(t.elem)].filter(Boolean);
        node.line = () => `typedef struct { ${cTypeOfFull(t.elem, 'array element')} v[${t.size}]; } ${name};`;
      }
      return key;
    }
    if (t.base === 'record') {
      const key = `record:${t.name}`;
      if (!typedefNodes.has(key)) {
        const rec = recordDecls.get(t.name);
        if (!rec) throw new Error(`codegen: record type '${t.name}' has no declaration in the IR`);
        const name = `EigRec_${escIdent(t.name)}`;
        const node = { name, deps: [], line: null };
        typedefNodes.set(key, node);
        typedefOrder.push(key);
        node.deps = rec.fields
          .filter((f) => f.type.base === 'array' || f.type.base === 'record')
          .map((f) => ensureTypedef(f.type));
        node.line = () => (rec.fields.length === 0
          ? `typedef struct { int _empty; } ${name};`
          : `typedef struct { ${rec.fields.map((f) => `${cTypeOfFull(f.type, `field '${f.name}' of record '${t.name}'`)} ${escIdent(f.name)};`).join(' ')} } ${name};`);
      }
      return key;
    }
    return null;
  }
  for (const rec of m.records || []) ensureTypedef({ base: 'record', name: rec.name });
  function cTypeOfFull(type, what) {
    if (!type) throw new Error(`codegen: ${what} has no type in the IR`);
    if (type.base === 'array' || type.base === 'record') {
      return typedefNodes.get(ensureTypedef(type)).name;
    }
    return cTypeOf(type, what);
  }
  function arrayTypedef(t) {
    return typedefNodes.get(ensureTypedef(t)).name;
  }
  function emitTypedefs() {
    // Depth-first post-order over the registration order: dependencies
    // (inner arrays, field records) precede their dependents, and the walk
    // is deterministic, so the emitted bytes are too.
    const done = new Set();
    const out = [];
    function visit(key) {
      if (done.has(key)) return;
      done.add(key);
      const node = typedefNodes.get(key);
      for (const d of node.deps) visit(d);
      out.push(node.line());
    }
    for (const key of typedefOrder) visit(key);
    return out;
  }

  // Record/array equality: C has no `==` for structs, and the language
  // admits `a == b` on both (the checker accepts what the corpus does not
  // yet use). One generated helper per compared type, fieldwise/elementwise
  // through the same recursion, emitted after the typedefs it reads.
  const eqHelpers = new Map(); // type key -> helper name
  const eqHelperLines = [];
  // `print` renderers for aggregates (docs/ESIR-v0.2.md §1.27): one per type,
  // emitted after the typedefs they take by value. Each is a `put` that writes
  // the pieces with no newline plus a wrapper that adds one and returns the
  // value, so `print` keeps working as an expression as well as a statement.
  // Registered by the prescan so the bodies that call them come later in the
  // file; keyed by typedef name, so asking twice is free.
  const aggPrints = new Map(); // typedef name -> { put, print } function names
  const aggPutNames = []; // { td, put } in registration order
  const aggPutLines = [];
  const aggScalarPuts = new Set(); // 'int' | 'real' | 'bool' | 'string'
  function eqExprFor(t, a, b) {
    if (t.base === 'record' || t.base === 'array') return `${equalityHelper(t)}(${a}, ${b})`;
    if (t.base === 'enum' || t.base === 'string') return `(strcmp(${a}, ${b}) == 0)`;
    return `(${a} == ${b})`;
  }
  function equalityHelper(t) {
    const key = typeKey(t);
    const existing = eqHelpers.get(key);
    if (existing) return existing;
    const td = cTypeOfFull(t, 'equality operand');
    const name = `eig_eq_${td}`;
    eqHelpers.set(key, name);
    if (t.base === 'record') {
      const rec = recordDecls.get(t.name);
      const parts = rec.fields.map((f) => eqExprFor(f.type, `a.${escIdent(f.name)}`, `b.${escIdent(f.name)}`));
      eqHelperLines.push(`static bool ${name}(${td} a, ${td} b) { return ${parts.length ? parts.join(' && ') : 'true'}; }`);
    } else {
      const elemEq = eqExprFor(t.elem, 'a.v[i]', 'b.v[i]');
      eqHelperLines.push(`static bool ${name}(${td} a, ${td} b) {`);
      eqHelperLines.push(`    for (int i = 0; i < ${t.size}; i++) if (!${elemEq}) return false;`);
      eqHelperLines.push('    return true;');
      eqHelperLines.push('}');
    }
    return name;
  }
  function bindName(ctx, name) {
    // The C name for a new binding of `name` in this scope: the plain name
    // unless an outer binding is being shadowed, then a suffixed fresh one.
    const base = escIdent(name);
    if (!ctx.locals.has(name)) return base;
    const n = (ctx.counters.get(name) || 1) + 1;
    ctx.counters.set(name, n);
    return `${base}__${n}`;
  }
  /**
   * The subscript for an array access. A value index is checked against the
   * array's length by `eig_index` (docs/ESIR-v0.2.md §1.33); a constant one is
   * left alone — the checker has already refused it if it is out of range.
   */
  function subscript(idxNode, length, code) {
    if (length == null) throw new Error('codegen: array subscript on a non-array value in the C backend');
    return idxNode.k === 'num' ? code : `eig_index(${code}, ${length})`;
  }

  /** The declared type of a field of a record type, from the module's declarations. */
  function fieldTypeOf(recType, name) {
    const rec = recordDecls.get(recType?.name);
    const field = (rec?.fields || []).find((f) => f.name === name);
    if (!field) throw new Error(`codegen: record '${recType?.name}' has no field '${name}' in the C backend`);
    return field.type;
  }

  function localCName(ctx, name, what) {
    const b = ctx.locals.get(name);
    if (!b) throw new Error(`codegen: ${what} '${name}' has no C lowering in this position`);
    return b.cname;
  }

  /** The `put` for a scalar type: the same digits as the scalar `print`. */
  function scalarPut(t) {
    switch (t?.base) {
      case 'real': aggScalarPuts.add('real'); return 'eig_put_double';
      case 'int': aggScalarPuts.add('int'); return 'eig_put_int';
      case 'bool': aggScalarPuts.add('bool'); return 'eig_put_bool';
      case 'string': case 'enum': aggScalarPuts.add('string'); return 'eig_put_string';
      default: throw new Error(`codegen: print of a '${t?.base || '?'}' value has no C lowering`);
    }
  }

  /**
   * The agreed text form, recursively: `[a, b, c]` for an array and
   * `{ f: v, g: w }` for a record, each piece through the scalar printer that
   * already agrees with the other two engines, so the container format has one
   * implementation per element kind and none of its own number formatting. Field
   * order is the record declaration's, which the checker has already made the one
   * order every engine sees. One renderer per type (the typedef carries the
   * length), emitted only for a type a program prints.
   */
  function aggPrint(t) {
    const td = cTypeOfFull(t, 'printed value');
    const existing = aggPrints.get(td);
    if (existing) return existing;
    const put = `eig_put_${td}`;
    const print = `eig_print_${td}`;
    // Registered before the body is built: a nested aggregate registers itself
    // through putStmt below, and the map is what stops that recursing.
    const names = { put, print };
    aggPrints.set(td, names);
    aggPutNames.push({ td, put });
    const body = [`static void ${put}(${td} a) {`];
    if (t.base === 'array') {
      body.push('    fputc(\'[\', stdout);');
      body.push(`    for (size_t i = 0; i < ${t.size}; ++i) {`);
      body.push('        if (i > 0) fputs(", ", stdout);');
      body.push(`        ${putStmt(t.elem, 'a.v[i]')}`);
      body.push('    }');
      body.push('    fputc(\']\', stdout);');
    } else {
      const rec = recordDecls.get(t.name);
      const fields = (rec && rec.fields) || [];
      if (fields.length === 0) {
        body.push('    fputs("{}", stdout);');
        // C's empty struct still has its placeholder member; it must not reach
        // the text, and the parameter is unused by construction.
        body.push('    (void)a;');
      } else {
        body.push('    fputs("{ ", stdout);');
        fields.forEach((f, i) => {
          if (i > 0) body.push('    fputs(", ", stdout);');
          body.push(`    fputs("${f.name}: ", stdout);`);
          body.push(`    ${putStmt(f.type, `a.${escIdent(f.name)}`)}`);
        });
        body.push('    fputs(" }", stdout);');
      }
    }
    body.push('}');
    aggPutLines.push(...body);
    aggPutLines.push(`static ${td} ${print}(${td} a) { ${put}(a); fputc('\\n', stdout); return a; }`);
    return names;
  }

  /** One statement printing `expr` (a C value) in the agreed text form. */
  function putStmt(t, expr) {
    // The `put`, not the `print` wrapper: only the outermost value gets the
    // newline, so an aggregate nested in another prints inside one line.
    if (t?.base === 'array' || t?.base === 'record') return `${aggPrint(t).put}(${expr});`;
    return `${scalarPut(t)}(${expr});`;
  }

  function aggPrintIfAggregate(t) {
    if (t && (t.base === 'array' || t.base === 'record')) aggPrint(t);
  }

  function printHelperFor(t) {
    switch (t?.base) {
      case 'int': return 'eig_print_int';
      case 'real': return 'eig_print_double';
      case 'bool': return 'eig_print_bool';
      case 'enum': case 'string': return 'eig_print_string';
      case 'array': case 'record': return aggPrint(t).print;
      default: throw new Error(`codegen: print of a '${t?.base || '?'}' value has no C lowering`);
    }
  }

  function emitBinary(node, ctx) {
    const op = node.op;
    const lt = node.lt;
    const rt = node.rt;
    if (op === '&&' || op === '||') {
      return `(${emitExpr(node.l, ctx)} ${op} ${emitExpr(node.r, ctx)})`;
    }
    if (op === '%') {
      if (!(lt && lt.base === 'int' && rt && rt.base === 'int')) {
        throw new Error("codegen: '%' on non-integer operands has no C lowering");
      }
      return `eig_mod(${emitExpr(node.l, ctx)}, ${emitExpr(node.r, ctx)})`;
    }
    if (['<', '<=', '>', '>=', '==', '!='].includes(op)) {
      // Record/array equality is fieldwise/elementwise (helpers above);
      // an ordering on a struct has no C form and no language meaning the
      // checker admits, so it refuses by name here rather than casting.
      if (lt?.base === 'record' || lt?.base === 'array' || rt?.base === 'record' || rt?.base === 'array') {
        if (op !== '==' && op !== '!=') {
          throw new Error(`codegen: operator '${op}' on a ${lt?.base === 'array' || rt?.base === 'array' ? 'array' : 'record'} value has no C lowering`);
        }
        const h = equalityHelper(lt?.base === 'record' || lt?.base === 'array' ? lt : rt);
        const call = `${h}(${emitExpr(node.l, ctx)}, ${emitExpr(node.r, ctx)})`;
        return op === '==' ? call : `(!${call})`;
      }
      // Enum and string operands compare as strings; the IR says which, and
      // the C form follows from it rather than from a guess about the operand.
      if ((op === '==' || op === '!=') && (lt?.base === 'enum' || lt?.base === 'string' || rt?.base === 'enum' || rt?.base === 'string')) {
        return `(strcmp(${emitExpr(node.l, ctx)}, ${emitExpr(node.r, ctx)}) ${op === '==' ? '==' : '!='} 0)`;
      }
      if (lt?.base === 'int' && rt?.base === 'int') return `(${emitExpr(node.l, ctx)} ${op} ${emitExpr(node.r, ctx)})`;
      if (lt?.base === 'bool' && rt?.base === 'bool') return `(${emitExpr(node.l, ctx)} ${op} ${emitExpr(node.r, ctx)})`;
      return `((double)(${emitExpr(node.l, ctx)}) ${op} (double)(${emitExpr(node.r, ctx)}))`;
    }
    if (lt?.base === 'record' || lt?.base === 'array' || rt?.base === 'record' || rt?.base === 'array') {
      throw new Error(`codegen: operator '${op}' on a record/array value has no C lowering`);
    }
    if (op === '/') return `((double)(${emitExpr(node.l, ctx)}) / (double)(${emitExpr(node.r, ctx)}))`;
    if (['+', '-', '*'].includes(op)) {
      if (lt?.base === 'int' && rt?.base === 'int') {
        const name = { '+': 'add', '-': 'sub', '*': 'mul' }[op];
        return `eig_int_${name}(${emitExpr(node.l, ctx)}, ${emitExpr(node.r, ctx)})`;
      }
      return `((double)(${emitExpr(node.l, ctx)}) ${op} (double)(${emitExpr(node.r, ctx)}))`;
    }
    throw new Error(`codegen: operator '${op}' has no C lowering`);
  }

  function emitBuiltin(node, ctx) {
    const name = node.name;
    const a = () => emitExpr(node.args[0], ctx);
    const b = () => emitExpr(node.args[1], ctx);
    const at = node.args[0]?.t?.base;
    // `print` is exempt: an array of scalars has a C printer (below), and the
    // checker is what refuses a record or an array of aggregates.
    if (name !== 'print' && (at === 'record' || at === 'array'
        || node.args[1]?.t?.base === 'record' || node.args[1]?.t?.base === 'array')) {
      throw new Error(`codegen: builtin '${name}' on a record/array value has no C lowering`);
    }
    switch (name) {
      case 'abs': return at === 'int' ? `eig_iabs(${a()})` : `fabs(${a()})`;
      case 'min': return at === 'int' ? `eig_imin(${a()}, ${b()})` : `eig_min(${a()}, ${b()})`;
      case 'max': return at === 'int' ? `eig_imax(${a()}, ${b()})` : `eig_max(${a()}, ${b()})`;
      case 'sqrt': return `sqrt(${a()})`;
      case 'floor': return `eig_int_floor(floor(${a()}))`;
      case 'ceil': return `eig_int_ceil(ceil(${a()}))`;
      // `round` is the interpreter's `Math.round` (ties toward +inf), not
      // libm's `round` (ties away from zero), and its result is an int like the
      // two above (docs/ESIR-v0.2.md §1.31).
      case 'round': return `eig_int_round(eig_round(${a()}))`;
      case 'sin': return `eig_fd_sin(${a()})`;
      case 'cos': return `eig_fd_cos(${a()})`;
      case 'exp': return `eig_fd_exp(${a()})`;
      case 'log': return `eig_fd_log(${a()})`;
      case 'pow': {
        // Repeated multiplication for a literal integer exponent, matching
        // the Rust backend's powi path (see eig_powi in the preamble).
        const k = foldedNumber(node.args[1]);
        if (k !== null && Number.isInteger(k) && Math.abs(k) <= 64) return `eig_powi(${a()}, ${k})`;
        throw new Error('codegen: pow in C needs a literal integer exponent (|n| <= 64)');
      }
      // A string's length in bytes, the same number `len` gives in the
      // interpreter and Rust: only a string reaches here, because an array's
      // length is folded into a number by the checker (it is in the type).
      case 'len': return `((int64_t)strlen(${a()}))`;
      case 'print': return `${printHelperFor(node.args[0]?.t)}(${a()})`;
      default:
        throw new Error(`codegen: builtin '${name}' has no C lowering`);
    }
  }

  function emitExpr(node, ctx) {
    switch (node.k) {
      case 'num': {
        const t = node.t || {};
        if (t.base === 'int' && Number.isInteger(node.v)) return `${node.v}LL`;
        return cDouble(node.v);
      }
      case 'bool': return node.v ? 'true' : 'false';
      case 'str': return `"${cString(node.v ?? '')}"`;
      case 'enumlit': return `"${cString(node.variant)}"`;
      case 'const': {
        if ((node.name || 'PI') === 'PI') return 'EIG_PI';
        throw new Error(`codegen: constant '${node.name}' has no C lowering`);
      }
      case 'ident': return localCName(ctx, node.name, 'identifier');
      case 'field': {
        const obj = node.obj;
        // A record value: member access on whatever produced it — a local
        // or parameter, a call result, an index, a nested field, a literal.
        // Records are value structs, so `.field` is the C spelling (the
        // cfg/profile search structs below are the only other `.`).
        if (obj && obj.t?.base === 'record') {
          return `${emitExpr(obj, ctx)}.${escIdent(node.name)}`;
        }
        if (obj && obj.k === 'ident' && (obj.name === 'cfg' || obj.name === 'profile') && ctx.decl && !ctx.locals.has(obj.name)) {
          if (obj.name === 'profile' && !ctx.decl.profile) throw new Error(`codegen: objective reads profile.${node.name} but the search declares no profile`);
          // Integer dimensions stay int64_t (so modulo, indexing and int
          // arithmetic see integers), enum dimensions stay strings, real
          // dimensions are doubles.
          const base = obj.name === 'cfg' ? `cfg->${escIdent(node.name)}` : `profile.${escIdent(node.name)}`;
          return node.t?.base === 'real' ? `((double)${base})` : base;
        }
        throw new Error(`codegen: field access '.${node.name}' has no C lowering`);
      }
      case 'cast': {
        const inner = emitExpr(node.e, ctx);
        const from = node.e.t?.base;
        const to = node.t?.base;
        if (to === 'real' && from === 'int') return `((double)${inner})`;
        if (to === 'int' && from === 'real') return `((int64_t)${inner})`;
        return inner;
      }
      case 'convert': {
        if (!Number.isFinite(node.factor)) throw new Error('codegen: unit conversion factor is not finite');
        return `((${emitExpr(node.e, ctx)}) * ${cDouble(node.factor)})`;
      }
      case 'unary': {
        if (node.op === '-') return `(-(${emitExpr(node.e, ctx)}))`;
        if (node.op === '!') return `(!${emitExpr(node.e, ctx)})`;
        throw new Error(`codegen: unary '${node.op}' has no C lowering`);
      }
      case 'binary': return emitBinary(node, ctx);
      case 'builtin': return emitBuiltin(node, ctx);
      case 'call': {
        if (!fnByName.has(node.name)) throw new Error(`codegen: call to unknown function '${node.name}' in the C backend`);
        const args = (node.args || []).map((arg) => emitExpr(arg, ctx)).join(', ');
        return `eig_fn_${escIdent(node.name)}(${args})`;
      }
      case 'index': {
        const objType = node.obj?.t;
        if (!objType || objType.base !== 'array') {
          throw new Error("codegen: array subscript on a value that is not an array in the C backend");
        }
        return `${emitExpr(node.obj, ctx)}.v[${subscript(node.idx, objType.size, emitExpr(node.idx, ctx))}]`;
      }
      case 'arraylit': {
        const elems = node.elems || [];
        const elemType = node.t?.elem || elems[0]?.t;
        if (!elemType) throw new Error('codegen: array literal without an element type in the C backend');
        const td = arrayTypedef({ base: 'array', elem: elemType, size: node.t?.size ?? elems.length });
        const parts = elems.map((e, i) => `.v[${i}] = ${emitExpr(e, ctx)}`);
        return `((${td}){ ${parts.join(', ')} })`;
      }
      case 'print': return `${printHelperFor(node.e.t)}(${emitExpr(node.e, ctx)})`;
      case 'recordlit': {
        const td = cTypeOfFull(node.t || { base: 'record', name: node.name }, `record literal '${node.name}'`);
        const parts = (node.fields || []).map((f) => `.${escIdent(f.name)} = ${emitExpr(f.e, ctx)}`);
        if (parts.length === 0) parts.push('._empty = 0');
        return `((${td}){ ${parts.join(', ')} })`;
      }
      // `replay log` as a value: the chain head as an int (docs/ESIR-v0.2.md §1.23).
      case 'replay': return `EIG_STORE_${escIdent(node.store)}_replay()`;
      // A service method call (docs/ESIR-v0.2.md §1.39): a plain call to the
      // mangled function emitted below. Whether the call is *allowed* is the
      // checker's ES0502 decision, made before either engine runs.
      case 'svcmethod': {
        const args = (node.args || []).map((a) => emitExpr(a, ctx)).join(', ');
        return `${serviceFnName(node.service, node.method)}(${args || 'void'})`;
      }
      case 'range': throw new Error('codegen: a range value has no C lowering outside a for-loop');
      default: throw new Error(`codegen: '${node.k}' has no C lowering`);
    }
  }

  function emitBlock(stmts, ctx, depth, out) {
    // A block's lets do not leak: each block emits against a copy of the
    // binding map (the rename counters stay shared, so names stay unique
    // across the whole function body).
    const inner = { decl: ctx.decl, locals: new Map(ctx.locals), counters: ctx.counters, loopDepth: ctx.loopDepth ?? 0 };
    for (const s of stmts || []) emitStmt(s, inner, depth, out);
  }

  function emitStmt(node, ctx, depth, out) {
    const pad = '    '.repeat(depth);
    switch (node.k) {
      case 'let': {
        const code = emitExpr(node.e, ctx);
        const cname = bindName(ctx, node.name);
        ctx.locals.set(node.name, { t: node.t, cname });
        out.push(`${pad}${cTypeOfFull(node.t, `let '${node.name}'`)} ${cname} = ${code};`);
        // Inside a loop body the binding runs again on the same storage, so it
        // destroys what the previous iteration bound (the interpreter applies
        // the same syntactic rule; see src/runtime.mjs).
        if ((ctx.loopDepth ?? 0) > 0 && node.t) out.push(chargeLine(pad, node, 'loop_let'));
        return;
      }
      // The journal primitives, lowered (docs/ESIR-v0.2.md §1.35). `admit`
      // binds the name the checker lets the rest of the body use and charges one
      // bit; `refuse` evaluates its expression for its effects, binds nothing
      // (the checker refuses a later use of the name, so there is nothing to
      // bind), and charges one bit. Neither is charged a `loop_let` slot when it
      // appears in a loop: that rule belongs to `let` statements, and the
      // interpreter's rule is per statement kind.
      case 'admit': {
        const code = emitExpr(node.e, ctx);
        const cname = bindName(ctx, node.name);
        ctx.locals.set(node.name, { t: node.e.t, cname });
        out.push(`${pad}${cTypeOfFull(node.e.t, `admit '${node.name}'`)} ${cname} = ${code};`);
        out.push(chargeFixedLine(pad, 'admit', 1));
        return;
      }
      case 'refuse': {
        out.push(`${pad}(void)(${emitExpr(node.e, ctx)});`);
        out.push(chargeFixedLine(pad, 'refuse', 1));
        return;
      }
      // `par` / `race`, lowered (docs/ESIR-v0.2.md §1.36): every branch of a
      // `par`, in source order, to completion; a `race` stops between branches
      // at the first one that cannot fail. The values are discarded — both are
      // statements — so `(void)(…)` is the whole evaluation.
      case 'par': {
        for (const b of node.branches) out.push(`${pad}(void)(${emitExpr(b, ctx)});`);
        return;
      }
      case 'race': {
        const opened = [];
        let level = depth;
        const P = () => '    '.repeat(level);
        for (let i = 0; i < node.branches.length; i += 1) {
          const b = node.branches[i];
          const last = i === node.branches.length - 1;
          const outcome = branchOutcome(b);
          if (last || outcome === 'always') {
            out.push(`${P()}(void)(${emitExpr(b, ctx)});`);
            break;
          }
          if (outcome === 'never') {
            out.push(`${P()}(void)(${emitExpr(b, ctx)});`);
            continue;
          }
          const name = `__es_win_${stmtUniq++}`;
          out.push(`${P()}bool ${name} = ${emitExpr(b, ctx)};`);
          out.push(`${P()}if (!${name}) {`);
          opened.push(level);
          level += 1;
        }
        for (let k = opened.length - 1; k >= 0; k -= 1) out.push(`${'    '.repeat(opened[k])}}`);
        return;
      }
      case 'assign': {
        out.push(`${pad}${localCName(ctx, node.name, 'assignment target')} = ${emitExpr(node.e, ctx)};`);
        out.push(chargeLine(pad, node, 'rebind'));
        return;
      }
      case 'indexassign': {
        // Index and value may both read the array being written
        // (`a[0] = a[1] + 1`), and C leaves that evaluation order
        // unspecified: evaluate both into temporaries first, as the Rust
        // backend does through eig_index_set.
        const id = stmtUniq++;
        const vt = cTypeOfFull(node.e.t, 'assigned value');
        const targetType = ctx.locals.get(node.name)?.t;
        const sub = subscript(node.idx, targetType?.size, `__es_i_${id}`);
        out.push(`${pad}{ int64_t __es_i_${id} = ${emitExpr(node.idx, ctx)}; ${vt} __es_v_${id} = ${emitExpr(node.e, ctx)}; ${localCName(ctx, node.name, 'index-assignment target')}.v[${sub}] = __es_v_${id}; }`);
        out.push(chargeLine(pad, node, 'element'));
        return;
      }
      case 'pathassign': {
        // A field write, or a path with more than one subscript. The same
        // temporaries-before-writes rule as `indexassign`: neither an index nor
        // the value may be reordered after a write, so all of them are computed
        // first and the place is then assembled left to right.
        const id = stmtUniq++;
        const vt = cTypeOfFull(node.e.t, 'assigned value');
        const pre = [];
        let place = localCName(ctx, node.name, 'path-assignment target');
        // The place is assembled left to right, and so is its type: an index
        // step needs the length of the array it subscripts (docs/ESIR-v0.2.md
        // §1.33), which is the declared type of the level above it.
        let atType = ctx.locals.get(node.name)?.t;
        node.path.forEach((step, i) => {
          if (step.k === 'idx') {
            pre.push(`int64_t __es_i_${id}_${i} = ${emitExpr(step.e, ctx)};`);
            const sub = subscript(step.e, atType?.base === 'array' ? atType.size : null, `__es_i_${id}_${i}`);
            place = `${place}.v[${sub}]`;
            atType = atType?.elem;
          } else {
            atType = fieldTypeOf(atType, step.name);
            place = `${place}.${escIdent(step.name)}`;
          }
        });
        const last = node.path[node.path.length - 1];
        out.push(`${pad}{ ${pre.join(' ')} ${vt} __es_v_${id} = ${emitExpr(node.e, ctx)}; ${place} = __es_v_${id}; }`);
        out.push(chargeLine(pad, node, last && last.k === 'f' ? 'field' : 'element'));
        return;
      }
      case 'expr': {
        out.push(`${pad}${emitExpr(node.e, ctx)};`);
        return;
      }
      case 'print': {
        out.push(`${pad}${printHelperFor(node.e.t)}(${emitExpr(node.e, ctx)});`);
        return;
      }
      // `replay log` on its own line: the chain is verified (and the program stops
      // with the same sentence as the interpreter if it does not), and the head is
      // discarded, exactly as the interpreter discards the statement's value.
      case 'replay': {
        out.push(`${pad}(void)EIG_STORE_${escIdent(node.store)}_replay();`);
        return;
      }
      case 'return': {
        out.push(node.e ? `${pad}return ${emitExpr(node.e, ctx)};` : `${pad}return;`);
        return;
      }
      case 'if': {
        out.push(`${pad}if (${emitExpr(node.test, ctx)}) {`);
        emitBlock(node.then, ctx, depth + 1, out);
        if (node.else && node.else.length > 0) {
          out.push(`${pad}} else {`);
          emitBlock(node.else, ctx, depth + 1, out);
        }
        out.push(`${pad}}`);
        return;
      }
      case 'while': {
        out.push(`${pad}while (${emitExpr(node.test, ctx)}) {`);
        emitBlock(node.body, { ...ctx, loopDepth: (ctx.loopDepth ?? 0) + 1 }, depth + 1, out);
        out.push(`${pad}}`);
        return;
      }
      case 'for': {
        if (node.over === 'array') {
          // One element per iteration, by value: the array is copied once into a
          // local (struct assignment copies in C), and the loop variable is a
          // fresh copy of one element, so a write to it cannot reach the array.
          const id = stmtUniq++;
          const arrT = cTypeOfFull(node.iter.t, 'iterated array');
          const elemT = cTypeOfFull(node.elem, 'iterated array element');
          const inner = {
            decl: ctx.decl, locals: new Map(ctx.locals), counters: ctx.counters,
            loopDepth: (ctx.loopDepth ?? 0) + 1,
          };
          const varCName = bindName(inner, node.name);
          inner.locals.set(node.name, { t: node.elem, cname: varCName });
          out.push(`${pad}{ ${arrT} __es_iter_${id} = ${emitExpr(node.iter, ctx)};`);
          out.push(`${pad}  for (size_t __es_k_${id} = 0; __es_k_${id} < ${node.iter.t.size}; ++__es_k_${id}) {`);
          out.push(`${pad}    ${elemT} ${varCName} = __es_iter_${id}.v[__es_k_${id}];`);
          for (const st of node.body || []) emitStmt(st, inner, depth + 2, out);
          out.push(`${pad}  } }`);
          return;
        }
        if (node.iter?.k !== 'range') {
          throw new Error('codegen: for-loop over a non-range value is not supported by the C backend');
        }
        // Inclusive range, ascending or descending as the Rust backend's
        // `lo..=hi` / `(hi..=lo).rev()`: bounds are evaluated once into
        // temporaries, the loop variable is bound fresh per iteration (so a
        // write to it in the body cannot disturb the iteration), and the
        // advance is guarded so the final step cannot overflow past hi.
        const id = stmtUniq++;
        const inner = {
          decl: ctx.decl, locals: new Map(ctx.locals), counters: ctx.counters,
          loopDepth: (ctx.loopDepth ?? 0) + 1,
        };
        const varCName = bindName(inner, node.name);
        inner.locals.set(node.name, { t: { base: 'int' }, cname: varCName });
        out.push(`${pad}{ int64_t __es_lo_${id} = ${emitExpr(node.iter.lo, ctx)}; int64_t __es_hi_${id} = ${emitExpr(node.iter.hi, ctx)};`);
        out.push(`${pad}  int64_t __es_step_${id} = __es_lo_${id} <= __es_hi_${id} ? 1 : -1;`);
        out.push(`${pad}  for (int64_t __es_cur_${id} = __es_lo_${id}; ; __es_cur_${id} += __es_step_${id}) {`);
        out.push(`${pad}    int64_t ${varCName} = __es_cur_${id};`);
        for (const s of node.body || []) emitStmt(s, inner, depth + 2, out);
        out.push(`${pad}    if (__es_cur_${id} == __es_hi_${id}) break;`);
        out.push(`${pad}  } }`);
        return;
      }
      default:
        throw new Error(`codegen: cannot lower statement kind '${node.k}' in the C backend`);
    }
  }


  // ---- preamble ----
  lines.push('/* Generated by Eigenstate (C backend). Do not edit. */');
  lines.push('#include <stdio.h>');
  lines.push('#include <stdlib.h>');
  lines.push('#include <string.h>');
  lines.push('#include <math.h>');
  lines.push('#include <stdint.h>');
  lines.push('#include <stdbool.h>');
  if (storeLines) {
    // Only a program with a store needs the file system, and only it pays for
    // the two includes (no code is added by a header, but keeping the list equal
    // to what the program uses is how the rest of this emitter reads).
    lines.push('#include <errno.h>');
    lines.push('#include <sys/stat.h>');
    lines.push('#include <sys/types.h>');
  }
  // M_PI is not exposed under -std=c99 on glibc, so the constant is ours.
  lines.push('#define EIG_PI 3.14159265358979323846');
  lines.push('');
  // `min`/`max` are the IEEE 754 `minimum`/`maximum` *number* operations, which
  // is what the interpreter's `Math.min`/`Math.max` implement: NaN propagates,
  // and -0 is below +0 (docs/ESIR-v0.2.md §1.34). `a < b ? a : b` was wrong
  // twice — it returned the second argument when the two were equal, so
  // `max(0.0, -0.0)` printed `-0` and `min(-0.0, 0.0)` printed `0`; and with
  // NaN in the first position it returned the second argument instead of NaN.
  lines.push('static double eig_min(double a, double b) {');
  lines.push('    if (isnan(a) || isnan(b)) return a + b;');
  lines.push('    if (a == 0.0 && b == 0.0) return (signbit(a) || signbit(b)) ? -0.0 : 0.0;');
  lines.push('    return a < b ? a : b;');
  lines.push('}');
  lines.push('static double eig_max(double a, double b) {');
  lines.push('    if (isnan(a) || isnan(b)) return a + b;');
  lines.push('    if (a == 0.0 && b == 0.0) return (signbit(a) && signbit(b)) ? -0.0 : 0.0;');
  lines.push('    return a > b ? a : b;');
  lines.push('}');
  // `pow` with a literal integer exponent is repeated multiplication, matching
  // the Rust backend's `powi` path and avoiding a libm call both engines could
  // round differently.
  lines.push('static double eig_powi(double x, int n) {');
  lines.push('    if (n == 0) return 1.0;');
  lines.push('    if (n < 0) return 1.0 / eig_powi(x, -n);');
  lines.push('    double acc = 1.0;');
  lines.push('    for (int i = 0; i < n; i++) acc *= x;');
  lines.push('    return acc;');
  lines.push('}');
  if (intBuiltins.size > 0) {
    lines.push('// A real-to-int conversion is an `int`: NaN and a magnitude past');
    lines.push('// ±(2^53 - 1) have no int value, and C\'s cast is undefined behaviour');
    lines.push('// there while Rust\'s saturates — so both refuse with one sentence');
    lines.push('// instead (src/int-range.mjs, docs/ESIR-v0.2.md §1.31).');
    if (intBuiltins.has('round')) {
      lines.push('static double eig_round(double x) {');
      lines.push('    // The nearest integer, ties toward +inf — the interpreter\'s `Math.round`.');
      lines.push('    // Not libm\'s `round` (ties away from zero) and not `floor(x + 0.5)`');
      lines.push('    // (`0.49999999999999994 + 0.5` rounds up to 1). `x - f` is exact.');
      lines.push('    if (!isfinite(x)) return x;');
      lines.push('    double f = floor(x);');
      lines.push('    double d = x - f;');
      lines.push('    return d >= 0.5 ? f + 1.0 : f;');
      lines.push('}');
    }
    for (const name of ['floor', 'ceil', 'round']) {
      if (!intBuiltins.has(name)) continue;
      lines.push(`static int64_t eig_int_${name}(double x) {`);
      lines.push(`    if (x != x) { fprintf(stderr, "%s\\n", "${cString(intRangeMessage(name, 'nan'))}"); exit(1); }`);
      lines.push(`    if (!(x >= -9007199254740991.0 && x <= 9007199254740991.0)) { fprintf(stderr, "%s\\n", "${cString(intRangeMessage(name, 'range'))}"); exit(1); }`);
      lines.push('    return (int64_t)x;');
      lines.push('}');
    }
    lines.push('');
  }
  if (needsIndexCheck) {
    lines.push('// An index outside the array is a refusal, not a read past the struct:');
    lines.push('// this backend used to subscript `.v[i]` unchecked, which is undefined');
    lines.push('// behaviour that printed whatever memory held, while the interpreter');
    lines.push('// reported a sentence and Rust panicked (docs/ESIR-v0.2.md §1.33,');
    lines.push('// src/array-bounds.mjs). Constant indices are not checked: they are in');
    lines.push('// range or the checker refused the program (ES0306).');
    lines.push(`static int64_t eig_index(int64_t i, int64_t len) { if (i < 0 || i >= len) { fprintf(stderr, "${cString(indexBoundsMessage('%lld', '%lld'))}\\n", (long long)i, (long long)len); exit(1); } return i; }`);
    lines.push('');
  }
  if (intOps.size > 0) {
    lines.push('// `int` arithmetic is exact in ±(2^53 - 1) — the range the interpreter');
    lines.push('// has and the one every `int` conversion enforces — so a `+`/`-`/`*` that');
    lines.push('// leaves it is refused here rather than wrapping (as C would) or panicking');
    lines.push('// (as Rust would) while the interpreter printed a double');
    lines.push('// (src/int-range.mjs, docs/ESIR-v0.2.md §1.32). The bound is tested in');
    lines.push('// double precision: an in-range exact result is representable, and an');
    lines.push('// out-of-range one rounds to a double at least 2^53, so the comparison');
    lines.push('// cannot miss and cannot fire falsely.');
    if (intOps.has('%')) {
      lines.push('// A zero divisor that is a value is a failure like any other, not a signal:');
      lines.push('// `a % 0` raised SIGFPE here while the interpreter reported a sentence and');
      lines.push('// Rust panicked (docs/ESIR-v0.2.md §1.32). A literal zero divisor is a');
      lines.push('// checker error (ES0301); this is the one that is a value.');
      lines.push(`static int64_t eig_mod(int64_t a, int64_t b) { if (b == 0) { fprintf(stderr, "%s\\n", "${cString(intModuloMessage())}"); exit(1); } return a % b; }`);
    }
    for (const [op, name] of [['+', 'add'], ['-', 'sub'], ['*', 'mul']]) {
      if (!intOps.has(op)) continue;
      lines.push(`static int64_t eig_int_${name}(int64_t a, int64_t b) {`);
      lines.push(`    double r = (double)a ${op} (double)b;`);
      lines.push(`    if (r > 9007199254740991.0 || r < -9007199254740991.0) { fprintf(stderr, "%s\\n", "${cString(intArithmeticMessage(op))}"); exit(1); }`);
      lines.push(op === '*' ? '    return a * b;' : `    return a ${op} b;`);
      lines.push('}');
    }
    lines.push('');
  }
  // JSON numbers: `Number::toString`, the rule `JSON.stringify` uses, which is
  // the rule the interpreter's record has always followed (docs/ESIR-v0.2.md
  // §1.28). It is not `%.17g` — that prints the exact value (`9.9999999999999995e-07`
  // for the double nearest 1e-6), and it is not `%.17g`-with-trimming either:
  // the digits have to be the *shortest* that round-trip, and the layout has to
  // switch to exponent notation exactly outside 1e-6..1e21. So the digits are
  // the shortest that `strtod` reads back as the same double (`eig_shortest`
  // above), and the layout is written out here the way the Rust backend's
  // `eig_num_text` writes it.
  lines.push('/* Split `%.*e`-form text into its digits (no dot, no sign) and the exponent of');
  lines.push('   the leading digit. Trailing zeros are dropped here because a `%.*e` mantissa');
  lines.push('   may carry them and they are never part of the shortest form. */');
  lines.push('static int eig_e_split(const char *text, char *digits, int *exp10, int cap) {');
  lines.push('    int n = 0; const char *q = text;');
  lines.push('    if (*q == \'-\' || *q == \'+\') q++;');
  lines.push('    for (; *q != 0 && *q != \'e\'; q++) {');
  lines.push('        if (*q >= \'0\' && *q <= \'9\' && n < cap - 1) digits[n++] = *q;');
  lines.push('    }');
  lines.push('    digits[n] = 0;');
  lines.push('    *exp10 = *q ? (int)strtol(q + 1, NULL, 10) : 0;');
  lines.push('    return n;');
  lines.push('}');
  lines.push('');
  lines.push('/* The same, with the mantissa\'s trailing zeros dropped: `%.*e` writes them and');
  lines.push('   they are never part of a shortest form. Only the accepted candidate goes');
  lines.push('   through this — a candidate that is bumped must keep its last place. */');
  lines.push('static int eig_e_digits(const char *text, char *digits, int *exp10, int cap) {');
  lines.push('    int n = eig_e_split(text, digits, exp10, cap);');
  lines.push('    while (n > 1 && digits[n - 1] == \'0\') n--;');
  lines.push('    digits[n] = 0;');
  lines.push('    return n;');
  lines.push('}');
  lines.push('');
  lines.push('/* Move the last digit of `text` by `delta` (+1 or -1), writing an equivalent');
  lines.push('   `%.*e`-form text to `out`. */');
  lines.push('static bool eig_e_bump(const char *text, int delta, char *out, size_t cap) {');
  lines.push('    char digits[32];');
  lines.push('    int exp10 = 0;');
  lines.push('    int n = eig_e_split(text, digits, &exp10, (int)sizeof digits);');
  lines.push('    int i = n - 1;');
  lines.push('    if (delta > 0) {');
  lines.push('        for (; i >= 0; i--) { if (digits[i] != \'9\') { digits[i]++; break; } digits[i] = \'0\'; }');
  lines.push('        if (i < 0) {');
  lines.push('            for (int k = n - 1; k > 0; k--) digits[k] = digits[k - 1];');
  lines.push('            digits[0] = \'1\';');
  lines.push('            exp10 += 1;');
  lines.push('        }');
  lines.push('    } else {');
  lines.push('        for (; i >= 0; i--) { if (digits[i] != \'0\') { digits[i]--; break; } digits[i] = \'9\'; }');
  lines.push('        if (i < 0) return false;');
  lines.push('        if (digits[0] == \'0\') {');
  lines.push('            for (int k = 0; k + 1 < n; k++) digits[k] = digits[k + 1];');
  lines.push('            n -= 1;');
  lines.push('            exp10 -= 1;');
  lines.push('        }');
  lines.push('    }');
  lines.push('    while (n > 1 && digits[n - 1] == \'0\') n--;');
  lines.push('    digits[n] = 0;');
  lines.push('    snprintf(out, cap, "%c.%se%d", digits[0], digits + 1, exp10);');
  lines.push('    return true;');
  lines.push('}');
  lines.push('');
  lines.push('static int eig_shortest(double a, char *digits, int *exp10, int cap) {');
  lines.push('    char buf[64], cand[64];');
  lines.push('    for (int p = 0; p <= 16; p++) {');
  lines.push('        snprintf(buf, sizeof buf, "%.*e", p, a);');
  lines.push('        if (strtod(buf, NULL) == a) return eig_e_digits(buf, digits, exp10, cap);');
  lines.push('        for (int d = -1; d <= 1; d += 2) {');
  lines.push('            if (!eig_e_bump(buf, d, cand, sizeof cand)) continue;');
  lines.push('            if (strtod(cand, NULL) == a) return eig_e_digits(cand, digits, exp10, cap);');
  lines.push('        }');
  lines.push('    }');
  lines.push('    snprintf(buf, sizeof buf, "%.17e", a);');
  lines.push('    return eig_e_digits(buf, digits, exp10, cap);');
  lines.push('}');
  lines.push('');

  lines.push('static void eig_json_f64(double v) {');
  lines.push('    if (!isfinite(v)) { fputs("null", stdout); return; }');
  lines.push('    if (v == 0.0) { fputs("0", stdout); return; }');
  lines.push('    char digits[32];');
  lines.push('    int exp = 0;');
  lines.push("    int n = eig_shortest(fabs(v), digits, &exp, (int)sizeof digits);");
  lines.push('    if (v < 0) fputc(\'-\', stdout);');
  lines.push('    if (exp >= -6 && exp <= 20) {');
  lines.push('        if (exp < 0) {');
  lines.push('            fputs("0.", stdout);');
  lines.push('            for (int i = 0; i < -exp - 1; i++) fputc(\'0\', stdout);');
  lines.push('            fputs(digits, stdout);');
  lines.push('        } else if (exp + 1 >= n) {');
  lines.push('            fputs(digits, stdout);');
  lines.push('            for (int i = 0; i < exp + 1 - n; i++) fputc(\'0\', stdout);');
  lines.push('        } else {');
  lines.push('            printf("%.*s.", exp + 1, digits);');
  lines.push('            fputs(digits + exp + 1, stdout);');
  lines.push('        }');
  lines.push('    } else if (n == 1) {');
  lines.push('        printf("%se%c%d", digits, exp < 0 ? \'-\' : \'+\', exp < 0 ? -exp : exp);');
  lines.push('    } else {');
  lines.push('        printf("%c.%se%c%d", digits[0], digits + 1, exp < 0 ? \'-\' : \'+\', exp < 0 ? -exp : exp);');
  lines.push('    }');
  lines.push('}');
  lines.push('static int eig_cmp(double a, double b, bool maximize) {');
  lines.push('    int c = (a < b) ? -1 : ((a > b) ? 1 : 0);');
  lines.push('    return maximize ? -c : c;');
  lines.push('}');
  lines.push('static int64_t eig_iabs(int64_t a) { return a < 0 ? -a : a; }');
  lines.push('static int64_t eig_imin(int64_t a, int64_t b) { return a < b ? a : b; }');
  lines.push('static int64_t eig_imax(int64_t a, int64_t b) { return a > b ? a : b; }');
  // `print` values, mirroring the Rust backend's Display: integers decimal,
  // booleans true/false, strings raw, reals as the shortest decimal that
  // round-trips, in positional notation (never an exponent). Each helper
  // returns its argument, so print works as a statement and as a value —
  // the same shape as the Rust printer's builtin.
  lines.push('static int64_t eig_print_int(int64_t v) { printf("%lld\\n", (long long)v); return v; }');
  lines.push('static bool eig_print_bool(bool v) { fputs(v ? "true\\n" : "false\\n", stdout); return v; }');
  lines.push('static const char *eig_print_string(const char *v) { fputs(v, stdout); fputc(\'\\n\', stdout); return v; }');
  // The real printer is split in two because an array prints its elements on one
  // line: `eig_put_double` writes the digits with no newline, and
  // `eig_print_double` is that plus a newline, so `print x` and `print [x, y]`
  // cannot drift into two number formats.
  lines.push('static void eig_put_double(double v) {');
  lines.push('    if (!isfinite(v)) { fputs(v != v ? "NaN" : (v < 0 ? "-inf" : "inf"), stdout); return; }');
  lines.push('    if (v == 0.0) { fputs(signbit(v) ? "-0" : "0", stdout); return; }');
  lines.push("    if (v < 0) fputc('-', stdout);");
  lines.push('    char digits[40];');
  lines.push('    int exp10 = 0;');
  lines.push("    int ndig = eig_shortest(fabs(v), digits, &exp10, (int)sizeof digits);");
  // The digits carry no point of their own: the leading digit is the one with
  // the exponent, so one digit sits before the point by definition.
  lines.push('    int intdigits = 1 + exp10;');
  lines.push('    if (intdigits <= 0) {');
  lines.push('        fputs("0.", stdout);');
  lines.push("        for (int i = 0; i < -intdigits; i++) fputc('0', stdout);");
  lines.push('        for (int i = 0; i < ndig; i++) fputc(digits[i], stdout);');
  lines.push('    } else if (intdigits >= ndig) {');
  lines.push('        for (int i = 0; i < ndig; i++) fputc(digits[i], stdout);');
  lines.push("        for (int i = ndig; i < intdigits; i++) fputc('0', stdout);");
  lines.push('    } else {');
  lines.push('        for (int i = 0; i < intdigits; i++) fputc(digits[i], stdout);');
  lines.push("        fputc('.', stdout);");
  lines.push('        for (int i = intdigits; i < ndig; i++) fputc(digits[i], stdout);');
  lines.push('    }');
  lines.push('}');
  lines.push('static double eig_print_double(double v) { eig_put_double(v); fputc(\'\\n\', stdout); return v; }');
  lines.push('');

  // ---- certified search prelude (src/certify.mjs, src/interval.mjs) ----
  // Emitted once, before any search, exactly as the Rust backend emits it once:
  // interval arithmetic, box coordinates, splitting and the proof queue.
  // The scalar fdlibm functions come first: the certified prelude's
  // transcendental enclosures call them, and C reads definitions top-down
  // (docs/ESIR-v0.2.md §1.42).
  if (needsFdlibm) {
    lines.push(FDLIBM_C);
    lines.push('');
  }

  if (searches.some((d) => d.strategy === 'certify')) {
    // The constraint pass travels only with a search that has constraints
    // (docs/ESIR-v0.2.md §1.45): nothing else calls it, and an unconstrained
    // certificate proves the same bound without it.
    const needsConstraints = searches.some((d) => d.strategy === 'certify' && (d.constraints || []).length > 0);
    for (const line of certifyPrelude(needsFdlibm, needsConstraints)) lines.push(line);
    lines.push('');
  }

  if (storeLines) {
    lines.push(...storeLines.preamble);
  }

  // ---- profiles ----
  for (const prof of m.profiles) {
    const tname = `EigProfile_${escIdent(prof.name)}`;
    if (prof.fields.length === 0) {
      lines.push(`typedef struct { int _empty; } ${tname};`);
      lines.push(`static ${tname} eig_profile_${escIdent(prof.name)}(void) { ${tname} p; p._empty = 0; return p; }`);
      continue;
    }
    lines.push(`typedef struct { ${prof.fields.map((f) => `${cTypeOf(f.type, `profile '${prof.name}' field '${f.name}'`)} ${escIdent(f.name)};`).join(' ')} } ${tname};`);
    const inits = prof.fields.map((f) => {
      const v = f.value;
      if (f.type.base === 'bool') return `.${escIdent(f.name)} = ${v ? 'true' : 'false'}`;
      if (f.type.base === 'int') return `.${escIdent(f.name)} = ${v}LL`;
      return `.${escIdent(f.name)} = ${cDouble(v)}`;
    }).join(', ');
    lines.push(`static ${tname} eig_profile_${escIdent(prof.name)}(void) { ${tname} p = { ${inits} }; return p; }`);
  }
  if (m.profiles.length > 0) lines.push('');

  // ---- functions ----
  // Every array type — and every record/array type an equality compares —
  // the module mentions is registered before any prototype or body uses
  // it (the walk is deterministic, so the numbering is too), then emitted
  // in dependency order, followed by the equality helpers over them.
  // Prototypes come first so calls may recurse and routines may be
  // mutually recursive, as the Rust backend allows.
  (function prescan(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(prescan); return; }
    if (node.base === 'array' && node.elem && Number.isInteger(node.size)) arrayTypedef(node);
    if (node.k === 'binary' && (node.op === '==' || node.op === '!=')) {
      if (node.lt?.base === 'record' || node.lt?.base === 'array') equalityHelper(node.lt);
      else if (node.rt?.base === 'record' || node.rt?.base === 'array') equalityHelper(node.rt);
    }
    // `print` of an aggregate (statement or builtin) needs its renderer declared
    // before the function that calls it, so it is registered here rather than
    // during body emission.
    if (node.k === 'print') aggPrintIfAggregate(node.e?.t);
    if (node.k === 'builtin' && node.name === 'print') aggPrintIfAggregate(node.argTypes?.[0]);
    Object.values(node).forEach(prescan);
  })(m);
  const typedefLines = emitTypedefs();
  if (typedefLines.length > 0) { lines.push(...typedefLines, ''); }
  if (aggPutLines.length > 0) {
    // The scalar renders an aggregate uses: the same digits/words as the scalar
    // printer, so `print x`, `print [x]` and `print R { x: x }` cannot drift.
    // Here rather than in the prelude above because which ones are needed is only
    // known once the prescan has walked the program.
    if (aggScalarPuts.has('int')) lines.push('static void eig_put_int(int64_t v) { printf("%lld", (long long)v); }');
    if (aggScalarPuts.has('bool')) lines.push('static void eig_put_bool(bool v) { fputs(v ? "true" : "false", stdout); }');
    if (aggScalarPuts.has('string')) lines.push('static void eig_put_string(const char *v) { fputs(v, stdout); }');
    // Prototypes first: a record's renderer may call the renderer of another
    // record declared later in the file.
    for (const { td, put } of aggPutNames) lines.push(`static void ${put}(${td} a);`);
    lines.push(...aggPutLines, '');
  }
  // The equality-helper flush waits until the memo machinery below has
  // registered the helpers its parameter keys need (a memoized fn whose
  // record/array parameter is never compared with == still needs one).
  const fnSignature = (tr) => {
    const retC = !tr.returns || tr.returns.base === 'void'
      ? 'void' : cTypeOfFull(tr.returns, `return type of '${tr.name}'`);
    const params = (tr.parameters || [])
      .map((pp) => `${cTypeOfFull(pp.type, `parameter '${pp.name}' of '${tr.name}'`)} ${escIdent(pp.name)}`)
      .join(', ');
    return { retC, params: params || 'void' };
  };
  // ---- subsample (src/codegen/sampling.mjs, the one sampling rule) ----
  // `strategy subsample k` evaluates k drawn positions instead of the whole
  // space. The draw has to be the *same* draw as the interpreter's and the
  // Rust backend's, so it is Floyd's algorithm over the same splitmix64
  // stream, and the positions come out ascending — the order both other
  // engines evaluate in. The space is decoded from a position, never
  // materialised: a 17^8 space is evaluated at k positions, and an array of
  // the whole space is what would make that impossible in every engine.
  //
  // Emitted only for a program that subsamples, so every other prelude is
  // unchanged.
  if (searches.some((d) => d.strategy === 'subsample')) {
    lines.push('static uint64_t eig_splitmix64(uint64_t *state) {');
    lines.push('    *state += 0x9E3779B97F4A7C15ull;');
    lines.push('    uint64_t z = *state;');
    lines.push('    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;');
    lines.push('    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;');
    lines.push('    return z ^ (z >> 31);');
    lines.push('}');
    // Floyd's algorithm: for j in [total-k, total), draw t < j+1 and take it
    // unless it is already taken, in which case take j (which cannot be). The
    // array is kept sorted by insertion, so the draw is returned ascending;
    // k is a declared sample count, and the insertion sort is O(k^2) on a
    // number the author wrote down, not on the space.
    lines.push('static size_t eig_subsample_indices(size_t total, size_t k, size_t *out) {');
    lines.push('    if (k == 0 || k >= total) {');
    lines.push('        for (size_t i = 0; i < total; i++) out[i] = i;');
    lines.push('        return total;');
    lines.push('    }');
    lines.push('    uint64_t state = 0x9E3779B97F4A7C15ull;');
    lines.push('    size_t n = 0;');
    lines.push('    for (size_t j = total - k; j < total; j++) {');
    lines.push('        size_t t = (size_t)(eig_splitmix64(&state) % (uint64_t)(j + 1));');
    lines.push('        size_t pos = 0;');
    lines.push('        while (pos < n && out[pos] < t) pos++;');
    lines.push('        size_t v = (pos < n && out[pos] == t) ? j : t;');
    lines.push('        size_t at = 0;');
    lines.push('        while (at < n && out[at] < v) at++;');
    lines.push('        for (size_t m = n; m > at; m--) out[m] = out[m - 1];');
    lines.push('        out[at] = v;');
    lines.push('        n++;');
    lines.push('    }');
    lines.push('    return n;');
    lines.push('}');
    lines.push('');
  }

  // ---- budgets (src/budget.mjs, invariant I1's second kind) ----
  // A `budget name = N` bounds how many configurations this *program* may
  // evaluate. Both engines count in the same loop order, increment before the
  // configuration is read, and stop with the same sentence; the selection rule
  // and the sentence live in src/budget.mjs so the two cannot drift.
  //
  // The counter is one static for the whole program, because the bound is
  // program-wide: two searches of the same space spend it twice. Emitted only
  // when the program declares a budget, so every other prelude is unchanged.
  const budget = effectiveBudget(m.budgets);
  if (budget) {
    lines.push('static unsigned long long eig_budget_used = 0;');
    lines.push('');
  }

  // ---- erasure accounting (src/thermo.mjs, I5) ----
  // The interpreter charges the declared storage width at every destructive
  // write; the binary charges the same sites, from the type the IR carries on
  // the statement (`wt`). The line it prints at the end of `main` is the
  // observable `tests/erasure_parity.test.mjs` holds to the interpreter.
  const writeBits = (node) => {
    const type = node.wt ?? node.t ?? null;
    if (type === null) return null;
    try {
      return bitsForType(type, recordDecls);
    } catch {
      return null;
    }
  };
  const thermoAnchor = lines.length;
  let charges = 0;
  const chargeLine = (pad, node, site) => {
    charges += 1;
    const bits = writeBits(node);
    if (bits === null) return `${pad}eig_thermo_unaccounted += 1;`;
    return `${pad}eig_thermo_${site}_bits += ${bits}u; eig_thermo_${site}_sites += 1;`;
  };
  // What a `race` branch does to the scan (docs/ESIR-v0.2.md §1.36): a branch
  // whose value cannot be `false` ends it, a `bool` branch ends it only when it
  // is `true`, and a void call has no value at all so it never ends it. The
  // decision comes from the IR type, exactly as in src/codegen/rust.mjs.
  const branchOutcome = (b) => {
    const base = b && b.t && b.t.base ? b.t.base : 'void';
    if (base === 'void') return 'never';
    if (base === 'bool') return 'dynamic';
    return 'always';
  };
  // `admit`/`refuse` charge a fixed one bit, not a declaration width: that is
  // what the interpreter charges (src/runtime.mjs), and the two reports are
  // compared (docs/ESIR-v0.2.md §1.35).
  const chargeFixedLine = (pad, site, bits) => {
    charges += 1;
    return `${pad}eig_thermo_${site}_bits += ${bits}u; eig_thermo_${site}_sites += 1;`;
  };
  // Emitted only when a program has a destroy-site, so a program that erases
  // nothing keeps its earlier output (and reports nothing: there is nothing).
  const thermoHelpers = [
    'static unsigned long long eig_thermo_rebind_bits = 0;',
    'static unsigned long long eig_thermo_rebind_sites = 0;',
    'static unsigned long long eig_thermo_element_bits = 0;',
    'static unsigned long long eig_thermo_element_sites = 0;',
    // A field write (`r.f = e`, `cs[i].f = e`) destroys the field's storage, not
    // an element's, so it is its own site here and in src/runtime.mjs.
    'static unsigned long long eig_thermo_field_bits = 0;',
    'static unsigned long long eig_thermo_field_sites = 0;',
    'static unsigned long long eig_thermo_loop_let_bits = 0;',
    'static unsigned long long eig_thermo_loop_let_sites = 0;',
    // `admit x = e` and `refuse x = e` each charge one bit, at their own site:
    // the interpreter counts them in `erasure_sites` and the binaries must too,
    // or the two reports describe different programs (docs/ESIR-v0.2.md §1.35).
    'static unsigned long long eig_thermo_admit_bits = 0;',
    'static unsigned long long eig_thermo_admit_sites = 0;',
    'static unsigned long long eig_thermo_refuse_bits = 0;',
    'static unsigned long long eig_thermo_refuse_sites = 0;',
    'static unsigned long long eig_thermo_unaccounted = 0;',
    'static void eig_print_thermo_stats(void) {',
    '    printf("{\\"thermo\\":{\\"bits_erased\\":%llu,\\"rebind\\":%llu,'
      + '\\"element\\":%llu,\\"field\\":%llu,\\"loop_let\\":%llu,\\"admit\\":%llu,'
      + '\\"refuse\\":%llu,\\"unaccounted\\":%llu}}\\n",',
    '        eig_thermo_rebind_bits + eig_thermo_element_bits + eig_thermo_field_bits'
      + ' + eig_thermo_loop_let_bits + eig_thermo_admit_bits + eig_thermo_refuse_bits,',
    '        eig_thermo_rebind_sites, eig_thermo_element_sites, eig_thermo_field_sites,',
    '        eig_thermo_loop_let_sites, eig_thermo_admit_sites, eig_thermo_refuse_sites,',
    '        eig_thermo_unaccounted);',
    '}',
    '',
  ];

  // ---- @derive Memo machinery (emitted only when used) ----
  // Wrapper/body split, as in the Rust backend: calls (including a body's
  // own recursive calls) resolve to the wrapper under the plain name,
  // which consults a per-function cache keyed by a struct of the
  // parameter values; the body keeps the original statements under the
  // `__es_body` name. Key equality is the generated fieldwise equality
  // (eqExprFor), so record/array/enum parameters key like any other
  // value; a NaN real parameter never hits, as in the Rust backend.
  // Caches are process-lifetime (the Rust backend's default mode; its
  // per-config reset exists only for calibration measurement, which the
  // C backend does not emit). Hit/miss counts print as the trailing
  // {"memo":{...}} line at the end of main, name-sorted, functions with
  // no calls omitted — the same line the other engines produce.
  const memoDecls = fnDecls.filter((t) => t.memoized);
  for (const tr of memoDecls) {
    for (const pp of tr.parameters || []) {
      if (pp.type.base === 'record' || pp.type.base === 'array') equalityHelper(pp.type);
    }
  }
  if (eqHelperLines.length > 0) { lines.push(...eqHelperLines, ''); }
  for (const tr of memoDecls) {
    const fnEsc = escIdent(tr.name);
    const fields = (tr.parameters || []).map((pp, i) => ({ name: `a${i}`, type: pp.type }));
    const keyTd = `EigMemoKey_${fnEsc}`;
    lines.push(fields.length === 0
      ? `typedef struct { int _empty; } ${keyTd};`
      : `typedef struct { ${fields.map((f) => `${cTypeOfFull(f.type, `memo key field of '${tr.name}'`)} ${f.name};`).join(' ')} } ${keyTd};`);
    const { retC } = fnSignature(tr);
    const entryTd = `EigMemoEntry_${fnEsc}`;
    lines.push(retC === 'void'
      ? `typedef struct { ${keyTd} key; } ${entryTd};`
      : `typedef struct { ${keyTd} key; ${retC} val; } ${entryTd};`);
    const eqParts = fields.map((f) => eqExprFor(f.type, `a.${f.name}`, `b.${f.name}`));
    lines.push(`static bool eig_memo_eq_${fnEsc}(${keyTd} a, ${keyTd} b) { return ${eqParts.length ? eqParts.join(' && ') : 'true'}; }`);
    lines.push(`static ${entryTd} *eig_memo_cache_${fnEsc} = NULL;`);
    lines.push(`static size_t eig_memo_count_${fnEsc} = 0;`);
    lines.push(`static size_t eig_memo_cap_${fnEsc} = 0;`);
    lines.push(`static size_t eig_memo_hits_${fnEsc} = 0;`);
    lines.push(`static size_t eig_memo_misses_${fnEsc} = 0;`);
  }
  if (memoDecls.length > 0) {
    lines.push('static void eig_print_memo_stats(void) {');
    lines.push('    int eig_first = 1;');
    lines.push('    fputs("{\\"memo\\":{", stdout);');
    for (const tr of [...memoDecls].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const fnEsc = escIdent(tr.name);
      lines.push(`    if (eig_memo_hits_${fnEsc} + eig_memo_misses_${fnEsc} > 0) {`);
      lines.push('        if (!eig_first) fputc(\',\', stdout);');
      lines.push('        eig_first = 0;');
      lines.push(`        printf("\\"${cString(tr.name)}\\":{\\"hits\\":%zu,\\"misses\\":%zu}", eig_memo_hits_${fnEsc}, eig_memo_misses_${fnEsc});`);
      lines.push('    }');
    }
    lines.push('    fputs("}}\\n", stdout);');
    lines.push('}');
    lines.push('');
  }
  for (const tr of fnDecls) {
    const { retC, params } = fnSignature(tr);
    // `contract C for f` (I1) wraps the function that does the work, exactly as
    // the Rust backend does: every call — including a body's own recursive
    // calls — is checked, and no call site has to know a contract exists. The
    // wrapper sits outermost, over the memo wrapper when there is one, so a
    // cached value still passed its clauses on the call that computed it.
    lines.push(`static ${retC} eig_fn_${escIdent(tr.name)}(${params});`);
    if (tr.contract) lines.push(`static ${retC} eig_fn_${escIdent(tr.name)}__es_inner(${params});`);
    if (tr.memoized) lines.push(`static ${retC} eig_fn_${escIdent(tr.name)}__es_body(${params});`);
  }
  // Service methods are functions too (docs/ESIR-v0.2.md §1.39): prototypes
  // first, because two methods of one service may call each other and C wants a
  // declaration before a use.
  const serviceMethods = [];
  for (const svc of m.services || []) {
    for (const method of svc.methods || []) {
      serviceMethods.push({ svc, method, name: serviceFnName(svc.name, method.name) });
    }
  }
  for (const { method, name } of serviceMethods) {
    const { retC, params } = fnSignature({ name, parameters: method.parameters, returns: method.returns });
    lines.push(`static ${retC} ${name}(${params});`);
  }
  if (fnDecls.length > 0 || serviceMethods.length > 0) lines.push('');
  for (const tr of fnDecls) {
    const { retC, params } = fnSignature(tr);
    const contract = tr.contract || null;
    const bodyCName = tr.memoized
      ? `eig_fn_${escIdent(tr.name)}__es_body`
      : contract
        ? `eig_fn_${escIdent(tr.name)}__es_inner`
        : `eig_fn_${escIdent(tr.name)}`;
    lines.push(`static ${retC} ${bodyCName}(${params}) {`);
    const ctx = {
      decl: null,
      locals: new Map((tr.parameters || []).map((pp) => [pp.name, { t: pp.type, cname: escIdent(pp.name) }])),
      counters: new Map(),
    };
    emitBlock(tr.body, ctx, 1, lines);
    if (retC !== 'void' && tr.body?.[tr.body.length - 1]?.k !== 'return') {
      lines.push(`    exit(2); /* fallthrough in '${tr.name}' */`);
    }
    lines.push('}');
    lines.push('');
    if (tr.memoized) {
      const fnEsc = escIdent(tr.name);
      const keyInit = (tr.parameters || []).length === 0
        ? '._empty = 0'
        : (tr.parameters || []).map((pp, i) => `.a${i} = ${escIdent(pp.name)}`).join(', ');
      const argList = (tr.parameters || []).map((pp) => escIdent(pp.name)).join(', ');
      lines.push(`static ${retC} ${contract ? `eig_fn_${fnEsc}__es_inner` : `eig_fn_${fnEsc}`}(${params}) {`);
      lines.push(`    EigMemoKey_${fnEsc} __es_key = { ${keyInit} };`);
      lines.push(`    for (size_t __es_i = 0; __es_i < eig_memo_count_${fnEsc}; __es_i++) {`);
      lines.push(`        if (eig_memo_eq_${fnEsc}(eig_memo_cache_${fnEsc}[__es_i].key, __es_key)) {`);
      lines.push(`            eig_memo_hits_${fnEsc}++;`);
      lines.push(retC === 'void' ? '            return;' : `            return eig_memo_cache_${fnEsc}[__es_i].val;`);
      lines.push('        }');
      lines.push('    }');
      lines.push(`    eig_memo_misses_${fnEsc}++;`);
      lines.push(retC === 'void'
        ? `    eig_fn_${fnEsc}__es_body(${argList});`
        : `    ${retC} __es_result = eig_fn_${fnEsc}__es_body(${argList});`);
      lines.push(`    if (eig_memo_count_${fnEsc} == eig_memo_cap_${fnEsc}) {`);
      lines.push(`        size_t __es_cap = eig_memo_cap_${fnEsc} ? eig_memo_cap_${fnEsc} * 2 : 16;`);
      lines.push(`        EigMemoEntry_${fnEsc} *__es_new = realloc(eig_memo_cache_${fnEsc}, __es_cap * sizeof(EigMemoEntry_${fnEsc}));`);
      lines.push('        if (!__es_new) exit(2);');
      lines.push(`        eig_memo_cache_${fnEsc} = __es_new;`);
      lines.push(`        eig_memo_cap_${fnEsc} = __es_cap;`);
      lines.push('    }');
      lines.push(`    eig_memo_cache_${fnEsc}[eig_memo_count_${fnEsc}].key = __es_key;`);
      if (retC !== 'void') lines.push(`    eig_memo_cache_${fnEsc}[eig_memo_count_${fnEsc}].val = __es_result;`);
      lines.push(`    eig_memo_count_${fnEsc}++;`);
      if (retC !== 'void') lines.push('    return __es_result;');
      lines.push('}');
      lines.push('');
    }
    if (contract) {
      const fnEsc = escIdent(tr.name);
      const callee = `eig_fn_${fnEsc}__es_inner`;
      const argList = (tr.parameters || []).map((pp) => escIdent(pp.name)).join(', ');
      const clauseCtx = (extra = []) => ({
        decl: null,
        locals: new Map([...(tr.parameters || []).map((pp) => [pp.name, { t: pp.type, cname: escIdent(pp.name) }]), ...extra]),
        counters: new Map(),
      });
      lines.push(`static ${retC} eig_fn_${fnEsc}(${params}) {`);
      if (contract.requires) {
        const msg = contractMessage('requires', contract.name, tr.name, contract.requiresText);
        lines.push(`    if (!(${emitExpr(contract.requires, clauseCtx())})) {`);
        lines.push(`        fprintf(stderr, "%s\\n", "${cString(msg)}");`);
        lines.push('        exit(1);');
        lines.push('    }');
      }
      if (retC !== 'void') {
        lines.push(`    ${retC} __es_result = ${callee}(${argList});`);
        if (contract.ensures) {
          const msg = contractMessage('ensures', contract.name, tr.name, contract.ensuresText);
          // The clause names the returned value `result`, as the checker typed
          // it; binding it here is what makes the same expression mean the same
          // thing in every engine.
          lines.push(`    if (!(${emitExpr(contract.ensures, clauseCtx([['result', { t: tr.returns, cname: '__es_result' }]]))})) {`);
          lines.push(`        fprintf(stderr, "%s\\n", "${cString(msg)}");`);
          lines.push('        exit(1);');
          lines.push('    }');
        }
        lines.push('    return __es_result;');
      } else {
        lines.push(`    ${callee}(${argList});`);
      }
      lines.push('}');
      lines.push('');
    }
  }

  // ---- service methods (docs/ESIR-v0.2.md §1.39) ----
  //
  // Emitted as ordinary static functions under their mangled names; a
  // `svcmethod` expression is a call to one. The capability gate is the
  // checker's ES0502 at the call site, so there is nothing left for the emitted
  // program to enforce — the interpreter's registry answers the same question
  // before the body runs.
  for (const { svc, method, name } of serviceMethods) {
    const { retC, params } = fnSignature({ name, parameters: method.parameters, returns: method.returns });
    lines.push(`static ${retC} ${name}(${params}) {`);
    const ctx = {
      decl: null,
      locals: new Map((method.parameters || []).map((pp) => [pp.name, { t: pp.type, cname: escIdent(pp.name) }])),
      counters: new Map(),
    };
    emitBlock(method.body, ctx, 1, lines);
    if (retC !== 'void' && method.body?.[method.body.length - 1]?.k !== 'return') {
      lines.push(`    exit(2); /* fallthrough in '${svc.name}.${method.name}' */`);
    }
    lines.push('}');
    lines.push('');
  }

  // ---- scopes ----
  // A scope body runs before the user's `main`, in source order, with the grant
  // the checker already used to check it (docs/ESIR-v0.2.md §1.40). One
  // `static` function per scope: a body's `let`s must not reach `main`, which is
  // what the interpreter's copied environment gives it, and what a bare block in
  // `main` would not.
  for (const scope of m.scopes || []) {
    const scopeCtx = { decl: null, locals: new Map(), counters: new Map() };
    lines.push(`static void eig_scope_${escIdent(scope.name)}(void) {`);
    emitBlock(scope.body || [], scopeCtx, 1, lines);
    lines.push('}');
    lines.push('');
  }

  // ---- spaces and their sample lists ----
  const dimLists = new Map(); // space -> [{name, values, type}]
  for (const space of spaces.values()) {
    const sname = escIdent(space.name);
    const tname = `EigSpace_${sname}`;
    lines.push(`typedef struct { ${space.dimensions.map((d) => `${cTypeOf(d.type, `dimension '${d.name}'`)} ${escIdent(d.name)};`).join(' ')} } ${tname};`);
    const dims = [];
    for (const dim of space.dimensions) {
      const samples = dimSamples(dim, resolution);
      const ctype = cTypeOf(dim.type, `dimension '${dim.name}'`);
      const arr = `eig_dim_${sname}_${escIdent(dim.name)}`;
      const lit = samples.values.map((v) => {
        if (samples.kind === 'enum') return `"${cString(v)}"`;
        if (samples.kind === 'bool') return v ? 'true' : 'false';
        if (samples.kind === 'int') return `${v}LL`;
        return cDouble(v);
      }).join(', ');
      lines.push(`static const ${ctype} ${arr}[${Math.max(1, samples.values.length)}] = { ${lit} };`);
      lines.push(`static const size_t ${arr}_len = ${samples.values.length};`);
      dims.push({
        name: dim.name,
        ident: escIdent(dim.name),
        arr,
        len: samples.values.length,
        type: dim.type,
        layout: Boolean(dim.type && dim.type.layout),
      });
    }
    dimLists.set(space.name, dims);

    // ---- the AoS/SoA grid (docs/ESIR-v0.2.md §1.41) ----
    //
    // A `layout: layout { aos, soa }` dimension is a storage choice, so a
    // backend that lowered it as a plain enum would change nothing but the
    // record. This backend builds both representations from the same sample
    // lists over *independent* decoders: `eig_grid_soa_*` walks the position
    // from the last dimension backwards (the enumeration order), and
    // `eig_grid_aos_*` walks it forwards from compile-time strides. The
    // evaluated configuration is decoded through the branch the search selected,
    // and `eig_layout_witness_*` compares the two decoders on every position the
    // strategy actually evaluates — a mismatch is fatal, not a successful
    // representation change. The Rust backend's §1.33 predicate is the same one,
    // so a disagreement here is a bug in this emitter, not a program's answer.
    const layoutDim = dims.find((d) => d.layout);
    if (layoutDim) {
      const lit = (name) => `\"${cString(name)}\"`;
      const cmp = (dim, a, b) => {
        const base = dim.type.base;
        if (base === 'real') return `memcmp(&${a}.${dim.ident}, &${b}.${dim.ident}, sizeof(double)) != 0`;
        if (base === 'enum') return `strcmp(${a}.${dim.ident}, ${b}.${dim.ident}) != 0`;
        return `${a}.${dim.ident} != ${b}.${dim.ident}`;
      };
      // Forward decode: dimension k's position is (i / stride_k) % len_k, with
      // the strides known when this backend runs, so the AoS row does not share
      // a single division or remainder with the SoA path.
      const strides = dims.map((_, k) => dims.slice(k + 1).reduce((acc, o) => acc * o.len, 1));
      lines.push(`static ${tname} eig_grid_aos_${sname}(size_t i) {`);
      lines.push(`    ${tname} out;`);
      dims.forEach((dim, k) => {
        const stride = strides[k];
        const index = stride === 1 ? `i % ${dim.len}` : `(i / ${stride}) % ${dim.len}`;
        lines.push(`    out.${dim.ident} = ${dim.arr}[${index}];`);
      });
      lines.push('    return out;');
      lines.push('}');
      // Backward decode: the last dimension varies fastest, so it is read first
      // and divided out. This is the order the interpreter and the Rust grid
      // enumerate in; the two decoders are written separately on purpose.
      lines.push(`static ${tname} eig_grid_soa_${sname}(size_t i) {`);
      lines.push(`    ${tname} out;`);
      for (let k = dims.length - 1; k >= 0; k--) {
        const dim = dims[k];
        lines.push(`    out.${dim.ident} = ${dim.arr}[i % ${dim.arr}_len];`);
        if (k > 0) lines.push(`    i /= ${dim.arr}_len;`);
      }
      lines.push('    return out;');
      lines.push('}');
      // The configuration the search evaluates: decoded SoA, then replaced by
      // the AoS row when the selected configuration asked for AoS storage.
      lines.push(`static ${tname} eig_grid_at_${sname}(size_t i) {`);
      lines.push(`    ${tname} soa = eig_grid_soa_${sname}(i);`);
      lines.push(`    if (strcmp(soa.${layoutDim.ident}, ${lit('aos')}) == 0) { return eig_grid_aos_${sname}(i); }`);
      lines.push('    return soa;');
      lines.push('}');
      // The witness: both decoders, every evaluated position. `draw` is the
      // strategy's position list for a subsample and NULL for a grid, whose
      // positions are 0..considered-1 by construction.
      lines.push(`static void eig_layout_witness_${sname}(size_t considered, const size_t *draw) {`);
      lines.push('    for (size_t p = 0; p < considered; p++) {');
      lines.push('        size_t i = draw ? draw[p] : p;');
      lines.push(`        ${tname} a = eig_grid_soa_${sname}(i);`);
      lines.push(`        ${tname} b = eig_grid_aos_${sname}(i);`);
      const mismatches = dims.map((dim) => cmp(dim, 'a', 'b'));
      lines.push(`        if (${mismatches.join(' || ')}) {`);
      lines.push(`            fprintf(stderr, \"layout witness mismatch at configuration %zu\\n\", i);`);
      lines.push('            exit(1);');
      lines.push('        }');
      lines.push('    }');
      lines.push('}');
      lines.push('');
    }
    lines.push('');
  }

  // ---- constraint predicates, per search (they take the profile) ----
  const constraintFn = (idx, cname, ci, k) => `eig_check_${idx}_${ci}_${k}`;
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    if (!space) throw new Error(`codegen: unknown space '${decl.space}'`);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const profArg = decl.profile ? `, EigProfile_${escIdent(decl.profile)} profile` : '';
    decl.constraints.forEach((cname, ci) => {
      // Keep the first occurrence's function names stable, but emit only one
      // definition when a search repeats a constraint declaration.
      if (ci !== decl.constraints.indexOf(cname)) return;
      const c = constraints.get(cname);
      if (!c) throw new Error(`codegen: unknown constraint '${cname}'`);
      c.predicates.forEach((pred, k) => {
        lines.push(`static bool ${constraintFn(idx, cname, ci, k)}(const ${structName} *cfg${profArg}) { return ${emitExpr(pred, { decl, locals: new Map(), counters: new Map() })}; }`);
      });
      lines.push(`static bool eig_constraint_${idx}_${ci}(const ${structName} *cfg${profArg}) { return ${c.predicates.map((_, k) => `${constraintFn(idx, cname, ci, k)}(cfg${decl.profile ? ', profile' : ''})`).join(' && ') || 'true'}; }`);
    });
    decl.objectives.forEach((o, j) => {
      lines.push(`static double eig_objective_${idx}_${j}(const ${structName} *cfg${profArg}) { return ${emitExpr(o.expr, { decl, locals: new Map(), counters: new Map() })}; }`);
    });
    lines.push('');
  });

  // ---- searches ----
  const jsonHead = (decl, idx) => {
    const irSearch = m.searches[idx];
    const meta = {
      strategy: irSearch.strategy,
      guarantee: irSearch.guarantee,
      // `subsample k` reports the draw size, as the Rust backend and the
      // interpreter do (`{"k":n}`); a grid search reports null.
      sample: irSearch.strategy === 'subsample' ? { k: irSearch.sampleBudget } : null,
      cost_model: irSearch.objectives.length > 0 && irSearch.objectives[0].costModel
        ? {
          name: irSearch.objectives[0].costModel,
          unit: irSearch.objectives[0].unit,
          calibration: irSearch.objectives[0].calibration,
          ...(irSearch.objectives[0].calibration !== 'none' ? {
            measuredOn: irSearch.objectives[0].measuredOn,
            method: irSearch.objectives[0].method,
            samples: irSearch.objectives[0].samples,
            uncertainty: irSearch.objectives[0].uncertainty,
          } : {}),
        }
        : null,
      provenance: {
        backend: 'c',
        esir: ESIR_VERSION,
        resolution,
        profile: decl.profile || null,
        source: options.source || null,
      },
      lineage: evidenceLineage(decl.lineage, { resolution }),
    };
    return JSON.stringify(meta).slice(1, -1);
  };

  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    const sname = escIdent(space.name);
    const structName = `EigSpace_${sname}`;
    const dims = dimLists.get(decl.space);
    // A space with a `layout` dimension is decoded through the AoS/SoA branch
    // the configuration selected, and its two decoders are compared before any
    // configuration is evaluated (docs/ESIR-v0.2.md §1.41).
    const hasLayout = dims.some((d) => d.layout);
    const objectives = decl.objectives;
    const N = objectives.length;
    const profArg = decl.profile ? `, EigProfile_${escIdent(decl.profile)} profile` : '';
    const profCall = decl.profile ? ', profile' : '';
    const meta = jsonHead(decl, idx);
    const cachePlan = activeCReusePlan(decl, space);

    // ---- `certify`: branch and bound over interval enclosures ----
    // The only strategy whose record is not a selection over evaluated points,
    // so it does not share the enumeration below: the source of truth is
    // `src/certify.mjs`, and `src/codegen/c_certify.mjs` is this backend's
    // spelling of it. The fragment includes `subject to` narrowing (§1.43): the
    // HC4 pass and the bisection are emitted below, in the reference's order, so
    // a constrained search splits, samples and counts the same boxes. What is
    // left is refused by name in `src/esir.mjs` before codegen runs.
    if (decl.strategy === 'certify') {
      const irSearch = m.searches[idx];
      const certifyDims = space.dimensions.map((d, i) => ({
        name: d.name,
        ident: escIdent(d.name),
        kind: d.kind,
        bounds: d.bounds,
        index: i,
      }));
      const dimIndex = new Map(certifyDims.map((d) => [d.name, d.index]));
      const costModel = irSearch.objectives.length > 0 && irSearch.objectives[0].costModel
        ? {
          name: irSearch.objectives[0].costModel,
          unit: irSearch.objectives[0].unit,
          calibration: irSearch.objectives[0].calibration,
          ...(irSearch.objectives[0].calibration !== 'none' ? {
            measuredOn: irSearch.objectives[0].measuredOn,
            method: irSearch.objectives[0].method,
            samples: irSearch.objectives[0].samples,
            uncertainty: irSearch.objectives[0].uncertainty,
          } : {}),
        }
        : null;
      // Everything in the record that does not depend on the run; the strategy,
      // guarantee and sample block is assembled from the certificate, because a
      // budget-limited run proves a gap rather than optimality.
      const metaTail = JSON.stringify({
        cost_model: costModel,
        provenance: {
          backend: 'c',
          esir: ESIR_VERSION,
          resolution,
          profile: decl.profile || null,
          source: options.source || null,
        },
        lineage: evidenceLineage(decl.lineage, { resolution }),
      }).slice(1, -1);
      const objectiveExpr = irSearch.objectives[0].expr;
      lines.push(...emitCertifySearch({
        idx,
        decl,
        structName,
        dims: certifyDims,
        objectiveName: objectives[0].name,
        direction: irSearch.objectives[0].direction,
        tolerance: irSearch.tolerance,
        budget: irSearch.boxBudget ?? 20000,
        limit: decl.limit ?? null,
        resolution,
        mode: decl.mode,
        spaceName: decl.space,
        profile: decl.profile || null,
        metaTail,
        cString,
        escIdent,
        cDouble,
        ivOf: (node) => ivExpr(node, {
          dimIndex,
          dims: certifyDims,
          cDouble,
          where: `space '${decl.space}'`,
          profile: Boolean(decl.profile),
          escIdent,
        }),
        // The constraint pass (docs/ESIR-v0.2.md §1.43) needs the same predicate
        // IR the grid path uses, plus the dimension index the enclosure maps
        // `cfg.<dim>` through.
        constraints,
        // A profile field is a compile-time constant, so the inverse-rule encoder
        // sees its value rather than a field read (docs/ESIR-v0.2.md §1.50).
        profileValues: decl.profile
          ? new Map((m.profiles.find((p) => p.name === decl.profile)?.fields ?? []).map((f) => [f.name, f.value]))
          : null,
        dimIndex,
        objectiveExpr,
      }));
      return;
    }

    if (cachePlan) {
      for (let ci = 0; ci < cachePlan.length; ci++) {
        const plan = cachePlan[ci];
        if (!plan.cacheable) continue;
        lines.push(`static size_t eig_project_${idx}_${ci}(size_t cfgi) {`);
        if (plan.readDims.length === 0) {
          lines.push('    return 0;');
        } else {
          lines.push('    size_t key = 0;');
          lines.push('    size_t projected_stride = 1;');
          for (const d of [...plan.readDims].reverse()) {
            const dim = dims[d];
            const following = dims.slice(d + 1).map((other) => `${other.arr}_len`).join(' * ') || '1';
            lines.push(`    size_t picked_${d} = (cfgi / (${following})) % ${dim.arr}_len;`);
            lines.push(`    key += picked_${d} * projected_stride;`);
            lines.push(`    projected_stride *= ${dim.arr}_len;`);
          }
          lines.push('    return key;');
        }
        lines.push('}');
      }
    }

    // A crossed budget stops the run, so the record for this search is the
    // error record and nothing else — the same shape the Rust backend prints,
    // and the same `EIGENSTATE_EVIDENCE` treatment of it (a mode that compiles
    // evidence out still stops, it just says nothing).
    if (budget) {
      // The sentence comes from src/budget.mjs, with `%llu` standing in for
      // the configuration number so the count is formatted by printf. Any other
      // `%` is escaped: a budget name is an identifier, but the format string is
      // not the place to rely on that.
      const message = budgetMessage(budget.name, budget.limit, '%llu').replace(/%(?!llu)/g, '%%');
      const record = `printf("{\\"space\\":\\"${cString(decl.space)}\\",\\"profile\\":`
        + `${decl.profile ? `\\"${cString(decl.profile)}\\"` : 'null'},\\"mode\\":`
        + `\\"${cString(decl.mode)}\\",\\"resolution\\":${resolution},`
        + `\\"error\\":\\"${message}\\"}\\n", used);`;
      lines.push(`static void eig_budget_error_${idx}(unsigned long long used) {`);
      if (evidenceMode === 'full') {
        lines.push(`    ${record}`);
      } else if (evidenceMode === 'on-request') {
        lines.push('    if (getenv("EIGENSTATE_EVIDENCE") != NULL) {');
        lines.push(`        ${record}`);
        lines.push('    } else { (void)used; }');
      } else {
        lines.push('    (void)used;');
      }
      lines.push('    exit(1);');
      lines.push('}');
      lines.push('');
    }
    lines.push(`static void eig_search_${idx}(void) {`);
    if (decl.profile) lines.push(`    EigProfile_${escIdent(decl.profile)} profile = eig_profile_${escIdent(decl.profile)}();`);
    // total: product of the sample lists, refused rather than wrapped on
    // overflow (the interpreter refuses a space that large; a release build
    // that wrapped would enumerate a different space).
    lines.push('    size_t total = 1;');
    dims.forEach((d) => {
      lines.push(`    if (${d.arr}_len != 0 && total > SIZE_MAX / ${d.arr}_len) { fprintf(stderr, "eigenstate: enumerated space exceeds usize\\n"); exit(2); }`);
      lines.push(`    total *= ${d.arr}_len;`);
    });
    const sub = decl.strategy === 'subsample' ? decl.sampleBudget : null;
    if (sub !== null) {
      // The draw, not the space: `cap` is min(k, total) because a draw larger
      // than the space means every position (sampling.mjs's rule), and the
      // decoder below reads the positions it drew.
      lines.push(`    size_t cap = (size_t)${sub} < total ? (size_t)${sub} : total;`);
      lines.push('    size_t *draw = malloc(sizeof(size_t) * (cap ? cap : 1));');
      lines.push('    if (!draw) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
      lines.push(`    size_t considered = eig_subsample_indices(total, (size_t)${sub}, draw);`);
    } else {
      lines.push('    size_t considered = total;');
    }
    if (hasLayout) {
      // Before evaluation, over exactly the positions this strategy evaluates:
      // the proof obligation of a representation change, discharged rather than
      // asserted. For a grid those positions are 0..considered-1; a subsample
      // passes the draw it made.
      lines.push(`    eig_layout_witness_${sname}(considered, ${sub !== null ? 'draw' : 'NULL'});`);
    }
    // Rows and evidence are per *evaluated* configuration, not per space
    // position: a subsample of k points allocates k, which is what makes the
    // strategy O(k) rather than O(total).
    lines.push(`    ${structName} *rows = malloc(sizeof(${structName}) * (considered ? considered : 1));`);
    lines.push(`    double *vals = malloc(sizeof(double) * ${Math.max(1, N)} * (considered ? considered : 1));`);
    lines.push('    if (!rows || !vals) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
    // Evidence belongs to each subjectTo occurrence, including repeated
    // declarations; cache storage below belongs to unique declarations.
    const checkCount = cachePlan
      ? decl.constraints.reduce((sum, name) => sum + constraints.get(name).predicates.length, 0)
      : 0;
    const constraintCount = cachePlan ? decl.constraints.length : 0;
    if (cachePlan) {
      for (let ci = 0; ci < cachePlan.length; ci++) {
        if (!cachePlan[ci].cacheable) continue;
        const stride = Math.max(1, cachePlan[ci].constraint.predicates.length);
        // The projection's key space, exactly: a key is below the product of
        // the read dimensions' sample counts, so sizing by the space (or by
        // the draw) would be either wasteful or wrong.
        const keySpace = cachePlan[ci].readDims.length === 0
          ? 1
          : cachePlan[ci].readDims.reduce((acc, d) => acc * dims[d].len, 1);
        lines.push(`    unsigned char *eig_cache_valid_${idx}_${ci} = calloc(${keySpace}, 1);`);
        lines.push(`    unsigned char *eig_cache_all_${idx}_${ci} = calloc(${keySpace}, 1);`);
        lines.push(`    unsigned char *eig_cache_checks_${idx}_${ci} = calloc(${keySpace}, ${stride});`);
        lines.push(`    size_t eig_reuse_hits_${idx}_${ci} = 0;`);
        lines.push(`    size_t eig_reuse_misses_${idx}_${ci} = 0;`);
        lines.push(`    if (!eig_cache_valid_${idx}_${ci} || !eig_cache_all_${idx}_${ci} || !eig_cache_checks_${idx}_${ci}) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }`);
      }
      lines.push(`    unsigned char *eig_evidence_checks_${idx} = calloc(considered ? considered : 1, ${Math.max(1, checkCount)});`);
      lines.push(`    unsigned char *eig_evidence_reused_${idx} = calloc(considered ? considered : 1, ${Math.max(1, constraintCount)});`);
      lines.push(`    unsigned char *eig_evidence_all_${idx} = calloc(considered ? considered : 1, ${Math.max(1, constraintCount)});`);
      lines.push(`    if (!eig_evidence_checks_${idx} || !eig_evidence_reused_${idx} || !eig_evidence_all_${idx}) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }`);
    }
    lines.push('    size_t admissible = 0;');
    // One configuration, evaluated. The caller supplies the `cfgi`/`cfg`
    // bindings and the block's indentation: a grid search reaches this from
    // nested loops, a subsample from the positions it drew, and the *body* —
    // constraints, evidence, objectives, the budget charge — must be the same
    // code in both, or the two strategies would diverge in everything but the
    // sample set.
    const configBlock = (indent, emitBindings) => {
      {
        lines.push(`${indent}{`);
        if (budget) {
          // Before the configuration is read, exactly where the interpreter
          // counts: a limit of N evaluates N and names the (N+1)-th.
          lines.push(`${indent}    unsigned long long __es_used = ++eig_budget_used;`);
          lines.push(`${indent}    if (__es_used > ${budget.limit}ull) eig_budget_error_${idx}(__es_used);`);
        }
        // `cfgi` (the position in the enumerated space) and `cfg` (the
        // configuration) are the caller's: nested loops know them from their
        // counters, a subsample from the decoded position.
        emitBindings(`${indent}    `);
        if (cachePlan) {
          let checkOffset = 0;
          decl.constraints.forEach((cname, occurrence) => {
            const ci = cachePlan.findIndex((plan) => plan.name === cname);
            const plan = cachePlan[ci];
            const functionCi = decl.constraints.indexOf(cname);
            const predicates = plan.constraint.predicates;
            const stride = Math.max(1, predicates.length);
            const key = `__es_key_${idx}_${occurrence}`;
            const evidenceConstraint = `admissible * ${Math.max(1, constraintCount)} + ${occurrence}`;
            const evidenceCheck = `admissible * ${Math.max(1, checkCount)} + ${checkOffset}`;
            if (!plan.cacheable) {
              lines.push(`${indent}    if (!eig_constraint_${idx}_${functionCi}(&cfg${profCall})) goto eig_next_${idx};`);
              lines.push(`${indent}    eig_evidence_reused_${idx}[${evidenceConstraint}] = 0;`);
              lines.push(`${indent}    eig_evidence_all_${idx}[${evidenceConstraint}] = 1;`);
              checkOffset += predicates.length;
              return;
            }
            lines.push(`${indent}    size_t ${key} = eig_project_${idx}_${ci}(cfgi);`);
            lines.push(`${indent}    if (eig_cache_valid_${idx}_${ci}[${key}]) {`);
            lines.push(`${indent}        eig_reuse_hits_${idx}_${ci}++;`);
            lines.push(`${indent}        eig_evidence_reused_${idx}[${evidenceConstraint}] = 1;`);
            lines.push(`${indent}        eig_evidence_all_${idx}[${evidenceConstraint}] = eig_cache_all_${idx}_${ci}[${key}];`);
            lines.push(`${indent}        if (!eig_cache_all_${idx}_${ci}[${key}]) goto eig_next_${idx};`);
            predicates.forEach((_, k) => {
              lines.push(`${indent}        eig_evidence_checks_${idx}[${evidenceCheck} + ${k}] = eig_cache_checks_${idx}_${ci}[${key} * ${stride} + ${k}];`);
            });
            lines.push(`${indent}    } else {`);
            lines.push(`${indent}        eig_reuse_misses_${idx}_${ci}++;`);
            lines.push(`${indent}        int __es_all_${idx}_${occurrence} = 1;`);
            predicates.forEach((_, k) => {
              lines.push(`${indent}        if (__es_all_${idx}_${occurrence}) {`);
              lines.push(`${indent}          bool sat = ${constraintFn(idx, plan.name, functionCi, k)}(&cfg${profCall});`);
              lines.push(`${indent}          eig_cache_checks_${idx}_${ci}[${key} * ${stride} + ${k}] = sat;`);
              lines.push(`${indent}          eig_evidence_checks_${idx}[${evidenceCheck} + ${k}] = sat;`);
              lines.push(`${indent}          if (!sat) __es_all_${idx}_${occurrence} = 0;`);
              lines.push(`${indent}        }`);
            });
            lines.push(`${indent}        eig_cache_all_${idx}_${ci}[${key}] = __es_all_${idx}_${occurrence};`);
            lines.push(`${indent}        eig_cache_valid_${idx}_${ci}[${key}] = 1;`);
            lines.push(`${indent}        eig_evidence_reused_${idx}[${evidenceConstraint}] = 0;`);
            lines.push(`${indent}        eig_evidence_all_${idx}[${evidenceConstraint}] = __es_all_${idx}_${occurrence};`);
            lines.push(`${indent}        if (!__es_all_${idx}_${occurrence}) goto eig_next_${idx};`);
            lines.push(`${indent}    }`);
            checkOffset += predicates.length;
          });
        } else {
          decl.constraints.forEach((cname) => {
            const functionCi = decl.constraints.indexOf(cname);
            lines.push(`${indent}    if (!eig_constraint_${idx}_${functionCi}(&cfg${profCall})) goto eig_next_${idx};`);
          });
        }
        if (N > 0) {
          lines.push(`${indent}    double v[${N}] = { ${objectives.map((o, j) => `eig_objective_${idx}_${j}(&cfg${profCall})`).join(', ')} };`);
          const objNames = objectives.map((o, j) => o.name);
          lines.push(`${indent}    for (int j = 0; j < ${N}; j++) {`);
          lines.push(`${indent}        if (!isfinite(v[j])) {`);
          lines.push(`${indent}            static const char *names[${N}] = { ${objNames.map((n) => `"${cString(n)}"`).join(', ')} };`);
          lines.push(`${indent}            printf("{\\"space\\":\\"${cString(decl.space)}\\",\\"profile\\":${decl.profile ? `\\"${cString(decl.profile)}\\"` : 'null'},\\"mode\\":\\"${cString(decl.mode)}\\",\\"resolution\\":${resolution},\\"error\\":\\"non-finite objective value for objective '%s' at configuration index %zu; search refused\\"}\\n", names[j], cfgi);`);
          lines.push(`${indent}            exit(1);`);
          lines.push(`${indent}        }`);
          lines.push(`${indent}    }`);
        }
        lines.push(`${indent}    rows[admissible] = cfg;`);
        if (N > 0) lines.push(`${indent}    memcpy(&vals[admissible * ${N}], v, sizeof(double) * ${N});`);
        lines.push(`${indent}    admissible++;`);
        lines.push(`${indent}    eig_next_${idx}:;`);
        lines.push(`${indent}}`);
      }
    };

    if (dims.length === 0) throw new Error(`codegen: the C backend needs a space with at least one dimension`);
    if (sub !== null) {
      // Decode a drawn position back into a configuration, last dimension
      // varying fastest, exactly as the grid's nested loops enumerate and as
      // the Rust backend decodes. No array of the space is built.
      lines.push('    for (size_t __es_p = 0; __es_p < considered; __es_p++) {');
      configBlock('        ', (pad) => {
        lines.push(`${pad}size_t cfgi = draw[__es_p];`);
        if (hasLayout) {
          lines.push(`${pad}${structName} cfg = eig_grid_at_${sname}(cfgi);`);
        } else {
          const fields = dims.map((dim, k) => {
            const following = dims.slice(k + 1).map((o) => `${o.arr}_len`).join(' * ') || '1';
            return `.${dim.ident} = ${dim.arr}[(cfgi / (${following})) % ${dim.arr}_len]`;
          });
          lines.push(`${pad}${structName} cfg = { ${fields.join(', ')} };`);
        }
      });
      lines.push('    }');
      lines.push('    free(draw);');
    } else {
      // Nested enumeration, first dimension outermost, last innermost: the last
      // dimension varies fastest, exactly the order the Rust grid decodes.
      const loop = (d) => {
        const indent = '    ' + '    '.repeat(d);
        if (d === dims.length) {
          configBlock(indent, (pad) => {
            const idxExpr = dims.map((dim, k) => `i_${dim.ident} * ${dims.slice(k + 1).map((o) => `${o.arr}_len`).join(' * ') || '1'}`).join(' + ');
            lines.push(`${pad}size_t cfgi = ${idxExpr};`);
            if (hasLayout) {
              lines.push(`${pad}${structName} cfg = eig_grid_at_${sname}(cfgi);`);
            } else {
              lines.push(`${pad}${structName} cfg = { ${dims.map((dim) => `.${dim.ident} = ${dim.arr}[i_${dim.ident}]`).join(', ')} };`);
            }
          });
          return;
        }
        const dim = dims[d];
        lines.push(`${indent}for (size_t i_${dim.ident} = 0; i_${dim.ident} < ${dim.arr}_len; i_${dim.ident}++) {`);
        loop(d + 1);
        lines.push(`${indent}}`);
      };
      loop(0);
    }

    // Reduction. `one` picks the best under the same comparator chain the
    // interpreter sorts with (a stable sort's first element), `pareto` filters
    // dominated rows and sorts the front, `all` keeps enumeration order.
    if (decl.mode === 'one' && N > 0) {
      lines.push('    size_t keep = 0;');
      lines.push('    if (admissible > 0) {');
      lines.push('        for (size_t i = 1; i < admissible; i++) {');
      const chain = objectives.map((o, j) => `int c${j}_a = eig_cmp(vals[i * ${N} + ${j}], vals[keep * ${N} + ${j}], ${o.direction === 'maximize'});`).join(' ');
      lines.push(`            ${chain}`);
      const decide = objectives.map((o, j) => (j === 0 ? `c${j}_a` : `(c${j === 0 ? 0 : j}_a == 0 ? c${j}_a : 0)`)).join(' ');
      void decide;
      lines.push('            int cmp = 0;');
      objectives.forEach((o, j) => {
        lines.push(`            if (cmp == 0) cmp = c${j}_a;`);
      });
      lines.push('            if (cmp < 0) keep = i;');
      lines.push('        }');
      lines.push('    }');
      lines.push('    size_t returned = admissible > 0 ? 1 : 0;');
      lines.push('    size_t out_idx[1]; out_idx[0] = keep;');
    } else if (decl.mode === 'pareto' && N > 0) {
      lines.push('    size_t *front = malloc(sizeof(size_t) * (admissible ? admissible : 1));');
      lines.push('    size_t fn = 0;');
      lines.push('    for (size_t i = 0; i < admissible; i++) {');
      lines.push('        bool dominated = false;');
      lines.push('        for (size_t k = 0; k < admissible && !dominated; k++) {');
      lines.push('            if (k == i) continue;');
      const ve = objectives.map((o, j) => `eig_cmp(vals[k * ${N} + ${j}], vals[i * ${N} + ${j}], ${o.direction === 'maximize'}) <= 0`).join(' && ');
      const strict = objectives.map((o, j) => `eig_cmp(vals[k * ${N} + ${j}], vals[i * ${N} + ${j}], ${o.direction === 'maximize'}) < 0`).join(' || ');
      lines.push(`            if ((${ve}) && (${strict})) dominated = true;`);
      lines.push('        }');
      lines.push('        if (!dominated) front[fn++] = i;');
      lines.push('    }');
      // Stable insertion sort of the front indices under the comparator chain.
      lines.push('    for (size_t a = 1; a < fn; a++) {');
      lines.push('        size_t key = front[a];');
      lines.push('        size_t b = a;');
      lines.push('        while (b > 0) {');
      lines.push('            int cmp = 0;');
      objectives.forEach((o, j) => {
        lines.push(`            if (cmp == 0) cmp = eig_cmp(vals[front[b - 1] * ${N} + ${j}], vals[key * ${N} + ${j}], ${o.direction === 'maximize'});`);
      });
      lines.push('            if (cmp > 0) { front[b] = front[b - 1]; b--; } else break;');
      lines.push('        }');
      lines.push('        front[b] = key;');
      lines.push('    }');
      lines.push('    size_t returned = fn;');
      lines.push('    size_t *out_idx = front;');
    } else {
      lines.push('    size_t returned = admissible;');
      lines.push('    size_t *out_idx = malloc(sizeof(size_t) * (admissible ? admissible : 1));');
      lines.push('    for (size_t i = 0; i < admissible; i++) out_idx[i] = i;');
    }
    if (decl.limit !== null && decl.limit !== undefined) {
      lines.push(`    if (returned > ${decl.limit}) returned = ${decl.limit};`);
    }

    // The record, field for field what the Rust backend prints.
    const recStart = lines.length;
    lines.push(`    printf("{\\"space\\":\\"${cString(decl.space)}\\",\\"profile\\":${decl.profile ? `\\"${cString(decl.profile)}\\"` : 'null'},\\"mode\\":\\"${cString(decl.mode)}\\",\\"resolution\\":${resolution},\\"total\\":%zu,\\"considered\\":%zu,\\"admissible\\":%zu,\\"returned\\":%zu,", total, considered, admissible, returned);`);
    if (cachePlan) {
      const hits = cachePlan.filter((plan) => plan.cacheable).map((plan) => `eig_reuse_hits_${idx}_${cachePlan.indexOf(plan)}`).join(' + ') || '0';
      const misses = cachePlan.filter((plan) => plan.cacheable).map((plan) => `eig_reuse_misses_${idx}_${cachePlan.indexOf(plan)}`).join(' + ') || '0';
      lines.push(`    size_t eig_total_hits_${idx} = ${hits};`);
      lines.push(`    size_t eig_total_misses_${idx} = ${misses};`);
      lines.push('    fputs("\\"reuse\\":", stdout);');
      lines.push(`    printf("{\\"enabled\\":true,\\"hits\\":%zu,\\"misses\\":%zu,\\"evaluations\\":%zu,\\"constraints\\":{", eig_total_hits_${idx}, eig_total_misses_${idx}, eig_total_misses_${idx});`);
      cachePlan.forEach((plan, ci) => {
        if (ci > 0) lines.push('    fputc(\',\', stdout);');
        if (plan.cacheable) {
          lines.push(`    printf("\\"${cString(plan.name)}\\":{\\"hits\\":%zu,\\"misses\\":%zu,\\"evaluations\\":%zu}", eig_reuse_hits_${idx}_${ci}, eig_reuse_misses_${idx}_${ci}, eig_reuse_misses_${idx}_${ci});`);
        } else {
          lines.push(`    printf("\\"${cString(plan.name)}\\":{\\"hits\\":0,\\"misses\\":0,\\"evaluations\\":0}");`);
        }
      });
      lines.push('    fputs("}},", stdout);');
    } else {
      lines.push('    fputs("\\"reuse\\":{\\"enabled\\":false,\\"hits\\":0,\\"misses\\":0,\\"evaluations\\":0,\\"constraints\\":{}},", stdout);');
    }
    lines.push(`    fputs("${cString(meta)}", stdout);`);
    lines.push('    fputs(",\\"eigenstates\\":[", stdout);');
    lines.push('    for (size_t r = 0; r < returned; r++) {');
    lines.push('        size_t rowi = out_idx[r];');
    lines.push('        if (r > 0) fputc(\',\', stdout);');
    lines.push('        const char *cfgJson[1] = { 0 }; (void)cfgJson;');
    lines.push('        fputs("{\\"config\\":{", stdout);');
    dims.forEach((dim, di) => {
      const spaceDim = space.dimensions[di];
      const base = spaceDim.type.base;
      if (di > 0) lines.push('        fputc(\',\', stdout);');
      lines.push(`        fputs("\\"${cString(dim.name)}\\":", stdout);`);
      if (base === 'enum') lines.push(`        printf("\\"%s\\"", rows[rowi].${dim.ident});`);
      else if (base === 'int') lines.push(`        printf("%lld", (long long)rows[rowi].${dim.ident});`);
      else if (base === 'bool') lines.push(`        fputs(rows[rowi].${dim.ident} ? "true" : "false", stdout);`);
      else lines.push(`        eig_json_f64(rows[rowi].${dim.ident});`);
    });
    lines.push('        fputs("},\\"objective\\":", stdout);');
    lines.push(`        eig_json_f64(${N > 0 ? `vals[rowi * ${N}]` : '0.0'});`);
    lines.push('        fputs(",\\"objectives\\":{", stdout);');
    objectives.forEach((o, j) => {
      if (j > 0) lines.push('        fputc(\',\', stdout);');
      lines.push(`        fputs("\\"${cString(o.name)}\\":", stdout);`);
      lines.push(`        eig_json_f64(vals[rowi * ${N} + ${j}]);`);
    });
    lines.push('        fputs("},\\"constraint_results\\":[", stdout);');
    let evidenceOffset = 0;
    decl.constraints.forEach((cname, ci) => {
      const c = constraints.get(cname);
      const cachedPlan = cachePlan?.find((plan) => plan.name === cname);
      const cached = Boolean(cachedPlan?.cacheable);
      const functionCi = decl.constraints.indexOf(cname);
      const evidenceConstraint = `rowi * ${Math.max(1, constraintCount)} + ${ci}`;
      const evidenceCheck = `rowi * ${Math.max(1, checkCount)} + ${evidenceOffset}`;
      if (ci > 0) lines.push('        fputc(\',\', stdout);');
      lines.push(`        fputs("{\\"constraint\\":\\"${cString(cname)}\\",\\"origin\\":\\"${cString(c.origin || 'constraint')}\\",\\"checks\\":[", stdout);`);
      if (!cached) {
        lines.push(`        bool eig_evidence_values_${idx}_${ci}[${Math.max(1, c.predicates.length)}] = { true };`);
      }
      c.predicates.forEach((pred, k) => {
        if (k > 0) lines.push('        fputc(\',\', stdout);');
        if (cached) {
          lines.push(`        { bool sat = eig_evidence_checks_${idx}[${evidenceCheck} + ${k}];`);
        } else {
          lines.push(`        { bool sat = ${constraintFn(idx, cname, functionCi, k)}(&rows[rowi]${profCall});`);
          lines.push(`          eig_evidence_values_${idx}_${ci}[${k}] = sat;`);
        }
        lines.push(`          fputs("{\\"check\\":\\"${cString(pred.text)}\\",\\"satisfied\\":", stdout);`);
        lines.push('          fputs(sat ? "true" : "false", stdout);');
        lines.push('          fputc(\'}\', stdout); }');
      });
      const all = cached
        ? `eig_evidence_all_${idx}[${evidenceConstraint}]`
        : (c.predicates.map((_, k) => `eig_evidence_values_${idx}_${ci}[${k}]`).join(' && ') || 'true');
      lines.push(`        fputs("],\\"allSatisfied\\":", stdout);`);
      lines.push(`        fputs((${all}) ? "true" : "false", stdout);`);
      lines.push(`        fputs(",\\"reused\\":", stdout);`);
      lines.push(cached
        ? `        fputs(eig_evidence_reused_${idx}[${evidenceConstraint}] ? "true" : "false", stdout);`
        : '        fputs("false", stdout);');
      lines.push(`        fputs(",\\"evidenceKind\\":\\"runtime_check\\"}", stdout);`);
      evidenceOffset += c.predicates.length;
    });
    lines.push('        fputs("],\\"classification\\":{", stdout);');
    [...new Set(decl.constraints)].forEach((cname, ci) => {
      if (ci > 0) lines.push('        fputc(\',\', stdout);');
      lines.push(`        fputs("\\"${cString(cname)}\\":\\"runtime_check\\"", stdout);`);
    });
    lines.push('        fputs("}}", stdout);');
    lines.push('    }');
    lines.push('    fputs("]}\\n", stdout);');
    const recEnd = lines.length;
    if (evidenceMode === 'none') {
      lines.splice(recStart, recEnd - recStart, `    { volatile size_t eig_sink_${idx} = returned; (void)eig_sink_${idx}; }`);
    } else if (evidenceMode === 'on-request') {
      for (let k = recStart; k < recEnd; k++) {
        if (lines[k].trim().length > 0) lines[k] = '    ' + lines[k];
      }
      lines.splice(recEnd, 0, `    } else { volatile size_t eig_sink_${idx} = returned; (void)eig_sink_${idx}; }`);
      lines.splice(recStart, 0, '    if (getenv("EIGENSTATE_EVIDENCE") != NULL) {');
    }
    if (cachePlan) {
      cachePlan.forEach((plan, ci) => {
        if (!plan.cacheable) return;
        lines.push(`    free(eig_cache_valid_${idx}_${ci}); free(eig_cache_all_${idx}_${ci}); free(eig_cache_checks_${idx}_${ci});`);
      });
      lines.push(`    free(eig_evidence_checks_${idx}); free(eig_evidence_reused_${idx}); free(eig_evidence_all_${idx});`);
    }
    lines.push('    free(rows); free(vals);');
    lines.push('}');
    lines.push('');
  });

  if (storeLines) {
    lines.push(...storeLines.definitions);
  }

  // ---- main ----
  lines.push('int main(void) {');
  // A store is opened before the user's `main` body runs, in declaration order:
  // the interpreter binds stores before it runs anything, the emitted Rust
  // pre-initialises them at the top of `main`, and a log that does not verify
  // must stop the program before it has printed anything of its own.
  for (const st of m.stores || []) lines.push(`    EIG_STORE_${escIdent(st.name)}_init();`);
  // Then the top-level scope bodies, in source order, exactly as the
  // interpreter runs them (src/program.mjs): declarations bound, scopes, main.
  for (const scope of m.scopes || []) lines.push(`    eig_scope_${escIdent(scope.name)}();`);
  if (fnByName.has('main')) lines.push('    eig_fn_main();');
  searches.forEach((decl, idx) => {
    lines.push(`    eig_search_${idx}();`);
  });
  if (memoDecls.length > 0) lines.push('    eig_print_memo_stats();');
  if (charges > 0) {
    // On request only, like EIGENSTATE_EVIDENCE: the default binary output is
    // the program's own, unchanged by instrumentation.
    lines.push('    if (getenv("EIG_THERMO") != NULL) eig_print_thermo_stats();');
    lines.splice(thermoAnchor, 0, ...thermoHelpers);
  }
  lines.push('    return 0;');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}
