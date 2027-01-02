// Eigenstate — Rust code generator (native backend)
//
// Lowers a checked Eigenstate program (see src/check.mjs) to a standalone
// Rust source file. Design-space searches are lowered for real: each
// `space` becomes a struct plus a sampler that reproduces the interpreter's
// enumeration exactly (same order, same values, same resolution rule),
// each `constraint` becomes a predicate over a space value, each
// `eigenstate` directive becomes a search function that filters, scores,
// reduces by mode (all/one/pareto), applies the limit, and prints a JSON
// evidence record per search.
//
// Constructs with executable semantics that have no native lowering yet
// (admit/refuse/observe/fit/replay/provide, race/par, services, stores,
// indexing) are refused with an error naming the construct, instead of
// being silently dropped. Inert declarations (contract, capability, quantity)
// are accepted and ignored, matching their registration-only role in the
// interpreter's main path. `budget` and `law` are no longer among them: a
// budget lowers to a counter check, and a law lowers as a constraint of every
// search that names it (it appears in `module.constraints` with
// `origin: "law"`).

import { dimSamples } from './sampling.mjs';
import { ESIR_VERSION, buildEsir, assertCheckedAst, assertCheckedIr } from '../esir.mjs';
import { contractMessage } from '../contract.mjs';
import { intArithmeticMessage, intModuloMessage, intRangeMessage } from '../int-range.mjs';
import { indexBoundsMessage } from '../array-bounds.mjs';
import { bitsForType } from '../thermo.mjs';
import { effectiveBudget } from '../budget.mjs';
import { evidenceLineage } from '../lineage.mjs';
import { HC4_ROUNDS } from '../hc4.mjs';
import { FDLIBM_RUST } from './fdlibm.mjs';

const RUST_KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final',
  'macro', 'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try',
]);

function escIdent(name) {
  return RUST_KEYWORDS.has(name) ? `${name}_es` : name;
}

/**
 * The emitted name of a service method (`docs/ESIR-v0.2.md` §1.39).
 *
 * A service method is a function that is defined once — the interpreter's
 * registry decides reachability, and the checker decides that — so both backends
 * give it an ordinary name and call it directly. The prefix is `eig_`, which the
 * checker refuses in user identifiers, so a mangled name cannot collide with a
 * declaration.
 */
function serviceFnName(service, method) {
  return `eig_svc_${escIdent(service)}_${escIdent(method)}`;
}

function escString(s) {
  let out = '';
  for (const ch of s) {
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch.codePointAt(0) < 0x20) out += `\\u{${ch.codePointAt(0).toString(16)}}`;
    else out += ch;
  }
  return out;
}

function f64lit(v) {
  if (Object.is(v, -0)) return '-0.0f64';
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return `${v}.0f64`;
  let s = String(v);
  if (!/[.eE]/.test(s)) s += '.0';
  return `${s}f64`;
}

// IR-only side-effect inspection used by the calibration probe. Rotation is a
// measurement technique, not permission to reorder observable program behavior.
// The walker only matches executable node shapes; type metadata is not
// interpreted as program behavior.
function walkIr(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walkIr(child, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) walkIr(value, visit);
}

function irObservable(node) {
  let found = false;
  walkIr(node, (value) => {
    if (['print', 'replay', 'admit', 'refuse', 'observe', 'fit', 'provide', 'race', 'par', 'svcmethod'].includes(value.k)
        || (value.k === 'builtin' && value.name === 'print')) found = true;
  });
  return found;
}

function irCalls(node) {
  const calls = new Set();
  walkIr(node, (value) => {
    if (value.k === 'call') calls.add(value.name);
  });
  return calls;
}

function rustTypeOf(t, what) {
  if (!t || t.base === 'any') return null;
  switch (t.base) {
    case 'int': return 'i64';
    case 'real': return 'f64';
    case 'bool': return 'bool';
    case 'string': return 'String';
    case 'enum': return "&'static str";
    // An IR type names its record; the checker's `_type` used `record`.
    case 'record': return t.name || t.record;
    // Fixed-size array: Rust's own fixed-size array, because the length is
    // part of the type on both sides. Element types are Copy (the checker
    // refuses records and strings), so passing and returning by value copies.
    case 'array': return `[${rustTypeOf(t.elem, `${what} element`)}; ${t.size}]`;
    case 'void': return '';
    default:
      throw new Error(`codegen: unsupported type ${t.base} ${t.name || t.enumType || ''} (${what}) — only int/real/bool/string/enum/record are supported by the native backend`);
  }
}

export function compileRust(ast, options = {}) {
  const resolution = Math.max(1, Math.floor(options.resolution ?? 16));
  const measurePerConfig = options.measurePerConfig === true;
  // Evidence emission mode (ARCHITECTURE-v1 §12 footprint classes): 'full'
  // prints the search record as ever; 'none' compiles the record out
  // entirely (the kernel artifact: computation runs, nothing prints);
  // 'on-request' keeps the writer but prints only when the
  // EIGENSTATE_EVIDENCE environment variable is set (the minimal-CLI
  // artifact). Default 'full' keeps generated code byte-identical.
  const evidenceMode = options.evidence ?? 'full';
  if (evidenceMode !== 'full' && evidenceMode !== 'none' && evidenceMode !== 'on-request') {
    throw new Error(`codegen: unknown evidence mode '${evidenceMode}'; available: full, none, on-request`);
  }
  // Checked-program gate, without importing the checker (ARCHITECTURE-v1 §5):
  // from IR, validate the marker; from an AST, run the checker ESIR has
  // registered (src/check.mjs registers it on import).
  if (options.ir) assertCheckedIr(options.ir); else assertCheckedAst(ast);
  // Structure and metadata come from ESIR; expression bodies still travel as
  // AST nodes (the IR links them rather than copying them). Where the two
  // disagreed — objective names, strategy, sample budget, cost model — the IR
  // is now the single source, and `tests/codegen_snapshot.test.mjs` proves the
  // generated Rust is byte-identical to the pre-IR generator.
  const ir = options.ir || buildEsir(ast, { checked: true });
  // The supported subset is data, not a second walk: ESIR owns the records
  // (src/esir.mjs, `BACKEND_SUPPORT`) and `buildEsir` has already decided this
  // program against them — with the status index, so a `registered` declaration
  // is vetoed here exactly as `compile --support` vetoes it.
  const unsupported = ir.support.native.refused;
  if (unsupported.length > 0) {
    throw new Error(
      'codegen: the native backend does not yet lower: ' + unsupported.join(', ') +
      '. Run the program with the interpreter (`eigenstate run`) or remove the construct.');
  }

  // From here down the backend reads the IR and nothing else: no `ast.decls`,
  // no `_type` annotation, no checker side-channel. `tests/esir_expr.test.mjs`
  // proves it by compiling from an IR built elsewhere while passing an AST whose
  // declarations have been emptied — if any of this reached back into the AST,
  // the bytes would change.
  const module = ir.module;
  const spaces = new Map(module.spaces.map((sp) => [sp.name, sp]));
  const constraints = new Map(module.constraints.map((c) => [c.name, c]));
  const records = module.records;
  const searches = module.searches;
  // Math.exp/log/sin/cos are the interpreter's scalar semantics. Rust's std
  // libm is not bit-identical to V8's fdlibm, so lower those four builtins to
  // the embedded translation rather than silently changing point evaluation.
  // The IR walk also covers user transforms and constraints, not just the
  // certified-search expressions below.
  let needsFdlibm = false;
  // `floor`/`ceil`/`round` are the builtins whose result is an `int`, and an
  // `int` has a range and one zero; each used name gets the conversion helper
  // below (docs/ESIR-v0.2.md §1.31).
  const intBuiltins = new Set();
  // A real `min`/`max` (docs/ESIR-v0.2.md §1.34): `f64::min` ignores NaN and is
  // not the language's rule, so these lower to helpers and not to the library.
  let needsRealMinMax = false;
  // Integer arithmetic that can leave the int range (docs/ESIR-v0.2.md §1.32).
  // `%` has its own helper (`eig_mod`, below) emitted unconditionally, so it is
  // not in this set.
  const intOps = new Set();
  walkIr(module, (node) => {
    if (node.k === 'binary' && node.t && node.t.base === 'int' && ['+', '-', '*'].includes(node.op)) {
      intOps.add(node.op);
    }
    if (node.k !== 'builtin') return;
    if (['exp', 'log', 'sin', 'cos'].includes(node.name)) needsFdlibm = true;
    if (['floor', 'ceil', 'round'].includes(node.name)) intBuiltins.add(node.name);
    if (['min', 'max'].includes(node.name) && (node.argTypes || []).some((t) => t.base !== 'int')) needsRealMinMax = true;
  });
  if (measurePerConfig && searches.some((search) => search.strategy === 'certify')) {
    throw new Error('codegen: measurePerConfig is available only for grid and subsample searches; certified searches have no configuration timing record');
  }

  const transforms = module.transforms;

  // I2 slice 1 plans are derived exclusively from ESIR. A missing or impure
  // record disables reuse for the whole search, preserving the old semantics
  // instead of risking a cache hit that suppresses an effect.
  const nativeReusePlan = (decl, space) => {
    if (options.constraintReuse === false || decl.strategy === 'certify') return null;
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
  const activeNativeReusePlan = (decl, space) => {
    const plans = nativeReusePlan(decl, space);
    return plans?.some((plan) => plan.cacheable) ? plans : null;
  };
  const anyNativeReuse = searches.some((decl) => {
    const space = spaces.get(decl.space);
    return space && activeNativeReusePlan(decl, space) !== null;
  });

  // Decide whether rotating a particular search could reorder an observable
  // operation. This is intentionally conservative: a pure transitive call
  // graph may rotate, but print/replay/effectful calls may not. In particular,
  // an unrelated `main` print does not disable rotation for a pure search.
  const callsByTransform = new Map();
  const observableTransforms = new Set();
  for (const transform of transforms) {
    const contract = transform.contract;
    const contractCalls = contract
      ? [...irCalls(contract.requires), ...irCalls(contract.ensures)]
      : [];
    const calls = new Set([
      ...transform.calls,
      ...irCalls(transform.body),
      ...contractCalls,
    ]);
    callsByTransform.set(transform.name, calls);
    if ((transform.effects || []).length > 0
        || (transform.serviceCalls || []).length > 0
        || irObservable(transform.body)
        || irObservable(contract?.requires)
        || irObservable(contract?.ensures)) {
      observableTransforms.add(transform.name);
    }
  }
  // Propagate backwards through the call graph. Unlike a recursive memoized
  // DFS, this remains correct when pure and effectful transforms are cyclic:
  // every path to a directly observable transform is considered.
  let changed = true;
  while (changed) {
    changed = false;
    for (const transform of transforms) {
      if (observableTransforms.has(transform.name)) continue;
      const calls = callsByTransform.get(transform.name);
      if ([...calls].some((call) => observableTransforms.has(call))) {
        observableTransforms.add(transform.name);
        changed = true;
      }
    }
  }
  const searchIsObservable = (search) => {
    const roots = [
      ...search.objectives.map((objective) => objective.expr),
      ...search.constraints.flatMap((name) => constraints.get(name)?.predicates || []),
    ];
    if (roots.some((root) => irObservable(root))) return true;
    const calls = new Set();
    for (const root of roots) for (const call of irCalls(root)) calls.add(call);
    return [...calls].some((name) => observableTransforms.has(name));
  };

  let uniq = 0;

  // ---- the text form of an aggregate (docs/ESIR-v0.2.md §1.27) ----
  // Scalars print through `Display` exactly as a scalar `print` does; an array
  // and a record print their pieces with the separators the interpreter emits, so
  // the recursion has one implementation and no second number format. Only the
  // types a program actually prints get a renderer, so every other program's
  // output is byte-identical to before.
  const putOrder = []; // type keys, in registration order (deterministic)
  const putNames = new Map(); // type key -> function name
  const putTypes = new Map(); // type key -> a type object with that key
  const keyOfType = (t) => {
    if (!t) return 'any';
    if (t.base === 'array') return `[${keyOfType(t.elem)};${t.size}]`;
    if (t.base === 'record') return `rec:${t.name || t.record}`;
    // Units and dimensions do not change the text, so they do not get their own
    // renderer: a `real<km>` prints its number, like a plain `real`.
    return t.base;
  };
  const isAggregate = (t) => Boolean(t) && (t.base === 'array' || t.base === 'record');
  function putFnFor(t) {
    const key = keyOfType(t);
    const existing = putNames.get(key);
    if (existing) return existing;
    const name = `eig_put_${putOrder.length}`;
    putNames.set(key, name);
    putTypes.set(key, t);
    putOrder.push(key);
    return name;
  }
  /** One statement printing `refExpr` (a Rust reference) in the agreed text form. */
  function putStmt(t, refExpr) {
    if (!isAggregate(t)) return `print!("{}", ${refExpr});`;
    // Registering a nested aggregate here is what makes the renderers a set
    // rather than a tree: each one is emitted once, by `putBodyFor`, from the
    // registration list. A fixed array is finite, so the recursion terminates.
    return `${putFnFor(t)}(${refExpr});`;
  }
  function putBodyFor(t) {
    const fn = putFnFor(t);
    const ty = rustTypeOf(t, 'printed value');
    const out = [];
    out.push(`fn ${fn}(a: &${ty}) {`);
    if (t.base === 'array') {
      out.push('    print!("[");');
      out.push('    for (i, v) in a.iter().enumerate() {');
      out.push('        if i > 0 { print!(", "); }');
      out.push(`        ${putStmt(t.elem, 'v')}`);
      out.push('    }');
      out.push('    print!("]");');
    } else {
      const rec = (records || []).find((r) => (r.name || r.record) === (t.name || t.record));
      const fields = (rec && rec.fields) || [];
      if (fields.length === 0) {
        out.push('    print!("{{}}");');
      } else {
        out.push('    print!("{{ ");');
        fields.forEach((f, i) => {
          if (i > 0) out.push('    print!(", ");');
          out.push(`    print!("${f.name}: ");`);
          out.push(`    ${putStmt(f.type, `&a.${escIdent(f.name)}`)}`);
        });
        out.push('    print!(" }}");');
      }
    }
    out.push('}');
    return out;
  }
  const lines = [];
  lines.push('// Auto-generated by Eigenstate native backend (src/codegen/rust.mjs).');
  lines.push(`// Source: ${options.source || '(inline)'} · resolution: ${resolution}`);
  // `non_upper_case_globals` is here for the per-store `thread_local!`: a store
  // called `log` produces `EIG_STORE_log`, which Rust warns about on every
  // compile of every program that declares a lowercase store. Silence is the
  // right answer — the name is generated, not written by the author.
  lines.push('#![allow(dead_code, unused_mut, unreachable_code, non_upper_case_globals)]');
  lines.push('');
  if (needsFdlibm) {
    lines.push(FDLIBM_RUST);
    lines.push('');
  }
  if (intBuiltins.size > 0) {
    lines.push('// A real-to-int conversion is an `int`: NaN and a magnitude past');
    lines.push('// ±(2^53 - 1) have no int value, so the engines refuse with one sentence');
    lines.push('// rather than saturating differently (src/int-range.mjs, §1.31).');
    if (intBuiltins.has('round')) {
      lines.push('fn eig_round(x: f64) -> f64 {');
      lines.push('    // The nearest integer, ties toward +inf — the interpreter\'s `Math.round`.');
      lines.push('    // Not `f64::round` (ties away from zero) and not `(x + 0.5).floor()`');
      lines.push('    // (`0.49999999999999994 + 0.5` rounds up to 1). `x - f` is exact: the');
      lines.push('    // fractional part of a double is a double.');
      lines.push('    if !x.is_finite() { return x; }');
      lines.push('    let f = x.floor();');
      lines.push('    let d = x - f;');
      lines.push('    if d >= 0.5 { f + 1.0 } else { f }');
      lines.push('}');
    }
    for (const name of ['floor', 'ceil', 'round']) {
      if (!intBuiltins.has(name)) continue;
      lines.push(`fn eig_int_${name}(x: f64) -> i64 {`);
      lines.push(`    if x != x { eprintln!("${escString(intRangeMessage(name, 'nan'))}"); std::process::exit(1); }`);
      lines.push(`    if !(x >= -9007199254740991.0 && x <= 9007199254740991.0) { eprintln!("${escString(intRangeMessage(name, 'range'))}"); std::process::exit(1); }`);
      lines.push('    x as i64');
      lines.push('}');
    }
    lines.push('');
  }
  if (intOps.size > 0) {
    lines.push('// `int` arithmetic is exact in ±(2^53 - 1) — the range the interpreter has');
    lines.push('// and the one every `int` conversion enforces — so a `+`/`-`/`*` that leaves');
    lines.push('// it is refused here rather than panicking (as Rust would, or failing to');
    lines.push('// compile at all for a literal) while the interpreter printed a double');
    lines.push('// (src/int-range.mjs, docs/ESIR-v0.2.md §1.32). The bound is tested in');
    lines.push('// double precision: an in-range exact result is representable, an');
    lines.push('// out-of-range one rounds to at least 2^53, so the test cannot miss.');
    for (const [op, name] of [['+', 'add'], ['-', 'sub'], ['*', 'mul']]) {
      if (!intOps.has(op)) continue;
      lines.push(`fn eig_int_${name}(a: i64, b: i64) -> i64 {`);
      lines.push(`    let r = (a as f64) ${op} (b as f64);`);
      lines.push(`    if r > 9007199254740991.0 || r < -9007199254740991.0 { eprintln!("${escString(intArithmeticMessage(op))}"); std::process::exit(1); }`);
      lines.push(op === '*' ? '    a * b' : `    a ${op} b`);
      lines.push('}');
    }
    lines.push('');
  }
  if (needsRealMinMax) {
    lines.push('// `min`/`max` are the IEEE 754 `minimum`/`maximum` number operations, which');
    lines.push('// is what the interpreter\'s `Math.min`/`Math.max` implement: NaN');
    lines.push('// propagates, and -0 is below +0 (docs/ESIR-v0.2.md §1.34). `f64::min`');
    lines.push('// ignores NaN, so it was the other operand and not the rule.');
    lines.push('fn eig_min(a: f64, b: f64) -> f64 {');
    lines.push('    if a.is_nan() || b.is_nan() { return a + b; }');
    lines.push('    if a == 0.0 && b == 0.0 { return if a.is_sign_negative() || b.is_sign_negative() { -0.0 } else { 0.0 }; }');
    lines.push('    if a < b { a } else { b }');
    lines.push('}');
    lines.push('fn eig_max(a: f64, b: f64) -> f64 {');
    lines.push('    if a.is_nan() || b.is_nan() { return a + b; }');
    lines.push('    if a == 0.0 && b == 0.0 { return if a.is_sign_negative() && b.is_sign_negative() { -0.0 } else { 0.0 }; }');
    lines.push('    if a > b { a } else { b }');
    lines.push('}');
    lines.push('');
  }
  if (anyNativeReuse) {
    lines.push('fn eig_reuse_json(enabled: bool, names: &[&str], stats: &[(usize, usize)]) -> String {');
    lines.push('    let hits: usize = stats.iter().map(|s| s.0).sum();');
    lines.push('    let misses: usize = stats.iter().map(|s| s.1).sum();');
    lines.push('    let mut out = String::new();');
    lines.push('    out.push_str("{\\"enabled\\":");');
    lines.push('    out.push_str(if enabled { "true" } else { "false" });');
    lines.push('    out.push_str(",\\"hits\\":");');
    lines.push('    out.push_str(&hits.to_string());');
    lines.push('    out.push_str(",\\"misses\\":");');
    lines.push('    out.push_str(&misses.to_string());');
    lines.push('    out.push_str(",\\"evaluations\\":");');
    lines.push('    out.push_str(&misses.to_string());');
    lines.push('    out.push_str(",\\"constraints\\":{");');
    lines.push('    for (i, (h, m)) in stats.iter().enumerate() {');
    lines.push("        if i > 0 { out.push(','); }");
    lines.push('        out.push_str(&format!("\\"{}\\":{{\\"hits\\":{},\\"misses\\":{},\\"evaluations\\":{}}}", names[i], h, m, m));');
    lines.push('    }');
    lines.push('    out.push_str("}}");');
    lines.push('    out');
    lines.push('}');
    lines.push('');
  }

  // ---- records ----
  for (const rec of records) {
    const fields = rec.fields.map((f) => `${escIdent(f.name)}: ${rustTypeOf(f.type, `record '${rec.name}' field '${f.name}'`)}`);
    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push(`struct ${escIdent(rec.name)} { ${fields.join(', ')} }`);
    lines.push('');
  }

  // ---- spaces ----
  for (const space of spaces.values()) {
    const fields = space.dimensions.map((d) => `${escIdent(d.name)}: ${rustTypeOf(d.type, `space '${space.name}' dimension '${d.name}'`)}`);
    lines.push('#[derive(Debug, Clone)]');
    lines.push(`struct EigSpace_${escIdent(space.name)} { ${fields.join(', ')} }`);
    lines.push('');
  }

  // ---- expressions (IR nodes, not AST nodes) ----
  // The node kinds here are ESIR's: `ident` is a local, `enumlit` an enum
  // variant, `const` a named constant, `call` a user function, `builtin` one of
  // the language's primitives. The AST's `Ident` (four meanings) and `Call`
  // (two) are resolved once, at IR construction, so no backend has to redo it.
  function exprNode(node) {
    switch (node.k) {
      case 'num': {
        if (node.t?.base === 'real') return f64lit(node.v);
        if (Number.isInteger(node.v) && node.v >= -9223372036854775808 && node.v < 9223372036854775808) {
          return `${BigInt(node.v)}i64`;
        }
        return f64lit(node.v);
      }
      case 'str': return `"${escString(node.v)}".to_string()`;
      case 'bool': return node.v ? 'true' : 'false';
      case 'const': return node.name === 'PI' ? 'std::f64::consts::PI' : escIdent(node.name);
      case 'enumlit': return `"${escString(node.variant)}"`;
      case 'ident': return escIdent(node.name);
      case 'cast': return `(${expr(node.e)} as f64)`;
      // Unit conversion (§1.14): one multiplication by a compile-time factor.
      // The literal is emitted with the same shortest-round-trip formatting as
      // every other float, so JS and Rust multiply by the identical double.
      case 'convert': return `((${expr(node.e)}) * ${f64lit(node.factor)})`;
      case 'unary': return node.op === '!' ? `!(${expr(node.e)})` : `-(${expr(node.e)})`;
      case 'binary': {
        if (node.op === '%') return `eig_mod(${expr(node.l)}, ${expr(node.r)})`;
        if (node.t && node.t.base === 'int' && ['+', '-', '*'].includes(node.op)) {
          const name = { '+': 'add', '-': 'sub', '*': 'mul' }[node.op];
          return `eig_int_${name}(${expr(node.l)}, ${expr(node.r)})`;
        }
        return `(${expr(node.l)} ${node.op} ${expr(node.r)})`;
      }
      // A field read addresses a place; the *value* rule (clone when the field
      // itself is not `Copy`) is applied by `expr`, not here.
      case 'field': return place(node);
      case 'recordlit': {
        const fs = node.fields.map((f) => `${escIdent(f.name)}: ${expr(f.e)}`).join(', ');
        return `${escIdent(node.name)} { ${fs} }`;
      }
      case 'call': case 'builtin': return callExpr(node);
      case 'arraylit': return `[${node.elems.map(expr).join(', ')}]`;
      // Reads go through a checked helper so an out-of-range index is the same
      // error in both engines (the interpreter throws; this panics with the
      // identical message) rather than a Rust panic with its own wording.
      case 'index': return place(node);
      // `replay log` as a value: the chain head as an int (docs/ESIR-v0.2.md §1.23).
      case 'replay': return `eig_store_replay("${escString(node.store)}")`;
      // A service method call (docs/ESIR-v0.2.md §1.39): a plain call to the
      // mangled function emitted above. The capability gate that decides
      // whether this call is *allowed* has already run in the checker.
      case 'svcmethod': {
        const args = node.args.map(expr).join(', ');
        return `${serviceFnName(node.service, node.method)}(${args})`;
      }
      // These lower into the IR (the language has them) but this backend does
      // not emit them; the refusal table stops such a program before it gets
      // here, so reaching this case would be a bug in `support.native`.
      case 'range':
        throw new Error(`codegen: '${node.k}' is in the IR but not lowered by this backend — the refusal table should have caught it`);
      default:
        throw new Error(`codegen: cannot lower expression kind '${node.k}'`);
    }
  }

  // A *place* path: identifiers and field reads that name storage rather than a
  // value. Addressing a place must not clone it — `&(a).clone()` would borrow a
  // temporary, and `p.x` must not copy `p` to read one scalar out of it. An
  // element read is already a clone (the checked helper returns one), so it is
  // placed here rather than in the value rule below.
  function place(node) {
    if (node.k === 'ident') return escIdent(node.name);
    if (node.k === 'field') return `${place(node.obj)}.${escIdent(node.name)}`;
    if (node.k === 'index') return `eig_index_get(&${place(node.obj)}, ${expr(node.idx)})`;
    return exprNode(node);
  }

  // Eigenstate values are reusable: `let b = a` leaves `a` usable, `print a` twice
  // prints twice, and a call does not consume its argument. Rust moves a non-Copy
  // value out of a place, so a *read* of a place whose type is not `Copy` clones
  // it. That covers records, strings and arrays of either — one rule at the one
  // point every consumer goes through, instead of a clone at each call site.
  const isCopyTy = (t) => !t
    || t.base === 'int' || t.base === 'real' || t.base === 'bool' || t.base === 'enum' || t.base === 'void'
    || (t.base === 'array' && isCopyTy(t.elem));
  function expr(node) {
    const text = exprNode(node);
    if (node && (node.k === 'ident' || node.k === 'field') && !isCopyTy(node.t)) return `(${text}).clone()`;
    return text;
  }

  /** A constant-folded numeric argument, for `pow`'s integer fast path. */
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

  function callExpr(node) {
    const name = node.name;
    if (node.k === 'call') {
      // Arguments are spliced through `expr`, which clones a non-Copy place:
      // Eigenstate values are reusable after a call, Rust moves by default.
      return `${escIdent(name)}(${node.args.map((a) => expr(a)).join(', ')})`;
    }
    const args = node.args.map(expr);
    switch (name) {
      case 'abs': return `(${args[0]}).abs()`;
      // `i64::min`/`max` for ints (no NaN, no signed zero); the language's rule
      // for reals, which `f64::min`/`max` is not — it ignores NaN
      // (docs/ESIR-v0.2.md §1.34).
      case 'min': case 'max': {
        const ints = (node.argTypes || []).every((t) => t.base === 'int');
        return ints ? `(${args[0]}).${name}(${args[1]})` : `eig_${name}(${args[0]}, ${args[1]})`;
      }
      case 'floor': case 'ceil': {
        const inner = node.argTypes[0]?.base === 'int' ? `(${args[0]} as f64)` : `(${args[0]})`;
        return `eig_int_${name}(${inner}.${name}())`;
      }
      case 'round': {
        // The rule, not the library: `f64::round` rounds a half away from zero.
        const inner = node.argTypes[0]?.base === 'int' ? `(${args[0]} as f64)` : `(${args[0]})`;
        return `eig_int_round(eig_round(${inner}))`;
      }
      case 'sqrt': return `(${args[0]}).sqrt()`;
      case 'pow': {
        const k = foldedNumber(node.args[1]);
        if (k !== null && Number.isInteger(k)) return `(${args[0]}).powi(${k})`;
        return `(${args[0]}).powf(${args[1]} as f64)`;
      }
      case 'sin': case 'cos': case 'exp': case 'log':
        return `eig_fdlibm::${name}(${args[0]})`;
      case 'len':
        // Only a string reaches here: an array's length is folded into a number
        // by the checker (it is in the type), so `len` on an array is never a call
        // in the IR. Bytes, matching the interpreter and `strlen` in C.
        return `(${args[0]}).len() as i64`;
      case 'print':
        if (isAggregate(node.argTypes?.[0])) {
          return `{ let __es_p = ${args[0]}; ${putFnFor(node.argTypes[0])}(&__es_p); println!(); __es_p }`;
        }
        return `{ let __es_p = ${args[0]}; println!("{}", __es_p); __es_p }`;
      default:
        throw new Error(`codegen: builtin '${name}' has no native lowering`);
    }
  }

  // ---- erasure accounting (src/thermo.mjs, I5) ----
  // Same sites as the interpreter and the C backend, from the type the IR puts
  // on the statement: a `let` inside a loop body, a rebinding, an element write.
  // `tests/erasure_parity.test.mjs` holds the printed line to the interpreter's.
  //
  // The plumbing is emitted only when a program actually has a destroy-site, so
  // a program that erases nothing keeps its earlier output byte for byte (and
  // reports nothing when asked: there is nothing to report).
  const recordMap = new Map((records || []).map((r) => [r.name, r]));
  const thermoAnchor = lines.length;
  let charges = 0;
  const writeBits = (node) => {
    const type = node.wt ?? node.t ?? null;
    if (type === null) return null;
    try {
      return bitsForType(type, recordMap);
    } catch {
      return null;
    }
  };
  const charge = (node, site) => {
    charges += 1;
    const bits = writeBits(node);
    if (bits === null) return 'eig_thermo_charge(12, 0);';
    return `eig_thermo_charge(${site}, ${bits}u64);`;
  };
  // `admit`/`refuse` are not width-charged: the interpreter charges them one bit
  // each (`recordErasure(1, T, site)` in src/runtime.mjs — admitting a fact
  // erases the unknown state, and refusing one erases the branch it held), so
  // the emitted binary charges the same one bit at the same site. Using
  // `charge()` here would charge the width of the bound value and the two
  // engines would disagree by construction (docs/ESIR-v0.2.md §1.35).
  const chargeFixed = (site, bits) => {
    charges += 1;
    return `eig_thermo_charge(${site}, ${bits}u64);`;
  };

  // What a `race` branch does to the scan (docs/ESIR-v0.2.md §1.36): a branch
  // whose value cannot be `false` ends it, a `bool` branch ends it only when it
  // is `true`, and a void call has no value at all so it never ends it. The
  // decision is made from the IR type, not guessed at run time, so both backends
  // dispose of a branch identically — and a branch that can only succeed leaves
  // the rest of the scan unreachable, which is why it is emitted without them.
  const branchOutcome = (b) => {
    const base = b && b.t && b.t.base ? b.t.base : 'void';
    if (base === 'void') return 'never';
    if (base === 'bool') return 'dynamic';
    return 'always';
  };
  // Loop depth is a property of where a statement is emitted, so it is tracked
  // while walking the body rather than passed through every call site.
  let loopDepth = 0;
  const thermoHelpers = [
    'thread_local! {',
    // Slots 0..5 are bits destroyed per site (rebind, element, field,
    // loop_let, admit, refuse), slots 6..11 are the site counts, slot 12 is the
    // unaccounted count. A site added here must be added in src/runtime.mjs (the
    // interpreter's `erasure_sites`), in src/codegen/c.mjs, and in the parity
    // corpus — the three reports are compared key by key.
    '    static EIG_THERMO: std::cell::Cell<[u64; 13]> = std::cell::Cell::new([0; 13]);',
    '}',
    'fn eig_thermo_charge(site: usize, bits: u64) {',
    '    EIG_THERMO.with(|c| {',
    '        let mut v = c.get();',
    '        if site == 12 { v[12] += 1; } else {',
    '            v[site] += bits; v[site + 6] += 1;',
    '        }',
    '        c.set(v);',
    '    });',
    '}',
    'fn eig_print_thermo_stats() {',
    '    EIG_THERMO.with(|c| {',
    '        let v = c.get();',
    // Braces as bindings, not as format escapes: `{{`/`}}` in a long format
    // string is a place to get the count wrong, and the JSON has to be exact.
    '        let b = "{";',
    '        let e = "}";',
    String.raw`        println!("{b}\"thermo\":{b}\"bits_erased\":{},\"rebind\":{},\"element\":{},\"field\":{},\"loop_let\":{},\"admit\":{},\"refuse\":{},\"unaccounted\":{}{e}{e}",`,
    '            v[0] + v[1] + v[2] + v[3] + v[4] + v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[12]);',
    '    });',
    '}',
    '',
  ];

  // ---- statements (IR nodes) ----
  function stmt(node, depth) {
    const pad = '    '.repeat(depth);
    switch (node.k) {
      case 'let': {
        const t = rustTypeOf(node.t, `let '${node.name}'`);
        const line = `${pad}let mut ${escIdent(node.name)}${t ? `: ${t}` : ''} = ${expr(node.e)};`;
        return loopDepth > 0 && node.t ? `${line}\n${pad}${charge(node, 3)}` : line;
      }
      // `admit` and `refuse` are the two primitives of the journal
      // (docs/SYNTAX-v0.2.md §4.3). The interpreter records an admission and
      // binds the name (`admit`), or records a refusal and does *not* bind it
      // (`refuse` — the checker refuses a later use, so no engine has to invent
      // a value). Both charge one bit. Lowering them here is the whole promise:
      // the statements were journal entries with no executable meaning in either
      // backend, and the sentence said so instead of quietly dropping them
      // (docs/ESIR-v0.2.md §1.35).
      case 'admit': {
        const t = node.e && node.e.t ? rustTypeOf(node.e.t, `admit '${node.name}'`) : '';
        const line = `${pad}let mut ${escIdent(node.name)}${t ? `: ${t}` : ''} = ${expr(node.e)};`;
        return `${line}\n${pad}${chargeFixed(4, 1)}`;
      }
      case 'refuse':
        // Evaluated for its effects, then discarded: refusing a value is a
        // statement about the program, not a binding. `let _ = …` keeps a call
        // with work to do (and silences the unused-value lint for a literal).
        return `${pad}{ let _ = ${expr(node.e)}; ${chargeFixed(5, 1)} }`;
      // `par` / `race` (docs/ESIR-v0.2.md §1.36). Both are statements, so the
      // branch values are discarded and the observable part is *which branches
      // ran*; the emission makes that the same set in every engine.
      case 'par':
        // Every branch, to completion, in source order.
        return node.branches.map((b) => `${pad}{ let _ = ${expr(b)}; }`).join('\n');
      case 'race': {
        // A scan, not a scheduler: branches are evaluated to completion in
        // source order, and the scan stops between them at the first success.
        const parts = [];
        const opened = [];
        let level = 0;
        const P = () => pad + '    '.repeat(level);
        for (let i = 0; i < node.branches.length; i += 1) {
          const b = node.branches[i];
          const last = i === node.branches.length - 1;
          const outcome = branchOutcome(b);
          if (last || outcome === 'always') {
            parts.push(`${P()}{ let _ = ${expr(b)}; }`);
            break;
          }
          if (outcome === 'never') {
            parts.push(`${P()}{ let _ = ${expr(b)}; }`);
            continue;
          }
          const name = `__es_win_${uniq++}`;
          parts.push(`${P()}{ let ${name} = ${expr(b)};`);
          parts.push(`${P()}  if !${name} {`);
          opened.push(level);
          level += 1;
        }
        for (let k = opened.length - 1; k >= 0; k -= 1) {
          parts.push(`${pad}${'    '.repeat(opened[k])}} }`);
        }
        return parts.join('\n');
      }
      case 'assign':
        return `${pad}${escIdent(node.name)} = ${expr(node.e)};\n${pad}${charge(node, 0)}`;
      case 'indexassign':
        // Both the index and the value may read the array being written
        // (`a[0] = a[1] + 1`), and Rust forbids borrowing it immutably while
        // it is borrowed mutably. Evaluate both into temporaries in a block
        // first: same semantics, no borrow conflict.
        return `${pad}{ let __es_i = ${expr(node.idx)}; let __es_v = ${expr(node.e)}; `
          + `eig_index_set(&mut ${escIdent(node.name)}, __es_i, __es_v); }\n${pad}${charge(node, 1)}`;
      case 'pathassign': {
        // A field write, or a path through more than one subscript. Same
        // borrow problem as `indexassign` and the same answer: *every* index
        // and the value are evaluated into temporaries before the first mutable
        // borrow, so an index expression may read the aggregate it is about to
        // write (`cs[i].f = cs[j].f`).
        //
        // The place is then built step by step: `eig_index_ref` borrows an
        // element mutably with the interpreter's bounds wording, and a field
        // step is appended to the place text. One statement, one charge — the
        // storage the path names, whether that is a field or an element.
        const pre = [];
        const descent = [];
        let place = escIdent(node.name);
        // `isRef` says whether `place` already *is* a mutable reference (the
        // binding `eig_index_ref` returned) or a place expression that needs
        // one borrow. `&mut __es_p0` would be `&mut &mut T`, which is not what
        // the helper takes; a reborrow of the binding is.
        let isRef = false;
        node.path.forEach((step, i) => {
          if (step.k === 'idx') {
            pre.push(`let __es_i${i} = ${expr(step.e)};`);
            descent.push(`let __es_p${i} = eig_index_ref(${isRef ? place : `&mut ${place}`}, __es_i${i});`);
            place = `__es_p${i}`;
            isRef = true;
          } else {
            place = `${place}.${escIdent(step.name)}`;
            isRef = false;
          }
        });
        pre.push(`let __es_v = ${expr(node.e)};`);
        const last = node.path[node.path.length - 1];
        const site = last && last.k === 'f' ? 2 : 1;   // field or element
        // A path that ends at an index leaves `place` holding `&mut T`, so the
        // write is through the reference; a path that ends at a field names the
        // field itself.
        const target = last && last.k === 'idx' ? `*${place}` : place;
        return `${pad}{ ${pre.join(' ')} ${descent.join(' ')} ${target} = __es_v; }\n${pad}${charge(node, site)}`;
      }
      case 'expr': return `${pad}${expr(node.e)};`;
      // `replay log` on its own line: the chain is verified (and the run stops
      // with the same sentence as the interpreter if it does not), and the head
      // is discarded, exactly as the interpreter discards the statement's value.
      case 'replay': return `${pad}let _ = eig_store_replay("${escString(node.store)}");`;
      case 'print': {
        // The statement carries its operand's type (`node.t`) as well as the
        // operand's own (`node.e.t`); either answers for what is being printed.
        const printed = node.e?.t || node.t || null;
        if (isAggregate(printed)) {
          // The renderer takes a reference, so printing a place borrows it: no
          // clone, and no temporary that a later write could observe. The newline
          // belongs to the statement, not to the renderer (a nested value must not
          // break the line).
          // `place`, not `expr`: the value rule would clone a non-`Copy` place,
          // and the renderer only reads. A temporary (a call, an index read) is
          // borrowed where it stands.
          return `${pad}{ ${putFnFor(printed)}(&${place(node.e)}); println!(); }`;
        }
        return `${pad}println!("{}", ${expr(node.e)});`;
      }
      case 'return':
        return node.e ? `${pad}return ${expr(node.e)};` : `${pad}return;`;
      case 'if': {
        let out = `${pad}if ${expr(node.test)} {\n${block(node.then, depth + 1)}\n${pad}}`;
        if (node.else && node.else.length > 0) {
          out += ` else {\n${block(node.else, depth + 1)}\n${pad}}`;
        } else if (node.else) {
          out += ` else {}`;
        }
        return out;
      }
      case 'while': {
        loopDepth += 1;
        let body;
        try {
          body = block(node.body, depth + 1);
        } finally {
          loopDepth -= 1;
        }
        return `${pad}while ${expr(node.test)} {\n${body}\n${pad}}`;
      }
      case 'for': {
        if (node.over === 'array') {
          // One *element* per iteration, by value: the array is cloned once into a
          // temporary and the element is moved out of the clone, so a write to the
          // loop variable in the body cannot reach the original (the interpreter
          // copies the element for the same reason).
          const id = uniq++;
          loopDepth += 1;
          let inner;
          try {
            inner = block(node.body, depth + 2);
          } finally {
            loopDepth -= 1;
          }
          // `expr` already emits `.clone()` for a non-`Copy` place, so the
          // temporary owns its own elements; the loop then moves one element out
          // of that temporary per iteration and the body may write to it.
          return `${pad}{ let __es_iter_${id} = ${expr(node.iter)};\n` +
            `${pad}  for mut ${escIdent(node.name)} in __es_iter_${id} {\n${inner}\n${pad}  } }`;
        }
        if (node.iter.k !== 'range') {
          throw new Error('codegen: for-loop over a non-range value is not supported by the native backend');
        }
        const id = uniq++;
        const lo = `__es_lo_${id}`;
        const hi = `__es_hi_${id}`;
        loopDepth += 1;
        let body;
        try {
          body = block(node.body, depth + 2);
        } finally {
          loopDepth -= 1;
        }
        return `${pad}{ let ${lo}: i64 = ${expr(node.iter.lo)}; let ${hi}: i64 = ${expr(node.iter.hi)};\n` +
          `${pad}if ${lo} <= ${hi} { for ${escIdent(node.name)} in ${lo}..=${hi} {\n${body}\n${pad}  } } else { for ${escIdent(node.name)} in (${hi}..=${lo}).rev() {\n${body}\n${pad}  } } }`;
      }
      default:
        throw new Error(`codegen: cannot lower statement kind '${node.k}'`);
    }
  }

  function block(stmts, depth) {
    return stmts.map((s) => stmt(s, depth)).join('\n');
  }

  // ---- @derive Memo machinery (emitted only when used) ----
  const memoDecls = transforms.filter((t) => t.memoized);
  if (memoDecls.length > 0) {
    lines.splice(3, 0,
      'use std::cell::RefCell;',
      'use std::collections::{BTreeMap, HashMap};',
      '');
    lines.push('thread_local! {');
    lines.push('    static EIG_MEMO_STATS: RefCell<BTreeMap<String, (usize, usize)>> = RefCell::new(BTreeMap::new());');
    lines.push('}');
    lines.push('fn eig_memo_record(name: &str, hit: bool) {');
    lines.push('    EIG_MEMO_STATS.with(|s| {');
    lines.push('        let mut m = s.borrow_mut();');
    lines.push('        let e = m.entry(name.to_string()).or_insert((0, 0));');
    lines.push('        if hit { e.0 += 1; } else { e.1 += 1; }');
    lines.push('    });');
    lines.push('}');
    lines.push('fn eig_print_memo_stats() {');
    lines.push('    EIG_MEMO_STATS.with(|s| {');
    lines.push('        let m = s.borrow();');
    lines.push('        let parts: Vec<String> = m.iter().map(|(k, (h, miss))| format!("\\"{}\\":{{\\"hits\\":{},\\"misses\\":{}}}", k, h, miss)).collect();');
    lines.push('        println!("{{\\"memo\\":{{{}}}}}", parts.join(","));');
    lines.push('    });');
    lines.push('}');
    lines.push('');
  }

  // ---- user functions (IR transforms) ----
  // Names a body assigns to. A parameter is immutable in Rust unless declared
  // `mut`, so a body that assigns one produced E0384 in the binary while the
  // interpreter ran it happily — a divergence, not a feature.
  const assignedIn = (stmts, out = new Set()) => {
    for (const st of stmts || []) {
      if (!st || typeof st !== 'object') continue;
      // Any statement that names the variable as its target: a rebinding, an
      // element write, or a write through a longer path (a field of a record is
      // still a write into the parameter's storage).
      if (st.k === 'assign' || st.k === 'indexassign' || st.k === 'pathassign') out.add(st.name);
      if (st.k === 'if') { assignedIn(st.then, out); assignedIn(st.else, out); }
      if (st.k === 'while' || st.k === 'for') assignedIn(st.body, out);
    }
    return out;
  };

  let memoIndex = 0;
  const memoCacheNames = [];
  for (const decl of transforms) {
    const rustName = decl.name === 'main' ? 'eig_user_main' : escIdent(decl.name);
    const assigned = assignedIn(decl.body);
    const params = decl.parameters
      .map((p) => `${assigned.has(p.name) ? 'mut ' : ''}${escIdent(p.name)}: ${rustTypeOf(p.type, `parameter '${p.name}' of '${decl.name}'`)}`)
      .join(', ');
    const retT = decl.returns && decl.returns.base !== 'void' ? ` -> ${rustTypeOf(decl.returns, `return type of '${decl.name}'`)}` : '';
    const bodyLines = decl.body.length ? block(decl.body, 1) : '';
    let tail = '';
    if (retT && decl.body[decl.body.length - 1]?.k !== 'return') {
      tail = `\n    panic!("fallthrough in ${escIdent(decl.name)}")`;
    }
    // `contract C for f` (I1): the clauses wrap the function that does the
    // work, so every call — including from inside the body — is checked, and no
    // call site needs to know a contract exists. The wrapper is emitted
    // outermost, over the memo wrapper when there is one, so a cached value
    // still passed its clauses on the call that computed it.
    const contract = decl.contract || null;
    const innerName = contract ? `${rustName}__es_inner` : null;
    const emitContractWrapper = (callee) => {
      lines.push(`fn ${rustName}(${params})${retT} {`);
      if (contract.requires) {
        const msg = contractMessage('requires', contract.name, decl.name, contract.requiresText);
        lines.push(`    if !(${expr(contract.requires)}) {`);
        lines.push(`        eprintln!("${escString(msg)}");`);
        lines.push('        std::process::exit(1);');
        lines.push('    }');
      }
      const args = decl.parameters.map((p) => escIdent(p.name)).join(', ');
      if (retT) {
        lines.push(`    let __es_result = ${callee}(${args});`);
        if (contract.ensures) {
          const msg = contractMessage('ensures', contract.name, decl.name, contract.ensuresText);
          // The clause names the value `result`, as the checker typed it; the
          // binding here is what makes the same expression mean the same thing
          // in both engines.
          lines.push('    let result = __es_result;');
          lines.push(`    if !(${expr(contract.ensures)}) {`);
          lines.push(`        eprintln!("${escString(msg)}");`);
          lines.push('        std::process::exit(1);');
          lines.push('    }');
        }
        lines.push('    __es_result');
      } else {
        lines.push(`    ${callee}(${args});`);
      }
      lines.push('}');
    };
    if (decl.memoized) {
      // Wrapper + body split: recursive calls resolve to the wrapper (and
      // its cache); the body keeps the original statements verbatim.
      const bodyName = `${rustName}__es_body`;
      const cacheIndex = memoIndex++;
      const cacheName = `EIG_MEMO_CACHE_${cacheIndex}`;
      memoCacheNames.push(cacheName);
      const retInner = retT ? retT.slice(4) : '()';
      const argNames = decl.parameters.map((p) => escIdent(p.name));
      const keyExpr = argNames.length === 0
        ? 'String::new()'
        : `format!("${argNames.map(() => '{:?}').join('|')}", ${argNames.join(', ')})`;
      lines.push(`fn ${bodyName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
      const memoName = contract ? innerName : rustName;
      const cacheDeclaration = `thread_local! { static ${cacheName}: RefCell<HashMap<String, ${retInner}>> = RefCell::new(HashMap::new()); }`;
      if (measurePerConfig) {
        // Calibration needs a cold cache at each candidate boundary. Keep the
        // cache at module scope only in this opt-in mode so a reset function
        // can clear it; ordinary generated Rust retains its local declaration.
        lines.push(cacheDeclaration);
        lines.push(`fn eig_reset_memo_cache_${cacheIndex}() { ${cacheName}.with(|c| c.borrow_mut().clear()); }`);
      }
      lines.push(`fn ${memoName}(${params})${retT} {`);
      if (!measurePerConfig) lines.push(`    ${cacheDeclaration}`);
      lines.push(`    let __es_key = ${keyExpr};`);
      lines.push(`    if let Some(v) = ${cacheName}.with(|c| c.borrow().get(&__es_key).cloned()) { eig_memo_record("${escString(decl.name)}", true); return v; }`);
      lines.push(`    eig_memo_record("${escString(decl.name)}", false);`);
      lines.push(`    let __es_result = ${bodyName}(${argNames.join(', ')});`);
      lines.push(`    ${cacheName}.with(|c| { c.borrow_mut().insert(__es_key, __es_result.clone()); });`);
      lines.push('    __es_result');
      lines.push('}');
      if (contract) emitContractWrapper(memoName);
    } else if (contract) {
      lines.push(`fn ${innerName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
      emitContractWrapper(innerName);
    } else {
      lines.push(`fn ${rustName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
    }
    lines.push('');
  }

  // ---- services ----
  //
  // A `service` is a named group of methods with a capability gate
  // (docs/SYNTAX-v0.2.md §4.6). The gate is the *checker's*: a call from a body
  // whose `requires` list does not cover the service's list is ES0502 at the
  // call site, before either engine runs. So at run time a method call is a
  // call to a function that is defined once — there is no dispatch, nothing is
  // replaceable (`provide` records an intent and returns), and the interpreter's
  // registry decides only whether the caller may reach the method at all.
  // Refusing the declaration here, which both backends did until §1.39, was not
  // a capability boundary: the interpreter ran the same bodies.
  //
  // Each method is emitted under a mangled name (`eig_svc_<service>_<method>`,
  // collision-free because user identifiers may not begin with `eig_`), and an
  // IR `svcmethod` expression becomes a call to it.
  for (const svc of module.services || []) {
    for (const method of svc.methods || []) {
      const fnName = serviceFnName(svc.name, method.name);
      // A method body that assigns a parameter gets it as `mut`, exactly as a
      // transform body does: the IR emits the assignment, and Rust needs the
      // binding mutable for it (the same `assignedIn` the fn path uses below).
      const assigned = assignedIn(method.body);
      const paramsMut = method.parameters
        .map((p) => `${assigned.has(p.name) ? 'mut ' : ''}${escIdent(p.name)}: ${rustTypeOf(p.type, `parameter '${p.name}' of service method '${svc.name}.${method.name}'`)}`)
        .join(', ');
      const declared = method.returns && method.returns.base !== 'void'
        ? ` -> ${rustTypeOf(method.returns, `return type of service method '${svc.name}.${method.name}'`)}`
        : '';
      const bodyLines = (method.body || []).length ? block(method.body, 1) : '';
      const tail = declared && method.body[method.body.length - 1]?.k !== 'return'
        ? `\n    panic!("fallthrough in ${escIdent(svc.name)}.${escIdent(method.name)}")`
        : '';
      lines.push(`fn ${fnName}(${paramsMut})${declared} {\n${bodyLines}${tail}\n}`);
      lines.push('');
    }
  }

  if (measurePerConfig && memoCacheNames.length > 0) {
    lines.push('fn eig_reset_memo_caches() {');
    for (let i = 0; i < memoCacheNames.length; i += 1) {
      lines.push(`    eig_reset_memo_cache_${i}();`);
    }
    lines.push('}');
    lines.push('');
  }

  // ---- profiles ----
  const profileDecls = module.profiles;
  const profileStruct = (name) => `EigProfile_${escIdent(name)}`;
  for (const prof of profileDecls) {
    const fields = prof.fields.map((f) => `${escIdent(f.name)}: ${rustTypeOf(f.type, `profile '${prof.name}' field '${f.name}'`)}`);
    lines.push('#[derive(Debug, Clone)]');
    if (fields.length === 0) {
      lines.push(`struct ${profileStruct(prof.name)} { _empty: u8 }`);
      lines.push(`fn eig_profile_${escIdent(prof.name)}() -> ${profileStruct(prof.name)} { ${profileStruct(prof.name)} { _empty: 0 } }`);
    } else {
      lines.push(`struct ${profileStruct(prof.name)} { ${fields.join(', ')} }`);
      const inits = prof.fields.map((f) => {
        const v = f.value;
        const lit = f.type.base === 'bool' ? String(v) : f.type.base === 'int' ? `${v}i64` : f64lit(v);
        return `${escIdent(f.name)}: ${lit}`;
      }).join(', ');
      lines.push(`fn eig_profile_${escIdent(prof.name)}() -> ${profileStruct(prof.name)} { ${profileStruct(prof.name)} { ${inits} } }`);
    }
    lines.push('');
  }

  // ---- space grids: indexable, not materialised (mirror solver.mjs indexSpace) ----
  //
  // The previous emission built `Vec<EigSpace_X>` of every configuration before
  // the search looked at any of them, so `subsample k` allocated O(total) even
  // though it evaluates k points — the same defect the interpreter had, and the
  // reason a 17^8 space could not be sampled by either engine. Now each space
  // emits its per-dimension sample lists (small: at most `resolution + 1`
  // values) plus a decoder from position to configuration, last dimension
  // varying fastest, exactly as the interpreter decodes.
  for (const space of spaces.values()) {
    const sname = escIdent(space.name);
    const dims = space.dimensions;
    const layoutDim = dims.find((d) => d.type && d.type.layout);
    const hasLayout = Boolean(layoutDim);
    lines.push(`struct EigGrid_${sname} { ${dims.map((d) => `${escIdent(d.name)}: Vec<${rustTypeOf(d.type, `dimension '${d.name}'`)}>`).join(', ')} }`);
    lines.push(`fn eig_grid_${sname}() -> EigGrid_${sname} {`);
    lines.push(`    EigGrid_${sname} { ${dims.map((d) => `${escIdent(d.name)}: ${dimValues(d, resolution)}`).join(', ')} }`);
    lines.push('}');
    lines.push(`fn eig_grid_len_${sname}(g: &EigGrid_${sname}) -> usize {`);
    // Checked multiplication: the interpreter refuses a space larger than 2^53
    // because positions stop being exactly representable, and a release build
    // would wrap silently here instead. Both engines refuse; neither guesses.
    lines.push(`    let mut total: usize = 1;`);
    lines.push(`    for n in [${dims.map((d) => `g.${escIdent(d.name)}.len()`).join(', ')}] {`);
    lines.push(`        total = total.checked_mul(n).expect("eigenstate: enumerated space exceeds usize");`);
    lines.push(`    }`);
    lines.push(`    total`);
    lines.push('}');

    if (hasLayout) {
      // SoA is decoded backwards from the last dimension. AoS is built only for
      // the configurations the strategy selected, using an independent forward
      // decoder. In particular, `subsample k` does not allocate O(total) rows.
      lines.push(`struct EigGridAos_${sname} { indices: Vec<usize>, rows: Vec<EigSpace_${sname}> }`);
      lines.push(`fn eig_grid_aos_${sname}(g: &EigGrid_${sname}, indices: &[usize]) -> EigGridAos_${sname} {`);
      lines.push('    let mut rows = Vec::with_capacity(indices.len());');
      lines.push('    for &i in indices {');
      lines.push('        let mut rem = i;');
      for (let d = 0; d < dims.length; d++) {
        const name = escIdent(dims[d].name);
        if (d + 1 < dims.length) {
          const following = dims.slice(d + 1).map((dim) => `g.${escIdent(dim.name)}.len()`).join(', ');
          lines.push(`        let stride_${name}: usize = [${following}].iter().fold(1usize, |acc, n| acc.checked_mul(*n).expect("eigenstate: grid stride exceeds usize"));`);
          lines.push(`        let i_${name} = rem / stride_${name};`);
          lines.push(`        rem %= stride_${name};`);
        } else {
          lines.push(`        let i_${name} = rem;`);
        }
      }
      const rowFields = dims.map((dim) => {
        const field = escIdent(dim.name);
        return `${field}: g.${field}[i_${field}].clone()`;
      }).join(', ');
      lines.push(`        rows.push(EigSpace_${sname} { ${rowFields} });`);
      lines.push('    }');
      lines.push(`    EigGridAos_${sname} { indices: indices.to_vec(), rows }`);
      lines.push('}');
    }

    const decoder = hasLayout ? `eig_grid_at_soa_${sname}` : `eig_grid_at_${sname}`;
    lines.push(`fn ${decoder}(g: &EigGrid_${sname}, mut i: usize) -> EigSpace_${sname} {`);
    // Decode from the last dimension backwards (it varies fastest). Each
    // dimension's position is captured immediately: dividing first and reading
    // `i` in the struct expression afterwards would give every field the same
    // (already-divided) index — which is exactly the bug the parity suite
    // caught the first time this was written.
    const fields = new Array(dims.length);
    for (let d = dims.length - 1; d >= 0; d--) {
      const name = escIdent(dims[d].name);
      lines.push(`    let i_${name} = i % g.${name}.len();`);
      if (d > 0) lines.push(`    i /= g.${name}.len();`);
      fields[d] = `${name}: g.${name}[i_${name}].clone()`;
    }
    lines.push(`    EigSpace_${sname} { ${fields.join(', ')} }`);
    lines.push('}');

    if (hasLayout) {
      const layoutName = escIdent(layoutDim.name);
      lines.push(`fn eig_grid_at_${sname}(g: &EigGrid_${sname}, aos: &EigGridAos_${sname}, i: usize, position: usize) -> EigSpace_${sname} {`);
      lines.push(`    let cfg = ${decoder}(g, i);`);
      lines.push(`    if cfg.${layoutName} == "aos" {`);
      lines.push('        debug_assert_eq!(aos.indices[position], i);');
      lines.push('        aos.rows.get(position).expect("layout AoS row missing").clone()');
      lines.push('    } else { cfg }');
      lines.push('}');
      // This is a runtime differential witness over the configurations the
      // strategy actually evaluates. It compares the independent SoA decoder
      // with the independently constructed AoS rows; a mismatch is fatal rather
      // than being reported as a successful representation change.
      lines.push(`fn eig_layout_witness_${sname}(g: &EigGrid_${sname}, aos: &EigGridAos_${sname}, indices: &[usize]) {`);
      lines.push('    for (position, &i) in indices.iter().enumerate() {');
      lines.push(`        let a = ${decoder}(g, i);`);
      lines.push('        debug_assert_eq!(aos.indices[position], i);');
      lines.push('        let b = &aos.rows[position];');
      const comparisons = dims.map((dim) => {
        const name = escIdent(dim.name);
        return dim.type.base === 'real' ? `a.${name}.to_bits() != b.${name}.to_bits()` : `a.${name} != b.${name}`;
      });
      lines.push(`        if ${comparisons.join(' || ') || 'false'} { panic!("layout witness mismatch at configuration {}", i); }`);
      lines.push('    }');
      lines.push('}');
    }
    lines.push('');
  }

  // Integer modulo by zero is a runtime error in both engines. A literal
  // `% 0` is refused by the checker; a computed zero reaches this guard
  // (previously the interpreter produced NaN and Rust panicked with no
  // message the user could act on). Emitted unconditionally because `%`
  // appears in ordinary programs, not only in searches.
  // A zero divisor that is a value is a failure like any other, not a panic:
  // the interpreter reports the same sentence and C used to raise SIGFPE
  // (docs/ESIR-v0.2.md §1.32).
  lines.push(`fn eig_mod(a: i64, b: i64) -> i64 { if b == 0 { eprintln!("${escString(intModuloMessage())}"); std::process::exit(1); } a % b }`);
  // A `budget` is a counter the program carries: both engines increment before
  // evaluating a configuration and stop with the same sentence. Emitted only
  // when the program declares a budget, so every other prelude is unchanged.
  const budget = effectiveBudget(module.budgets);
  if (budget) {
    lines.push('thread_local! { static EIG_BUDGET_USED: std::cell::Cell<u64> = std::cell::Cell::new(0); }');
    lines.push('fn eig_budget_take() -> u64 { EIG_BUDGET_USED.with(|c| { c.set(c.get() + 1); c.get() }) }');
    lines.push(`fn eig_budget_message(used: u64) -> String { format!("budget '{}': configuration limit {} reached (the program would evaluate configuration {})", "${escString(budget.name)}", ${budget.limit}u64, used) }`);
    lines.push('');
  }

  // ---- the store chain (docs/ESIR-v0.2.md §1.23) ----
  //
  // `src/store.mjs` owns the rule; this is its Rust spelling, and the two are
  // compared byte for byte by tests/persistence.test.mjs. Emitted only for
  // programs that declare a store, so every other prelude stays byte-identical.
  const stores = module.stores || [];
  if (stores.length > 0) {
    lines.push('fn eig_fnv1a32(text: &str) -> u32 {');
    lines.push('    let mut h: u32 = 2166136261;');
    lines.push('    for b in text.as_bytes() { h ^= *b as u32; h = h.wrapping_mul(16777619); }');
    lines.push('    h');
    lines.push('}');
    lines.push('fn eig_hex_bytes(s: &str) -> String {');
    lines.push('    let mut out = String::new();');
    lines.push('    for b in s.as_bytes() { out.push_str(&format!("{:02x}", b)); }');
    lines.push('    out');
    lines.push('}');
    lines.push('fn eig_store_digest(prev: &str, namehex: &str, tag: &str, payload: &str) -> String {');
    lines.push('    let text = format!("{}|{}|{}|{}", prev, namehex, tag, payload);');
    lines.push('    format!("{:08x}", eig_fnv1a32(&text))');
    lines.push('}');
    lines.push('fn eig_store_is_digest(s: &str) -> bool {');
    lines.push('    s.len() == 8 && s.bytes().all(|b| (b as char).is_ascii_digit() || ((b as char) >= \'a\' && (b as char) <= \'f\'))');
    lines.push('}');
    lines.push('fn eig_store_fail(msg: &str) -> ! { eprintln!("{}", msg); std::process::exit(1); }');
    lines.push('fn eig_store_verify(name: &str, lines: &[String]) -> (usize, String) {');
    lines.push('    let mut prev = "--------".to_string();');
    lines.push('    let mut head = "--------".to_string();');
    lines.push('    let mut count = 0usize;');
    lines.push('    for (i, line) in lines.iter().enumerate() {');
    lines.push('        let parts: Vec<&str> = line.trim().split(\' \').collect();');
    // Shape first: a line that is not a record at all is `unreadable`, and only a
    // well-formed record can be judged edited or unlinked. `src/store.mjs`'s
    // `parseLine` is the rule, and the C backend validates the same three fields —
    // before this the two binaries disagreed about a line whose digest was not
    // eight lowercase hex digits ("an edit" here, "unreadable" in the interpreter).
    lines.push('        if parts.len() != 5');
    lines.push('            || !eig_store_is_digest(parts[0])');
    lines.push('            || (parts[1] != "--------" && !eig_store_is_digest(parts[1]))');
    lines.push('            || !(parts[3] == "int" || parts[3] == "bool" || parts[3] == "str") {');
    lines.push('            eig_store_fail(&format!("store \'{}\': unreadable record at record {}", name, i + 1));');
    lines.push('        }');
    lines.push('        let (digest, p, namehex, tag, payload) = (parts[0], parts[1], parts[2].to_lowercase(), parts[3], parts[4]);');
    lines.push('        if p != prev { eig_store_fail(&format!("store \'{}\': the chain does not link (record {} follows \'{}\', not \'{}\') at record {}", name, i + 1, prev, p, i + 1)); }');
    lines.push('        if eig_store_digest(p, &namehex, tag, payload) != digest { eig_store_fail(&format!("store \'{}\': an edit was detected at record {}", name, i + 1)); }');
    lines.push('        prev = digest.to_string();');
    lines.push('        head = digest.to_string();');
    lines.push('        count += 1;');
    lines.push('    }');
    lines.push('    (count, head)');
    lines.push('}');
    lines.push('fn eig_store_read(path: &str, name: &str) -> Vec<String> {');
    lines.push('    let file = std::path::Path::new(path).join(format!("{}.log", name));');
    lines.push('    if !file.exists() { return Vec::new(); }');
    lines.push('    match std::fs::read_to_string(&file) {');
    lines.push('        Ok(text) => text.lines().map(|l| l.to_string()).filter(|l| !l.trim().is_empty()).collect(),');
    lines.push('        Err(e) => eig_store_fail(&format!("store \'{}\': cannot read {}: {}", name, file.display(), e)),');
    lines.push('    }');
    lines.push('}');
    lines.push('struct EigStore { name: &\'static str, path: Option<&\'static str>, lines: Vec<String>, prev: String }');
    lines.push('impl EigStore {');
    lines.push('    fn new(name: &\'static str, path: Option<&\'static str>, seeds: Vec<(String, String, String)>) -> EigStore {');
    lines.push('        let mut lines: Vec<String> = Vec::new();');
    lines.push('        let mut prev = "--------".to_string();');
    lines.push('        for (n, tag, payload) in seeds.iter() {');
    lines.push('            let digest = eig_store_digest(&prev, &eig_hex_bytes(n), tag, payload);');
    lines.push('            lines.push(format!("{} {} {} {} {}", digest, prev, eig_hex_bytes(n), tag, payload));');
    lines.push('            prev = digest;');
    lines.push('        }');
    lines.push('        if let Some(p) = path {');
    lines.push('            let file = std::path::Path::new(p).join(format!("{}.log", name));');
    lines.push('            if file.exists() {');
    lines.push('                let existing = eig_store_read(p, name);');
    lines.push('                eig_store_verify(name, &existing);');
    lines.push('                for i in 0..lines.len() {');
    lines.push('                    if existing.len() <= i || existing[i] != lines[i] {');
    lines.push('                        eig_store_fail(&format!("store \'{}\': the log at {} was written by a different program (record {} is \'{}\' here and not in the file) — delete the file to start over", name, file.display(), i + 1, seeds[i].0));');
    lines.push('                    }');
    lines.push('                }');
    lines.push('                let (_, head) = eig_store_verify(name, &existing);');
    lines.push('                return EigStore { name, path, lines: existing, prev: head };');
    lines.push('            }');
    lines.push('            if let Err(e) = std::fs::create_dir_all(p) { eig_store_fail(&format!("store \'{}\': cannot create {}: {}", name, p, e)); }');
    lines.push('            let mut f = std::fs::File::create(&file).unwrap_or_else(|e| eig_store_fail(&format!("store \'{}\': cannot write {}: {}", name, file.display(), e)));');
    lines.push('            { use std::io::Write; for l in &lines { let _ = writeln!(f, "{}", l); } }');
    lines.push('        }');
    lines.push('        EigStore { name, path, lines, prev }');
    lines.push('    }');
    lines.push('    fn replay(&self) -> i64 {');
    lines.push('        let source = match self.path { Some(p) => eig_store_read(p, self.name), None => self.lines.clone() };');
    lines.push('        let (_, head) = eig_store_verify(self.name, &source);');
    lines.push('        if head == "--------" { 0 } else { i64::from_str_radix(&head, 16).unwrap_or(0) }');
    lines.push('    }');
    lines.push('}');
    // One thread-local per store, so `replay` reaches it the way the budget
    // counter is reached, without threading a parameter through every function.
    for (const st of stores) {
      const lhs = `EIG_STORE_${st.name}`;
      const pathLit = options.storeDir ? `Some("${escString(String(options.storeDir))}")` : 'None';
      const seeds = st.records.map((r) => `("${escString(r.name)}".to_string(), "${r.type}".to_string(), ${
        r.type === 'str' ? `eig_hex_bytes(&${expr(r.value)})`
          : r.type === 'bool' ? `(if ${expr(r.value)} { "true".to_string() } else { "false".to_string() })`
            : `format!("{}", ${expr(r.value)})`})`).join(', ');
      lines.push(`thread_local! { static ${lhs}: std::cell::RefCell<EigStore> = std::cell::RefCell::new(EigStore::new("${escString(st.name)}", ${pathLit}, vec![${seeds}])); }`);
    }
    lines.push('fn eig_store_replay(name: &str) -> i64 {');
    for (const st of stores) {
      lines.push(`    if name == "${escString(st.name)}" { return EIG_STORE_${st.name}.with(|s| s.borrow().replay()); }`);
    }
    lines.push('    eig_store_fail(&format!("store \'{}\': no such store", name))');
    lines.push('}');
    lines.push('');
  }

  // ---- scopes ----
  //
  // A `scope` is the one executable top-level block (docs/SYNTAX-v0.2.md §4.6b):
  // every declaration is bound first, then the scope bodies run in source order,
  // then `main` (src/program.mjs). The grant is the *checker's* — a call from a
  // body that does not hold what the service requires is ES0502 at the call
  // site, naming the scope — so the emitted program needs the body and nothing
  // else, and the interpreter's narrowed registry is a second, redundant answer
  // to the same question (docs/ESIR-v0.2.md §1.40).
  //
  // One function per scope, so a body's `let`s stay out of `main`'s scope: that
  // is what the interpreter's copied environment gives the body, and it is why a
  // scope cannot leak a binding into the statements after it.
  //
  // Emitted here, before the aggregate renderers are flushed: a body that prints
  // a record or an array registers its renderer during emission, and flushing
  // first would emit the call without the function (the same ordering trap that
  // left `eig_index_get` undeclared in §1.33).
  for (const scope of module.scopes || []) {
    const scopeName = `eig_scope_${escIdent(scope.name)}`;
    const bodyLines = (scope.body || []).length ? block(scope.body, 1) : '';
    lines.push(`fn ${scopeName}() {\n${bodyLines}\n}`);
    lines.push('');
  }

  // Bounds checks with the interpreter's exact wording. Rust's own panic is
  // equally fatal but says something different, and a divergence in an error
  // message is still a divergence. Emitted only for programs that index, so
  // the prelude of every other program stays byte-identical.
  // Any subscript anywhere in the module needs the helpers — not only one in a
  // transform body. A search objective may index an array literal
  // (`minimize [9, 3, 7, 1][cfg.i]`), and gating this on `transforms` alone left
  // `eig_index_get` undeclared, so that program did not compile at all
  // (docs/ESIR-v0.2.md §1.33).
  let needsIndex = false;
  walkIr(module, (node) => {
    if (node.k === 'index' || node.k === 'indexassign' || node.k === 'arraylit' || node.k === 'idx') needsIndex = true;
  });
  // The aggregate renderers, in registration order. Emitted only for types a
  // program prints, so every other program's prelude is byte-identical.
  for (const key of putOrder) {
    const t = putTypes.get(key);
    if (!t) continue;
    lines.push(...putBodyFor(t));
  }
  if (needsIndex) {
    // An index outside the array is a refusal with one sentence and exit 1, not
    // a panic (docs/ESIR-v0.2.md §1.33, src/array-bounds.mjs). The wording comes
    // from the shared module with `format!` placeholders, so the sentence has one
    // owner and this prelude only supplies the two values.
    const bounds = `eprintln!("${escString(indexBoundsMessage('{}', '{}'))}", i, a.len()); std::process::exit(1);`;
    const check = `    if i < 0 || i as usize >= a.len() { ${bounds} }`;
    lines.push('fn eig_index_get<T: Clone>(a: &[T], i: i64) -> T {');
    lines.push(check);
    lines.push('    a[i as usize].clone()');
    lines.push('}');
    lines.push('fn eig_index_set<T: Clone>(a: &mut [T], i: i64, v: T) {');
    lines.push(check);
    lines.push('    a[i as usize] = v;');
    lines.push('}');
    lines.push('fn eig_index_ref<T>(a: &mut [T], i: i64) -> &mut T {');
    lines.push(check);
    lines.push('    &mut a[i as usize]');
    lines.push('}');
  }
  lines.push('');

  // ---- ordering + JSON helpers (shared by searches and main) ----
  if (searches.length > 0) {
    // Per-objective comparison in "better first" orientation: Less iff a
    // ranks before b for this direction. NaN is worse than every number in
    // EITHER direction (Greater / Less respectively), mirroring
    // cmpObjectiveValue in src/solver.mjs so both engines rank non-finite
    // objective values identically.
    lines.push('fn eig_cmp(a: f64, b: f64, maximize: bool) -> std::cmp::Ordering {');
    lines.push('    match (a.is_nan(), b.is_nan()) {');
    lines.push('        (true, true) => std::cmp::Ordering::Equal,');
    lines.push('        (true, false) => std::cmp::Ordering::Greater,');
    lines.push('        (false, true) => std::cmp::Ordering::Less,');
    lines.push('        (false, false) => {');
    lines.push('            let ord = a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal);');
    lines.push('            if maximize { ord.reverse() } else { ord }');
    lines.push('        }');
    lines.push('    }');
    lines.push('}');
    // `Number::toString`, which is the rule `JSON.stringify` uses
    // (docs/ESIR-v0.2.md §1.28): positional between 1e-6 and 1e21, exponent
    // notation outside it, no trailing `.0` on an integral value, `e+N` with
    // the sign. Rust's `{}` is positional everywhere, its `{:?}` leaves the
    // `.0` on and switches magnitude at other points, and neither matches
    // the interpreter's record — so the record number text is this function
    // and not a `format!` argument.
    lines.push('fn eig_num_text(v: f64) -> String {');
    lines.push('    if v == 0.0 { return "0".to_string(); }');
    lines.push('    if !v.is_finite() { return if v.is_nan() { "NaN".to_string() } else if v > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() }; }');
    lines.push('    let sci = format!("{:e}", v);');
    lines.push('    let (mant, exp) = match sci.split_once(\'e\') { Some((m, e)) => (m.to_string(), e.parse::<i32>().unwrap()), None => (sci, 0) };');
    lines.push('    let neg = mant.starts_with(\'-\');');
    lines.push('    let digits: String = mant.chars().filter(|c| c.is_ascii_digit()).collect();');
    lines.push('    let out = if exp >= -6 && exp <= 20 {');
    lines.push('        if exp < 0 {');
    lines.push('            let mut s = String::from("0.");');
    lines.push('            for _ in 0..(-exp - 1) { s.push(\'0\'); }');
    lines.push('            s.push_str(&digits);');
    lines.push('            s');
    lines.push('        } else if (exp as usize) + 1 >= digits.len() {');
    lines.push('            let mut s = digits.clone();');
    lines.push('            for _ in 0..((exp as usize) + 1 - digits.len()) { s.push(\'0\'); }');
    lines.push('            s');
    lines.push('        } else {');
    lines.push('            let cut = (exp as usize) + 1;');
    lines.push('            format!("{}.{}", &digits[..cut], &digits[cut..])');
    lines.push('        }');
    lines.push('    } else if digits.len() == 1 {');
    lines.push('        format!("{}e{}{}", digits, if exp < 0 { "-" } else { "+" }, exp.abs())');
    lines.push('    } else {');
    lines.push('        format!("{}.{}e{}{}", &digits[..1], &digits[1..], if exp < 0 { "-" } else { "+" }, exp.abs())');
    lines.push('    };');
    lines.push('    if neg { format!("-{}", out) } else { out }');
    lines.push('}');
    // JSON numbers are that text, with the one difference JSON needs: a
    // non-finite value is `null` rather than `NaN`/`Infinity`, because a record
    // is read by a JSON parser and `null` is how the interpreter's
    // `JSON.stringify` writes one. `-0` prints `0` because `eig_num_text` folds
    // it (and `JSON.stringify(-0)` is `"0"`).
    lines.push('fn eig_json_f64(v: f64) -> String { if v.is_finite() { eig_num_text(v) } else { "null".to_string() } }');
  // A message can quote a configuration (`{"x":0}`), so the error record has
  // to escape it: an unescaped one produced a record no JSON parser could read.
  lines.push('fn eig_json_escape(s: &str) -> String {');
  lines.push('    let mut out = String::new();');
  lines.push('    for c in s.chars() {');
  lines.push('        match c {');
  lines.push('            \'"\' => out.push_str("\\\\\\""),');
  lines.push('            \'\\\\\' => out.push_str("\\\\\\\\"),');
  lines.push('            \'\\n\' => out.push_str("\\\\n"),');
  lines.push('            \'\\r\' => out.push_str("\\\\r"),');
  lines.push('            \'\\t\' => out.push_str("\\\\t"),');
  lines.push('            _ => out.push(c),');
  lines.push('        }');
  lines.push('    }');
  lines.push('    out');
  lines.push('}');

    lines.push('');
  }

  // ---- searches ----
  // The subsampling helpers are emitted once, only when some search asks for
  // them, so a program that never subsamples carries no dead code.
  if (searches.some((d) => d.strategy === 'subsample')) {
    for (const line of subsampleHelpers()) lines.push(line);
  }
  // Interval arithmetic and the branch-and-bound machinery, emitted only for
  // programs that certify (docs/ESIR-v0.2.md §1.13).
  if (searches.some((d) => d.strategy === 'certify')) {
    for (const line of certifyPrelude(needsFdlibm)) lines.push(line);
    for (const line of certifyHc4Prelude()) lines.push(line);
    for (const line of certifyHelpers()) lines.push(line);
    lines.push('');
  }
  // The search signature carries an `Option<EigCert>` for every strategy (a
  // sampler simply has none), so the type is always declared.
  for (const line of certifyStruct()) lines.push(line);
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    if (!space) throw new Error(`codegen: unknown space '${decl.space}'`);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const objectives = decl.objectives;
    const cachePlan = activeNativeReusePlan(decl, space);
    const candidateType = cachePlan
      ? `(${structName}, [f64; ${objectives.length}], Vec<(Vec<bool>, bool)>)`
      : `(${structName}, [f64; ${objectives.length}])`;
    const objName = (o, j) => objectives[j].name;
    const dimNames = new Set(space.dimensions.map((d) => d.name));
    decl.constraints.forEach((cname) => {
      const c = constraints.get(cname);
      if (!c) throw new Error(`codegen: unknown constraint '${cname}'`);
      for (const e of c.cfgReads) {
        if (!dimNames.has(e)) {
          throw new Error(`codegen: constraint '${cname}' reads cfg.${e}, which is not a dimension of space '${space.name}'`);
        }
      }
    });

    const profParam = decl.profile ? `, profile: &${profileStruct(decl.profile)}` : '';
    const profType = decl.profile ? `, &${profileStruct(decl.profile)}` : '';
    const profArg = decl.profile ? ', &profile' : '';
    [...new Set(decl.constraints)].forEach((cname) => {
      const c = constraints.get(cname);
      // One function per *check*, not per constraint: the interpreter's evidence
      // record lists each check with its own result, and the native record must
      // be the same record, or the engines agree on the chosen configuration
      // while disagreeing on evidence (found by tests/differential.test.mjs).
      c.predicates.forEach((e, k) => {
        lines.push(`fn eig_check_${idx}_${escIdent(cname)}_${k}(cfg: &${structName}${profParam}) -> bool { ${expr(e)} }`);
      });
      const conj = c.predicates.length > 0
        ? c.predicates.map((_, k) => `eig_check_${idx}_${escIdent(cname)}_${k}(cfg${profArg})`).join(' && ')
        : 'true';
      lines.push(`fn eig_constraint_${idx}_${escIdent(cname)}(cfg: &${structName}${profParam}) -> bool { ${conj} }`);
    });
    objectives.forEach((o, j) => {
      lines.push(`fn eig_objective_${idx}_${j}(cfg: &${structName}${profParam}) -> f64 { (${expr(o.expr)}) as f64 }`);
    });
    if (decl.strategy === 'certify') {
      // Branch and bound over enclosures: a whole search algorithm, emitted in
      // place of the sampler path rather than bolted onto it.
      for (const line of certifyRecordJson(idx, objName(objectives[0], 0), objectives[0].direction)) lines.push(line);
      emitCertifySearch({
        lines,
        idx,
        decl,
        space,
        structName,
        profileStructName: decl.profile ? profileStruct(decl.profile) : null,
        profileDeclared: Boolean(decl.profile),
        objectives,
        constraints,
      });
      return;
    }
    if (cachePlan) {
      for (let ci = 0; ci < cachePlan.length; ci++) {
        const plan = cachePlan[ci];
        if (!plan.cacheable) continue;
        lines.push(`fn eig_project_${idx}_${ci}(g: &EigGrid_${escIdent(space.name)}, i: usize) -> usize {`);
        if (plan.readDims.length === 0) {
          lines.push('    0usize');
        } else {
          lines.push('    let mut key = 0usize;');
          lines.push('    let mut projected_stride = 1usize;');
          for (const d of [...plan.readDims].reverse()) {
            const dim = space.dimensions[d];
            const field = escIdent(dim.name);
            const following = space.dimensions.slice(d + 1)
              .map((other) => `g.${escIdent(other.name)}.len()`).join(' * ') || '1';
            lines.push(`    let picked = (i / (${following})) % g.${field}.len();`);
            lines.push('    key += picked * projected_stride;');
            lines.push(`    projected_stride *= g.${field}.len();`);
          }
          lines.push('    key');
        }
        lines.push('}');
      }
      lines.push(`thread_local! { static EIG_REUSE_${idx}: std::cell::RefCell<Vec<(usize, usize)>> = std::cell::RefCell::new(Vec::new()); }`);
      lines.push(`fn eig_reuse_stats_${idx}() -> Vec<(usize, usize)> { EIG_REUSE_${idx}.with(|s| s.borrow().clone()) }`);
      lines.push(`fn eig_reuse_record_${idx}(ci: usize, hit: bool) {`);
      lines.push(`    EIG_REUSE_${idx}.with(|s| { let mut stats = s.borrow_mut(); if hit { stats[ci].0 += 1; } else { stats[ci].1 += 1; } });`);
      lines.push('}');
    }
    // `total` is an Option because a certified search has no grid to count;
    // `certified` carries the branch-and-bound report when there is one.
    lines.push(`fn eig_search_${idx}() -> (Option<usize>, usize, usize, Vec<${candidateType}>, Option<String>, Option<EigCert>) {`);
    const hasLayout = space.dimensions.some((d) => d.type && d.type.layout);
    lines.push(`    let grid = eig_grid_${escIdent(space.name)}();`);
    lines.push(`    let total = eig_grid_len_${escIdent(space.name)}(&grid);`);
    const strat = { name: decl.strategy, k: decl.sampleBudget };
    const idxBinding = measurePerConfig ? 'let mut idx' : 'let idx';
    if (strat.name === 'subsample') {
      lines.push(`    ${idxBinding}: Vec<usize> = eig_subsample_indices(total, ${strat.k});`);
    } else {
      lines.push(`    ${idxBinding}: Vec<usize> = (0..total).collect();`);
    }
    if (measurePerConfig) {
      // Keep the original sampled position alongside each rotated index. The
      // probe may rotate evaluation order to balance warm-up effects, but the
      // evidence vector is restored to this order before reduction below.
      // Rotating by `total` is wrong for subsample: idx has only k entries.
      // A budget or an observable search expression also makes evaluation
      // order observable, so leave it intact.
      lines.push('    let mut order: Vec<usize> = (0..idx.len()).collect();');
      if (!budget && !searchIsObservable(decl)) {
        lines.push('    let __es_rotation = std::env::var("EIG_CALIBRATION_ROUND").ok().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);');
        lines.push('    let __es_rotation = if idx.is_empty() { 0 } else { __es_rotation % idx.len() };');
        lines.push('    idx.rotate_left(__es_rotation);');
        lines.push('    order.rotate_left(__es_rotation);');
      }
    }
    if (hasLayout) lines.push(`    let aos_grid = eig_grid_aos_${escIdent(space.name)}(&grid, &idx);`);
    lines.push(`    let considered = idx.len();`);
    if (hasLayout) lines.push(`    eig_layout_witness_${escIdent(space.name)}(&grid, &aos_grid, &idx);`);
    if (decl.profile) lines.push(`    let profile = eig_profile_${escIdent(decl.profile)}();`);
    if (cachePlan) {
      lines.push(`    EIG_REUSE_${idx}.with(|s| *s.borrow_mut() = vec![(0usize, 0usize); ${cachePlan.length}]);`);
      for (let ci = 0; ci < cachePlan.length; ci++) {
        if (!cachePlan[ci].cacheable) continue;
        lines.push(`    let mut __es_cache_${idx}_${ci}: std::collections::HashMap<usize, Vec<bool>> = std::collections::HashMap::new();`);
      }
    }
    if (measurePerConfig) {
      // Key by the original sampled position, not by the rotated evaluation
      // position. into_values() below restores ordinary result order, including
      // subsample's non-enumeration draw order and stable tie breaking.
      lines.push(`    let mut scored: std::collections::BTreeMap<usize, ${candidateType}> = std::collections::BTreeMap::new();`);
      // Calibration-only instrumentation: one buffered record per admissible
      // configuration. The clock surrounds decoding, constraint checks and
      // objective evaluation, but excludes this vector push and all output.
      lines.push('    let mut timing_samples: Vec<(usize, u128)> = Vec::new();');
    } else {
      lines.push(`    let mut scored: Vec<${candidateType}> = Vec::new();`);
    }
    lines.push(hasLayout || measurePerConfig
      ? '    for (position, &cfgi) in idx.iter().enumerate() {'
      : '    for &cfgi in idx.iter() {');
    if (budget) {
      // Before the configuration is read, exactly where the interpreter counts.
      lines.push('        let __es_used = eig_budget_take();');
      lines.push(`        if __es_used > ${budget.limit}u64 {`);
      lines.push('            return (Some(total), considered, scored.len(), Vec::new(), Some(eig_budget_message(__es_used)), None);');
      lines.push('        }');
    }
    if (measurePerConfig && memoDecls.length > 0) lines.push('        eig_reset_memo_caches();');
    if (measurePerConfig) lines.push('        let __es_sample_start = std::time::Instant::now();');
    const gridArgs = hasLayout ? '&grid, &aos_grid, cfgi, position' : '&grid, cfgi';
    lines.push(`        let cfg0 = &eig_grid_at_${escIdent(space.name)}(${gridArgs});`);
    if (cachePlan) {
      lines.push('        let mut __es_candidate_evidence: Vec<(Vec<bool>, bool)> = Vec::new();');
      const nativePlanByName = new Map(cachePlan.map((plan, planCi) => [plan.name, { plan, planCi }]));
      decl.constraints.forEach((constraintName) => {
        const { plan, planCi: ci } = nativePlanByName.get(constraintName);
        const cname = escIdent(plan.name);
        const predicates = plan.constraint.predicates;
        if (!plan.cacheable) {
          lines.push(`        if !eig_constraint_${idx}_${escIdent(constraintName)}(cfg0${profArg}) { continue; }`);
          lines.push('        __es_candidate_evidence.push((Vec::new(), false));');
          return;
        }
        lines.push(`        let __es_key_${ci} = eig_project_${idx}_${ci}(&grid, cfgi);`);
        lines.push(`        let (__es_checks_${ci}, __es_reused_${ci}) = match __es_cache_${idx}_${ci}.get(&__es_key_${ci}) {`);
        lines.push(`            Some(checks) => { eig_reuse_record_${idx}(${ci}, true); ((*checks).clone(), true) }`);
        lines.push('            None => {');
        lines.push(`                eig_reuse_record_${idx}(${ci}, false);`);
        lines.push('                let mut checks = Vec::new();');
        lines.push(`                let __es_predicates_${ci}: [fn(&${structName}${profType}) -> bool; ${predicates.length}] = [${predicates.map((_, k) => `eig_check_${idx}_${cname}_${k}`).join(', ')}];`);
        lines.push(`                for __es_predicate_${ci} in __es_predicates_${ci} {`);
        lines.push(`                    let value = __es_predicate_${ci}(cfg0${profArg});`);
        lines.push('                    checks.push(value);');
        lines.push('                    if !value { break; }');
        lines.push('                }');
        lines.push(`                __es_cache_${idx}_${ci}.insert(__es_key_${ci}, checks.clone());`);
        lines.push('                (checks, false)');
        lines.push('            }');
        lines.push('        };');
        lines.push(`        let __es_all_${ci} = __es_checks_${ci}.iter().all(|b| *b);`);
        lines.push(`        __es_candidate_evidence.push((__es_checks_${ci}, __es_reused_${ci}));`);
        lines.push(`        if !__es_all_${ci} { continue; }`);
      });
    } else {
      for (const cname of decl.constraints) {
        // Rejected configurations do not produce a candidate sample. Keep the
        // same short-circuit and continue path as the ordinary generator.
        lines.push(`        if !eig_constraint_${idx}_${escIdent(cname)}(cfg0${profArg}) { continue; }`);
      }
    }
    lines.push(`        let values = [${objectives.map((o, j) => `eig_objective_${idx}_${j}(cfg0${profArg})`).join(', ')}];`);
    // Non-finite objectives are refused, not ranked. The message matches the
    // interpreter's byte for byte (src/solver.mjs) so parity is checkable.
    if (objectives.length > 0) {
      const objNames = objectives.map((o, j) => objName(o, j));
      lines.push(`        for (j, v) in values.iter().enumerate() {`);
      lines.push(`            if !v.is_finite() {`);
      lines.push(`                let names: [&str; ${objNames.length}] = [${objNames.map((n) => `"${escString(n)}"`).join(', ')}];`);
      lines.push(`                return (Some(total), considered, scored.len(), Vec::new(), Some(format!("non-finite objective value for objective '{}' at configuration index {}; search refused", names[j], cfgi)), None);`);
      lines.push(`            }`);
      lines.push(`        }`);
    }
    if (measurePerConfig) lines.push('        timing_samples.push((cfgi, __es_sample_start.elapsed().as_nanos()));');
    if (measurePerConfig) {
      lines.push(`        scored.insert(order[position], (cfg0.clone(), values${cachePlan ? ', __es_candidate_evidence' : ''}));`);
    } else {
      lines.push(`        scored.push((cfg0.clone(), values${cachePlan ? ', __es_candidate_evidence' : ''}));`);
    }
    lines.push(`    }`);
    if (measurePerConfig) {
      // Print after the search has finished so formatting and stdout latency
      // never contribute to any candidate's sample. Rejected configurations
      // have no sample; the driver joins these indices to the admissible set.
      lines.push('    for (cfgi, elapsed_ns) in timing_samples {');
      lines.push(`        println!("EIG_TIMING {} {} {}", ${idx}, cfgi, elapsed_ns);`);
      lines.push('    }');
      lines.push(`    let mut scored: Vec<${candidateType}> = scored.into_values().collect();`);
    }
    lines.push(`    let admissible = scored.len();`);
    if (decl.mode === 'one') {
      if (objectives.length > 0) {
        const cmp1 = objectives[0].direction === 'maximize' ? 'eig_cmp(a.1[0], b.1[0], true)' : 'eig_cmp(a.1[0], b.1[0], false)';
        lines.push(`    scored.sort_by(|a, b| ${cmp1});`);
      }
      lines.push(`    scored.truncate(1);`);
    } else if (decl.mode === 'pareto' && objectives.length > 0) {
      const ve = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.direction === 'maximize'}) != std::cmp::Ordering::Greater`).join(' && ');
      const strict = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.direction === 'maximize'}) == std::cmp::Ordering::Less`).join(' || ');
      lines.push(`    let mut front: Vec<${candidateType}> = Vec::new();`);
      lines.push(`    for c in &scored {`);
      lines.push(`        let dominated = scored.iter().any(|o| (${ve}) && (${strict}));`);
      lines.push(`        if !dominated { front.push(c.clone()); }`);
      lines.push(`    }`);
      lines.push(`    front.sort_by(|a, b| {`);
      lines.push(`        let mut ord = std::cmp::Ordering::Equal;`);
      objectives.forEach((o, j) => {
        const cmp = `eig_cmp(a.1[${j}], b.1[${j}], ${o.direction === 'maximize'})`;
        lines.push(`        if ord == std::cmp::Ordering::Equal { ord = ${cmp}; }`);
      });
      lines.push(`        ord`);
      lines.push(`    });`);
      lines.push(`    scored = front;`);
    }
    if (decl.limit !== null && decl.limit !== undefined) {
      lines.push(`    scored.truncate(${decl.limit}usize);`);
    }
    lines.push(`    (Some(total), considered, admissible, scored, None, None)`);
    lines.push('}');
    lines.push('');
  });

  // ---- main ----
  lines.push('fn main() {');
  // Seeding happens when the store is first touched; touch every store here so
  // a program that declares one but never replays it still writes and verifies
  // its log, which is what the interpreter does at binding time.
  for (const st of stores) {
    lines.push(`    ${`EIG_STORE_${st.name}`}.with(|s| { let _ = s.borrow().lines.len(); });`);
  }
  // The interpreter's order: stores bound, scopes run in source order, then
  // `main` (src/program.mjs steps 1–4). A scope's body is emitted as a function
  // so its bindings cannot reach `main`.
  for (const scope of module.scopes || []) lines.push(`    eig_scope_${escIdent(scope.name)}();`);
  const hasUserMain = transforms.some((t) => t.name === 'main');
  if (hasUserMain) lines.push('    eig_user_main();');
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const irSearch = ir.module.searches[idx];
    const cachePlan = activeNativeReusePlan(decl, space);
    lines.push(`    {`);
    // `certified` is bound only where it is used: a sampler has none, and an
    // unused binding in generated code is a warning the project does not ship.
    lines.push(`        let (total, considered, admissible, result, search_error${decl.strategy === 'certify' && evidenceMode !== 'none' ? ', certified' : ', _certified'}) = eig_search_${idx}();`);
    if (decl.profile && evidenceMode !== 'none') lines.push(`        let profile = eig_profile_${escIdent(decl.profile)}();`);
    // A refused search emits one JSON record carrying the error and exits
    // nonzero: no winner is reported for a selection that cannot be ranked.
    // The message contains only identifier characters, spaces, digits, ';'
    // and single quotes (built by codegen above), so it needs no JSON
    // escaping; keeping it interpolation-only avoids a fragile replace chain.
    lines.push(`        if let Some(e) = search_error {`);
    lines.push(`            println!("{{\\\"space\\\":\\\"${escString(decl.space)}\\\",\\\"profile\\\":${decl.profile ? `\\\"${escString(decl.profile)}\\\"` : 'null'},\\\"mode\\\":\\\"${escString(decl.mode)}\\\",\\\"resolution\\\":${resolution},\\\"error\\\":\\\"{}\\\"}}", eig_json_escape(&e));`);
    if (evidenceMode === 'none') {
      lines[lines.length - 1] = '            std::hint::black_box(&e);';
    } else if (evidenceMode === 'on-request') {
      lines[lines.length - 1] = `            if std::env::var_os("EIGENSTATE_EVIDENCE").is_some() { ${lines[lines.length - 1].trim()} }`;
    }
    lines.push(`            std::process::exit(1);`);
    lines.push(`        }`);
    const jsStart = lines.length;
    lines.push(`        let mut js = String::new();`);
    lines.push(`        js.push_str("{\\"space\\":\\"${escString(decl.space)}\\",\\"profile\\":${decl.profile ? `\\"${escString(decl.profile)}\\"` : 'null'},\\"mode\\":\\"${escString(decl.mode)}\\",\\"resolution\\":${resolution},\\"total\\":");`);
    // A certified search has no grid total: it partitioned a continuum, so the
    // record says `null` there rather than inventing a sample count.
    lines.push(`        match total { Some(t) => js.push_str(&t.to_string()), None => js.push_str("null") }`);
    lines.push(`        js.push_str(",\\"considered\\":");`);
    lines.push(`        js.push_str(&considered.to_string());`);
    lines.push(`        js.push_str(",\\"admissible\\":");`);
    lines.push(`        js.push_str(&admissible.to_string());`);
    lines.push(`        js.push_str(",\\"returned\\":");`);
    lines.push(`        js.push_str(&result.len().to_string());`);
    if (cachePlan) {
      lines.push(`        let __es_reuse_stats = eig_reuse_stats_${idx}();`);
      lines.push(`        js.push_str(",\\"reuse\\":");`);
      lines.push(`        js.push_str(&eig_reuse_json(true, &[${cachePlan.map((plan) => `"${escString(plan.name)}"`).join(', ')}], &__es_reuse_stats));`);
    } else {
      lines.push(`        js.push_str(",\\"reuse\\":{\\"enabled\\":false,\\"hits\\":0,\\"misses\\":0,\\"evaluations\\":0,\\"constraints\\":{}}");`);
    }
    // Evidence metadata mirroring the interpreter report (ESIR v0.2-§9):
    // the strategy and what it guarantees, the declared cost model and its
    // calibration, and the provenance of this run. Built as JSON here and
    // injected as one escaped literal so no hand-written escaping can drift.
    // The declared cost model exactly as the interpreter's evidence record
    // carries it, calibration provenance included (I5); one helper so the
    // grid and certified metadata blocks cannot drift apart.
    const costModelOf = (srch) => (srch.objectives.length > 0 && srch.objectives[0].costModel
      ? {
        name: srch.objectives[0].costModel,
        unit: srch.objectives[0].unit,
        calibration: srch.objectives[0].calibration,
        ...(srch.objectives[0].calibration !== 'none' ? {
          measuredOn: srch.objectives[0].measuredOn,
          method: srch.objectives[0].method,
          samples: srch.objectives[0].samples,
          uncertainty: srch.objectives[0].uncertainty,
        } : {}),
      }
      : null);
    const metaJson = JSON.stringify({
      strategy: irSearch.strategy,
      guarantee: irSearch.guarantee,
      sample: irSearch.strategy === 'subsample' ? { k: irSearch.sampleBudget } : null,
      cost_model: costModelOf(irSearch),
      provenance: {
        backend: 'native',
        esir: ESIR_VERSION,
        resolution,
        profile: decl.profile || null,
        source: options.source || null,
      },
      // Declaration lineage is a property of the source, so the IR carries it
      // and the binary bakes it into the record: the native backend needs no
      // digest implementation, and the interpreter's record is the same block
      // (the differential suite compares it with the rest of the evidence).
      lineage: evidenceLineage(decl.lineage, { resolution }),
    }).slice(1, -1); // drop the outer braces: the record already has one open
    // The part of the metadata that does not depend on the run. A certified
    // search pushes its strategy/guarantee/sample block from the certificate
    // (the guarantee follows from the status the search proved), then this.
    const metaJsonTail = JSON.stringify({
      cost_model: costModelOf(irSearch),
      provenance: {
        backend: 'native',
        esir: ESIR_VERSION,
        resolution,
        profile: decl.profile || null,
        source: options.source || null,
      },
      lineage: evidenceLineage(decl.lineage, { resolution }),
    }).slice(1, -1);
    if (decl.strategy === 'certify') {
      // The strategy, guarantee and sample size of a certified run are decided
      // by the *result* (a budget-limited run proves a gap, not optimality), so
      // this block is assembled at run time from the certificate.
      lines.push(`        js.push_str(&eig_cert_json_${idx}(certified.as_ref().unwrap()));`);
      lines.push(`        js.push(',');`);
      lines.push(`        js.push_str("${escString(metaJsonTail)}");`);
    } else {
      lines.push(`        js.push(',');`);
      lines.push(`        js.push_str("${escString(metaJson)}");`);
    }
    lines.push(`        js.push_str(",\\"eigenstates\\":[");`);
    lines.push(cachePlan
      ? '        for (i, (cfg, values, candidate_evidence)) in result.iter().enumerate() {'
      : '        for (i, (cfg, values)) in result.iter().enumerate() {');
    lines.push(`            if i > 0 { js.push(','); }`);
    lines.push(`            js.push_str("{\\"config\\":{");`);
    space.dimensions.forEach((dim, di) => {
      if (di > 0) lines.push(`            js.push(',');`);
      const access = `cfg.${escIdent(dim.name)}`;
      if (dim.type.base === 'enum') {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":\\""); js.push_str(${access}); js.push('"');`);
      } else if (dim.type.base === 'real') {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":"); js.push_str(&eig_json_f64(${access}));`);
      } else {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":"); js.push_str(&${access}.to_string());`);
      }
    });
    const objectives = decl.objectives;
    const objName = (o, j) => objectives[j].name;
    lines.push(`            js.push_str("},\\"objective\\":");`);
    lines.push(`            js.push_str(&eig_json_f64(values.first().copied().unwrap_or(0.0)));`);
    lines.push(`            js.push_str(",\\"objectives\\":{");`);
    objectives.forEach((o, j) => {
      if (j > 0) lines.push(`            js.push(',');`);
      lines.push(`            js.push_str("\\"${escString(objName(o, j))}\\":");`);
      lines.push(`            js.push_str(&eig_json_f64(values[${j}]));`);
    });
    lines.push(`            js.push_str("},\\"constraint_results\\":[");`);
    const nativeEvidencePlanByName = new Map((cachePlan || []).map((plan, planCi) => [plan.name, { plan, planCi }]));
    decl.constraints.forEach((cname, ci) => {
      const c = constraints.get(cname);
      const callArg = decl.profile ? ', &profile' : '';
      const planEntry = nativeEvidencePlanByName.get(cname);
      const cached = Boolean(planEntry?.plan.cacheable);
      let arr;
      let reused;
      if (cached) {
        lines.push(`            let __es_checks_ref_${ci} = &candidate_evidence[${ci}].0;`);
        lines.push(`            let __es_reused_${ci} = candidate_evidence[${ci}].1;`);
        arr = `__es_checks_ref_${ci}`;
        reused = `__es_reused_${ci}`;
      } else {
        // Uncached evidence retains the original behavior: evaluate every
        // check once for the returned candidate, never calling the conjunction
        // as well (which would duplicate memo/effect behavior).
        arr = `eig_ck_${idx}_${ci}`;
        reused = 'false';
        const calls = c.predicates.map((_, k) => `eig_check_${idx}_${escIdent(cname)}_${k}(cfg${callArg})`);
        lines.push(`            let ${arr}: [bool; ${Math.max(1, calls.length)}] = [${calls.length ? calls.join(', ') : 'true'}];`);
      }
      if (ci > 0) lines.push(`            js.push(',');`);
      const head = `{"constraint":${JSON.stringify(cname)},"origin":${JSON.stringify(c.origin || 'constraint')},"checks":[`;
      lines.push(`            js.push_str("${escString(head)}");`);
      c.predicates.forEach((e, k) => {
        if (k > 0) lines.push(`            js.push(',');`);
        const checkHead = `{"check":${JSON.stringify(e.text)},"satisfied":`;
        lines.push(`            js.push_str("${escString(checkHead)}"); js.push_str(&${arr}[${k}].to_string()); js.push('}');`);
      });
      lines.push(`            js.push_str("],\\"allSatisfied\\":");`);
      lines.push(`            js.push_str(&${arr}.iter().all(|b| *b).to_string());`);
      lines.push(`            js.push_str(",\\"reused\\":");`);
      lines.push(`            js.push_str(&${reused}.to_string());`);
      lines.push(`            js.push_str(",\\"evidenceKind\\":\\"runtime_check\\"}");`);
    });
    // Epistemic classification (ESIR v0.2): a constraint predicate that
    // returned true here is a runtime result for this run, never a proof.
    const classFragment = ',"classification":' + JSON.stringify(
      Object.fromEntries(decl.constraints.map((n) => [n, 'runtime_check'])));
    lines.push(`            js.push_str("]${escString(classFragment)}}");`);
    lines.push(`        }`);
    lines.push(`        js.push_str("]}");`);
    lines.push(`        println!("{}", js);`);
    const jsEnd = lines.length;
    if (evidenceMode === 'none') {
      lines.splice(jsStart, jsEnd - jsStart, '        std::hint::black_box(result.len());');
    } else if (evidenceMode === 'on-request') {
      for (let k = jsStart; k < jsEnd; k++) {
        if (lines[k].trim().length > 0) lines[k] = '    ' + lines[k];
      }
      lines.splice(jsEnd, 0, '        } else {', '            std::hint::black_box(result.len());', '        }');
      lines.splice(jsStart, 0, '        if std::env::var_os("EIGENSTATE_EVIDENCE").is_some() {');
    }
    lines.push(`    }`);
    void structName;
  });
  if (memoDecls.length > 0) lines.push('    eig_print_memo_stats();');
  if (charges > 0) {
    // On request only, like EIGENSTATE_EVIDENCE: the default binary output is
    // the program's own, unchanged by instrumentation.
    lines.push('    if std::env::var_os("EIG_THERMO").is_some() { eig_print_thermo_stats(); }');
    lines.splice(thermoAnchor, 0, ...thermoHelpers);
  }
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

// Seeded subsampling helper. The algorithm and the seed are shared with
// src/solver.mjs (Floyd's algorithm over a splitmix64 stream), because the two
// engines must choose the same k configurations or the evidence records differ.
function subsampleHelpers() {
  return [
    'fn eig_splitmix64(state: &mut u64) -> u64 {',
    '    *state = state.wrapping_add(0x9E3779B97F4A7C15);',
    '    let mut z = *state;',
    '    z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);',
    '    z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);',
    '    z ^ (z >> 31)',
    '}',
    '',
    'fn eig_subsample_indices(total: usize, k: usize) -> Vec<usize> {',
    '    if k == 0 || k >= total { return (0..total).collect(); }',
    '    let mut state: u64 = 0x9E3779B97F4A7C15;',
    '    let mut chosen: std::collections::BTreeSet<usize> = std::collections::BTreeSet::new();',
    '    for j in (total - k)..total {',
    '        let t = (eig_splitmix64(&mut state) % ((j + 1) as u64)) as usize;',
    '        chosen.insert(if chosen.contains(&t) { j } else { t });',
    '    }',
    '    chosen.into_iter().collect()',
    '}',
    '',
  ];
}

// Rust expression for one dimension's sample values, mirroring
// solver.mjs sampleDim at the same resolution.
//
// The dimension is an *IR* dimension: its type is a resolved type and its
// bounds are already folded numbers (the IR carries `bounds: [lo, hi]`), because
// a backend that has to re-fold a bounds expression is looking at the AST again.
function dimValues(dim, resolution) {
  // The sampling rule itself lives in src/codegen/sampling.mjs: the values are
  // computed once and this function only prints them as Rust. A second backend
  // prints the same values rather than restating the rule.
  const samples = dimSamples(dim, resolution);
  if (samples.kind === 'enum') {
    return `vec![${samples.values.map((v) => `"${escString(v)}"`).join(', ')}]`;
  }
  if (samples.kind === 'bool') return 'vec![false, true]';
  if (samples.kind === 'real') {
    const { lo, hi } = samples;
    return `(0..=${resolution}i64).map(|i| ${f64lit(lo)} + (${f64lit(hi)} - ${f64lit(lo)}) * (i as f64) / (${resolution}.0f64)).collect::<Vec<f64>>()`;
  }
  if (samples.kind === 'int') {
    return `vec![${samples.values.map((v) => `${v}i64`).join(', ')}]`;
  }
  throw new Error(`codegen: unsupported dimension type '${dim.type.base}' for '${dim.name}'`);
}

// ---------------------------------------------------------------------------
// Branch and bound: the interval prelude and the search it runs
// (docs/ESIR-v0.2.md §1.13, src/certify.mjs)
// ---------------------------------------------------------------------------
//
// `certify` was the one guarantee only the interpreter could produce: the
// emitted binary refused the strategy by name. That made the strongest claim in
// the language a property of the reference engine, which is exactly the
// asymmetry this project keeps closing (it is how `store` finally left
// `registered`). What follows is the same algorithm, spelled in Rust: the same
// box splittings, the same sample points, the same heap order, the same
// stopping rule — because two engines that prove *different* bounds and both
// call them proven are worse than one engine that proves anything.
//
// The enclosure is outward-rounded by one representable float per operation, as
// src/interval.mjs is. Both languages do IEEE-754 double arithmetic in the same
// order, so the numbers agree bit for bit; `tests/certified_parity.test.mjs`
// compares the whole record rather than a rounded summary.

/** Interval arithmetic, coordinates, three-valued logic, heap — emitted once. */
function certifyPrelude(needsFdlibm = false) {
  const L = [];
  L.push('#[derive(Clone, Copy, Debug)]');
  L.push('struct EigIv { lo: f64, hi: f64 }');
  L.push('impl EigIv {');
  L.push('    fn new(lo: f64, hi: f64) -> EigIv { if lo <= hi { EigIv { lo, hi } } else { EigIv { lo: hi, hi: lo } } }');
  L.push('    fn point(x: f64) -> EigIv { EigIv { lo: x, hi: x } }');
  L.push('    fn whole() -> EigIv { EigIv { lo: f64::NEG_INFINITY, hi: f64::INFINITY } }');
  L.push('}');
  L.push('fn eig_iv_add(a: EigIv, b: EigIv) -> EigIv { EigIv::new((a.lo + b.lo).next_down(), (a.hi + b.hi).next_up()) }');
  L.push('fn eig_iv_sub(a: EigIv, b: EigIv) -> EigIv { EigIv::new((a.lo - b.hi).next_down(), (a.hi - b.lo).next_up()) }');
  L.push('fn eig_iv_neg(a: EigIv) -> EigIv { EigIv::new(-a.hi, -a.lo) }');
  L.push('fn eig_iv_scale(a: EigIv, k: f64) -> EigIv {');
  L.push('    let p = a.lo * k; let q = a.hi * k;');
  L.push('    if p.is_nan() || q.is_nan() { return EigIv::whole(); }');
  L.push('    if k >= 0.0 { EigIv::new(p.next_down(), q.next_up()) } else { EigIv::new(q.next_down(), p.next_up()) }');
  L.push('}');
  L.push('fn eig_iv_mul(a: EigIv, b: EigIv) -> EigIv {');
  L.push('    let p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];');
  L.push('    let mut lo = f64::INFINITY; let mut hi = f64::NEG_INFINITY;');
  L.push('    for v in p.iter() { if v.is_nan() { return EigIv::whole(); } if *v < lo { lo = *v; } if *v > hi { hi = *v; } }');
  L.push('    EigIv::new(lo.next_down(), hi.next_up())');
  L.push('}');
  L.push('fn eig_iv_div(a: EigIv, b: EigIv) -> EigIv {');
  L.push('    if b.lo <= 0.0 && b.hi >= 0.0 { return EigIv::whole(); }');
  L.push('    let p = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];');
  L.push('    let mut lo = f64::INFINITY; let mut hi = f64::NEG_INFINITY;');
  L.push('    for v in p.iter() { if v.is_nan() { return EigIv::whole(); } if *v < lo { lo = *v; } if *v > hi { hi = *v; } }');
  L.push('    EigIv::new(lo.next_down(), hi.next_up())');
  L.push('}');
  L.push('fn eig_iv_abs(a: EigIv) -> EigIv {');
  L.push('    if a.lo >= 0.0 { return a; }');
  L.push('    if a.hi <= 0.0 { return eig_iv_neg(a); }');
  L.push('    EigIv::new(0.0, if -a.lo > a.hi { -a.lo } else { a.hi })');
  L.push('}');
  L.push('fn eig_iv_min(a: EigIv, b: EigIv) -> EigIv { EigIv::new(a.lo.min(b.lo), a.hi.min(b.hi)) }');
  L.push('fn eig_iv_max(a: EigIv, b: EigIv) -> EigIv { EigIv::new(a.lo.max(b.lo), a.hi.max(b.hi)) }');
  L.push('fn eig_iv_sqrt(a: EigIv) -> EigIv {');
  L.push('    if a.lo < 0.0 { return EigIv::whole(); }');
  L.push('    if a.hi < 0.0 { return EigIv::whole(); }');
  L.push('    EigIv::new(a.lo.sqrt().next_down(), a.hi.sqrt().next_up())');
  L.push('}');
  if (needsFdlibm) {
    // Keep these operations in the same order as src/interval.mjs.  In
    // particular, an uncertain phase containment widens to +/-1 instead of
    // risking the loss of an interior extremum at a rounded pi edge.
    L.push('fn eig_down_to(x: f64) -> f64 { if x == 0.0 || !x.is_finite() { x } else { x.next_down() } }');
    L.push('fn eig_up_to(x: f64) -> f64 { if x == 0.0 || !x.is_finite() { x } else { x.next_up() } }');
    L.push('fn eig_phase_contains(lo: f64, hi: f64, phase: f64, period: f64) -> bool {');
    L.push('    if !lo.is_finite() || !hi.is_finite() { return true; }');
    L.push('    let q_lo = (lo - phase) / period; let q_hi = (hi - phase) / period;');
    L.push('    let limit = 1125899906842624.0f64; // 2^50');
    L.push('    if !q_lo.is_finite() || !q_hi.is_finite() || q_lo.abs() > limit || q_hi.abs() > limit { return true; }');
    L.push('    let first = q_lo.floor() - 2.0; let last = q_hi.ceil() + 2.0;');
    L.push('    if last - first > 16.0 { return true; }');
    L.push('    let period_iv = EigIv::new(period.next_down(), period.next_up());');
    L.push('    let phase_iv = if phase == 0.0 { EigIv::point(0.0) } else { EigIv::new(phase.next_down(), phase.next_up()) };');
    L.push('    let mut k = first;');
    L.push('    while k <= last {');
    L.push('        let point = eig_iv_add(phase_iv, eig_iv_scale(period_iv, k));');
    L.push('        if !(point.hi < lo || point.lo > hi) { return true; }');
    L.push('        k += 1.0;');
    L.push('    }');
    L.push('    false');
    L.push('}');
    L.push('fn eig_iv_exp(a: EigIv) -> EigIv {');
    L.push('    if a.lo.is_nan() || a.hi.is_nan() { return EigIv::whole(); }');
    L.push('    EigIv::new(eig_down_to(eig_fdlibm::exp(a.lo)), eig_up_to(eig_fdlibm::exp(a.hi)))');
    L.push('}');
    L.push('fn eig_iv_log(a: EigIv) -> EigIv {');
    L.push('    if a.lo.is_nan() || a.hi.is_nan() || a.hi <= 0.0 { return EigIv::whole(); }');
    L.push('    let hi = eig_up_to(eig_fdlibm::log(a.hi));');
    L.push('    if a.lo <= 0.0 { return EigIv::new(f64::NEG_INFINITY, hi); }');
    L.push('    EigIv::new(eig_down_to(eig_fdlibm::log(a.lo)), hi)');
    L.push('}');
    L.push('fn eig_iv_sin(a: EigIv) -> EigIv {');
    L.push('    if a.lo.is_nan() || a.hi.is_nan() { return EigIv::whole(); }');
    L.push('    let two_pi = 2.0 * std::f64::consts::PI;');
    L.push('    if !a.lo.is_finite() || !a.hi.is_finite() || a.hi - a.lo >= two_pi { return EigIv::new(-1.0, 1.0); }');
    L.push('    let x = eig_fdlibm::sin(a.lo); let y = eig_fdlibm::sin(a.hi);');
    L.push('    let mut lo = x.min(y); let mut hi = x.max(y);');
    L.push('    if eig_phase_contains(a.lo, a.hi, std::f64::consts::PI / 2.0, two_pi) { hi = 1.0; }');
    L.push('    if eig_phase_contains(a.lo, a.hi, -std::f64::consts::PI / 2.0, two_pi) { lo = -1.0; }');
    L.push('    EigIv::new(eig_down_to(lo), eig_up_to(hi))');
    L.push('}');
    L.push('fn eig_iv_cos(a: EigIv) -> EigIv {');
    L.push('    if a.lo.is_nan() || a.hi.is_nan() { return EigIv::whole(); }');
    L.push('    let two_pi = 2.0 * std::f64::consts::PI;');
    L.push('    if !a.lo.is_finite() || !a.hi.is_finite() || a.hi - a.lo >= two_pi { return EigIv::new(-1.0, 1.0); }');
    L.push('    let x = eig_fdlibm::cos(a.lo); let y = eig_fdlibm::cos(a.hi);');
    L.push('    let mut lo = x.min(y); let mut hi = x.max(y);');
    L.push('    if eig_phase_contains(a.lo, a.hi, 0.0, two_pi) { hi = 1.0; }');
    L.push('    if eig_phase_contains(a.lo, a.hi, std::f64::consts::PI, two_pi) { lo = -1.0; }');
    L.push('    EigIv::new(eig_down_to(lo), eig_up_to(hi))');
    L.push('}');
  }
  // `x * x` is a square, not two independent factors: the dependency problem
  // costs pruning power (and a negative lower bound) exactly as it does in
  // src/certify.mjs, which has the same case.
  L.push('fn eig_iv_square(a: EigIv) -> EigIv {');
  L.push('    if a.lo <= 0.0 && a.hi >= 0.0 {');
  L.push('        let m = if a.lo * a.lo > a.hi * a.hi { a.lo * a.lo } else { a.hi * a.hi };');
  L.push('        return EigIv::new(0.0, m.next_up());');
  L.push('    }');
  L.push('    let al = a.lo.abs(); let ah = a.hi.abs();');
  L.push('    let lo = if al < ah { al } else { ah };');
  L.push('    let hi = if al > ah { al } else { ah };');
  L.push('    EigIv::new((lo * lo).next_down(), (hi * hi).next_up())');
  L.push('}');
  L.push('fn eig_iv_pow_int(a: EigIv, n: i64) -> EigIv {');
  L.push('    if n == 0 { return EigIv::point(1.0); }');
  L.push('    if n < 0 { return eig_iv_div(EigIv::point(1.0), eig_iv_pow_int(a, -n)); }');
  L.push('    let mut acc = EigIv::point(1.0);');
  L.push('    for _ in 0..n { acc = eig_iv_mul(acc, a); }');
  L.push('    if n % 2 == 0 && acc.lo < 0.0 { acc = EigIv::new(0.0, acc.hi); }');
  L.push('    acc');
  L.push('}');
  // Three-valued comparison over enclosures: 1 definitely true, 0 definitely
  // false, -1 undecided. Opcodes: 0 `<`, 1 `<=`, 2 `>`, 3 `>=`.
  L.push('fn eig_iv_cmp(a: EigIv, b: EigIv, op: i32) -> i8 {');
  L.push('    let lower_wins = op == 0 || op == 1;');
  L.push('    let strict = op == 0 || op == 2;');
  L.push('    if lower_wins {');
  L.push('        if if strict { a.hi < b.lo } else { a.hi <= b.lo } { return 1; }');
  L.push('    } else if if strict { a.lo > b.hi } else { a.lo >= b.hi } { return 1; }');
  L.push('    if lower_wins {');
  L.push('        if if strict { b.hi <= a.lo } else { b.hi < a.lo } { return 0; }');
  L.push('    } else if if strict { b.lo >= a.hi } else { b.lo > a.hi } { return 0; }');
  L.push('    -1');
  L.push('}');
  L.push('fn eig_iv_eq(a: EigIv, b: EigIv) -> i8 {');
  L.push('    if a.lo == a.hi && b.lo == b.hi { return if a.lo == b.lo { 1 } else { 0 }; }');
  L.push('    if !(a.lo <= b.hi && b.lo <= a.hi) { return 0; }');
  L.push('    -1');
  L.push('}');
  L.push('fn eig_tri_and(a: i8, b: i8) -> i8 { if a == 0 || b == 0 { 0 } else if a == 1 && b == 1 { 1 } else { -1 } }');
  L.push('fn eig_tri_or(a: i8, b: i8) -> i8 { if a == 1 || b == 1 { 1 } else if a == 0 && b == 0 { 0 } else { -1 } }');
  L.push('fn eig_tri_not(a: i8) -> i8 { if a < 0 { -1 } else if a == 1 { 0 } else { 1 } }');
  // A box coordinate: a real interval or an inclusive integer range. Enum
  // dimensions are refused by the backend before this point (no variant sets).
  L.push('#[derive(Clone, Copy, Debug)]');
  L.push('enum EigCoord { Real { lo: f64, hi: f64 }, Int { lo: i64, hi: i64 } }');
  L.push('fn eig_settled(c: EigCoord) -> bool {');
  L.push('    match c { EigCoord::Real { lo, hi } => lo == hi, EigCoord::Int { lo, hi } => lo == hi }');
  L.push('}');
  L.push('fn eig_coord_width(c: EigCoord) -> f64 {');
  L.push('    match c {');
  L.push('        EigCoord::Real { lo, hi } => if (hi - lo).is_finite() { hi - lo } else { f64::INFINITY },');
  L.push('        EigCoord::Int { lo, hi } => (hi - lo) as f64,');
  L.push('    }');
  L.push('}');
  L.push('fn eig_iv_coord(c: EigCoord) -> EigIv {');
  L.push('    match c {');
  L.push('        EigCoord::Real { lo, hi } => EigIv::new(lo, hi),');
  L.push('        EigCoord::Int { lo, hi } => EigIv::new(lo as f64, hi as f64),');
  L.push('    }');
  L.push('}');
  // Split along the widest unsettled coordinate, halving it (src/certify.mjs).
  L.push('fn eig_split_box(b: &Vec<EigCoord>) -> Option<(Vec<EigCoord>, Vec<EigCoord>)> {');
  L.push('    let mut best: i64 = -1; let mut best_width = 0.0f64;');
  L.push('    for (i, c) in b.iter().enumerate() {');
  L.push('        if eig_settled(*c) { continue; }');
  L.push('        let w = eig_coord_width(*c);');
  L.push('        if w > best_width { best_width = w; best = i as i64; }');
  L.push('    }');
  L.push('    if best < 0 { return None; }');
  L.push('    let idx = best as usize;');
  L.push('    match b[idx] {');
  L.push('        EigCoord::Real { lo, hi } => {');
  L.push('            let m = if lo.is_finite() && hi.is_finite() { lo + (hi - lo) / 2.0 } else { lo };');
  L.push('            if !(m > lo && m < hi) { return None; }');
  L.push('            let mut left = b.clone(); left[idx] = EigCoord::Real { lo, hi: m };');
  L.push('            let mut right = b.clone(); right[idx] = EigCoord::Real { lo: m, hi };');
  L.push('            Some((left, right))');
  L.push('        }');
  L.push('        EigCoord::Int { lo, hi } => {');
  L.push('            if hi - lo < 1 { return None; }');
  L.push('            let m = lo + (hi - lo) / 2;');
  L.push('            let mut left = b.clone(); left[idx] = EigCoord::Int { lo, hi: m };');
  L.push('            let mut right = b.clone(); right[idx] = EigCoord::Int { lo: m + 1, hi };');
  L.push('            Some((left, right))');
  L.push('        }');
  L.push('    }');
  L.push('}');
  // Halve one chosen dimension (the narrowing loop needs the other halves of a
  // named axis; `eig_split_box` picks the widest one itself).
  L.push('fn eig_split_at(b: &Vec<EigCoord>, i: usize) -> Option<(Vec<EigCoord>, Vec<EigCoord>)> {');
  L.push('    let c = *b.get(i)?;');
  L.push('    if eig_settled(c) { return None; }');
  L.push('    match c {');
  L.push('        EigCoord::Real { lo, hi } => {');
  L.push('            let m = if lo.is_finite() && hi.is_finite() { lo + (hi - lo) / 2.0 } else { lo };');
  L.push('            if !(m > lo && m < hi) { return None; }');
  L.push('            let mut left = b.clone(); left[i] = EigCoord::Real { lo, hi: m };');
  L.push('            let mut right = b.clone(); right[i] = EigCoord::Real { lo: m, hi };');
  L.push('            Some((left, right))');
  L.push('        }');
  L.push('        EigCoord::Int { lo, hi } => {');
  L.push('            if hi - lo < 1 { return None; }');
  L.push('            let m = lo + (hi - lo) / 2;');
  L.push('            let mut left = b.clone(); left[i] = EigCoord::Int { lo, hi: m };');
  L.push('            let mut right = b.clone(); right[i] = EigCoord::Int { lo: m + 1, hi };');
  L.push('            Some((left, right))');
  L.push('        }');
  L.push('    }');
  L.push('}');
  // `Math.round`: half **up**, not half away from zero. Rust's `f64::round` is
  // half-away-from-zero, which differs exactly on the values a split produces.
  L.push('fn eig_js_round(x: f64) -> f64 {');
  L.push('    if !x.is_finite() { return x; }');
  L.push('    let f = x.floor();');
  L.push('    if x - f >= 0.5 { f + 1.0 } else { f }');
  L.push('}');
  L.push('fn eig_axis_values(b: &Vec<EigCoord>, fracs: &Vec<f64>) -> Vec<f64> {');
  L.push('    let mut out = Vec::new();');
  L.push('    for i in 0..b.len() {');
  L.push('        let f = fracs[i];');
  L.push('        out.push(match b[i] {');
  L.push('            EigCoord::Real { lo, hi } => lo + (hi - lo) * f,');
  L.push('            EigCoord::Int { lo, hi } => eig_js_round(lo as f64 + ((hi - lo) as f64) * f),');
  L.push('        });');
  L.push('    }');
  L.push('    out');
  L.push('}');
  L.push('fn eig_push_sample(vals: Vec<f64>, out: &mut Vec<Vec<f64>>, seen: &mut Vec<Vec<f64>>, limit: usize) {');
  L.push('    if out.len() >= limit { return; }');
  L.push('    if seen.iter().any(|s| *s == vals) { return; }');
  L.push('    seen.push(vals.clone());');
  L.push('    out.push(vals);');
  L.push('}');
  // The same points the interpreter samples, in the same order: the midpoint,
  // both corners, then each axis at 0, 1, 0.25 and 0.75.
  L.push('fn eig_sample_values(b: &Vec<EigCoord>, limit: usize) -> Vec<Vec<f64>> {');
  L.push('    let d = b.len();');
  L.push('    let mut out: Vec<Vec<f64>> = Vec::new();');
  L.push('    let mut seen: Vec<Vec<f64>> = Vec::new();');
  L.push('    let mut start = vec![0.0f64; d];');
  L.push('    for v in start.iter_mut() { *v = 0.5; }');
  L.push('    eig_push_sample(eig_axis_values(b, &start), &mut out, &mut seen, limit);');
  L.push('    let zeros = vec![0.0f64; d];');
  L.push('    eig_push_sample(eig_axis_values(b, &zeros), &mut out, &mut seen, limit);');
  L.push('    let ones = vec![1.0f64; d];');
  L.push('    eig_push_sample(eig_axis_values(b, &ones), &mut out, &mut seen, limit);');
  L.push('    let fracs = [0.5f64, 0.0, 1.0, 0.25, 0.75];');
  L.push('    for i in 0..d {');
  L.push('        for f in fracs.iter() {');
  L.push('            let mut picked = vec![0.5f64; d];');
  L.push('            picked[i] = *f;');
  L.push('            eig_push_sample(eig_axis_values(b, &picked), &mut out, &mut seen, limit);');
  L.push('        }');
  L.push('    }');
  L.push('    out');
  L.push('}');
  // Best-first over box lower bounds: the same binary heap, with the same sift
  // rules, so ties pop in the same order the interpreter pops them.
  L.push('struct EigHeap { items: Vec<(f64, usize)> }');
  L.push('impl EigHeap {');
  L.push('    fn new() -> EigHeap { EigHeap { items: Vec::new() } }');
  L.push('    fn size(&self) -> usize { self.items.len() }');
  L.push('    fn peek_key(&self) -> f64 { self.items[0].0 }');
  L.push('    fn push(&mut self, key: f64, value: usize) {');
  L.push('        let a = &mut self.items;');
  L.push('        a.push((key, value));');
  L.push('        let mut i = a.len() - 1;');
  L.push('        while i > 0 {');
  L.push('            let p = (i - 1) >> 1;');
  L.push('            if a[p].0 <= a[i].0 { break; }');
  L.push('            a.swap(p, i);');
  L.push('            i = p;');
  L.push('        }');
  L.push('    }');
  L.push('    fn pop(&mut self) -> Option<(f64, usize)> {');
  L.push('        let a = &mut self.items;');
  L.push('        if a.is_empty() { return None; }');
  L.push('        let top = a[0];');
  L.push('        let last = a.pop().unwrap();');
  L.push('        if !a.is_empty() {');
  L.push('            a[0] = last;');
  L.push('            let mut i = 0usize;');
  L.push('            loop {');
  L.push('                let l = 2 * i + 1; let r = l + 1;');
  L.push('                let mut m = i;');
  L.push('                if l < a.len() && a[l].0 < a[m].0 { m = l; }');
  L.push('                if r < a.len() && a[r].0 < a[m].0 { m = r; }');
  L.push('                if m == i { break; }');
  L.push('                a.swap(i, m);');
  L.push('                i = m;');
  L.push('            }');
  L.push('        }');
  L.push('        Some(top)');
  L.push('    }');
  L.push('}');
  L.push('');
  return L;
}

/**
 * HC4-style inverse propagation, emitted once for certified searches.
 *
 * The neutral node tree is intentional: it keeps the Rust revision algorithm
 * independent of any one source expression's shape.  Only the small arithmetic
 * subset accepted by src/hc4.mjs is encoded; all other predicates stay on the
 * forward-only path.  Unknown/NaN enclosures mean "do not narrow", never
 * "infeasible".
 */
function certifyHc4Prelude() {
  const L = [];
  L.push('#[derive(Clone, Copy, Debug)]');
  L.push('enum EigHc4Node { Num(f64), Var(usize), Neg(usize), Square(usize), Add(usize, usize), Sub(usize, usize), Mul(usize, usize), Div(usize, usize) }');
  L.push('fn eig_hc4_valid(a: EigIv) -> bool { !a.lo.is_nan() && !a.hi.is_nan() && a.lo <= a.hi }');
  L.push('fn eig_hc4_eval(nodes: &[EigHc4Node], index: usize, b: &Vec<EigCoord>) -> EigIv {');
  L.push('    match nodes[index] {');
  L.push('        EigHc4Node::Num(v) => EigIv::point(v),');
  L.push('        EigHc4Node::Var(i) => eig_iv_coord(b[i]),');
  L.push('        EigHc4Node::Neg(a) => eig_iv_neg(eig_hc4_eval(nodes, a, b)),');
  L.push('        EigHc4Node::Square(a) => eig_iv_square(eig_hc4_eval(nodes, a, b)),');
  L.push('        EigHc4Node::Add(a, c) => eig_iv_add(eig_hc4_eval(nodes, a, b), eig_hc4_eval(nodes, c, b)),');
  L.push('        EigHc4Node::Sub(a, c) => eig_iv_sub(eig_hc4_eval(nodes, a, b), eig_hc4_eval(nodes, c, b)),');
  L.push('        EigHc4Node::Mul(a, c) => eig_iv_mul(eig_hc4_eval(nodes, a, b), eig_hc4_eval(nodes, c, b)),');
  L.push('        EigHc4Node::Div(a, c) => eig_iv_div(eig_hc4_eval(nodes, a, b), eig_hc4_eval(nodes, c, b)),');
  L.push('    }');
  L.push('}');
  L.push('fn eig_hc4_intersect(a: EigIv, b: EigIv) -> Option<EigIv> {');
  L.push('    if !eig_hc4_valid(a) || !eig_hc4_valid(b) { return None; }');
  L.push('    let lo = if a.lo > b.lo { a.lo } else { b.lo };');
  L.push('    let hi = if a.hi < b.hi { a.hi } else { b.hi };');
  L.push('    if lo <= hi { Some(EigIv::new(lo, hi)) } else { None }');
  L.push('}');
  L.push('fn eig_hc4_has_zero(a: EigIv) -> bool { a.lo <= 0.0 && a.hi >= 0.0 }');
  L.push('fn eig_hc4_coord_eq(a: EigCoord, b: EigCoord) -> bool {');
  L.push('    match (a, b) {');
  L.push('        (EigCoord::Real { lo: al, hi: ah }, EigCoord::Real { lo: bl, hi: bh }) => al == bl && ah == bh,');
  L.push('        (EigCoord::Int { lo: al, hi: ah }, EigCoord::Int { lo: bl, hi: bh }) => al == bl && ah == bh,');
  L.push('        _ => false,');
  L.push('    }');
  L.push('}');
  L.push('fn eig_hc4_narrow_coord(c: EigCoord, allowed: EigIv) -> Option<EigCoord> {');
  L.push('    if !eig_hc4_valid(allowed) { return Some(c); }');
  L.push('    match c {');
  L.push('        EigCoord::Real { lo, hi } => {');
  L.push('            let nlo = if lo > allowed.lo { lo } else { allowed.lo };');
  L.push('            let nhi = if hi < allowed.hi { hi } else { allowed.hi };');
  L.push('            if nlo.is_nan() || nhi.is_nan() { return Some(c); }');
  L.push('            if nlo > nhi { None } else { Some(EigCoord::Real { lo: nlo, hi: nhi }) }');
  L.push('        }');
  L.push('        EigCoord::Int { lo, hi } => {');
  L.push('            if allowed.lo == f64::INFINITY || allowed.hi == f64::NEG_INFINITY { return None; }');
  L.push('            let mut nlo = lo; let mut nhi = hi;');
  L.push('            if allowed.lo > lo as f64 {');
  L.push('                let v = allowed.lo.ceil();');
  L.push('                if !v.is_finite() || v > i64::MAX as f64 || v < i64::MIN as f64 { return None; }');
  L.push('                nlo = nlo.max(v as i64);');
  L.push('            }');
  L.push('            if allowed.hi < hi as f64 {');
  L.push('                let v = allowed.hi.floor();');
  L.push('                if !v.is_finite() || v > i64::MAX as f64 || v < i64::MIN as f64 { return None; }');
  L.push('                nhi = nhi.min(v as i64);');
  L.push('            }');
  L.push('            if nlo > nhi { None } else { Some(EigCoord::Int { lo: nlo, hi: nhi }) }');
  L.push('        }');
  L.push('    }');
  L.push('}');
  L.push('fn eig_hc4_revise(');
  L.push('    nodes: &[EigHc4Node], index: usize, allowed: EigIv, b: &mut Vec<EigCoord>,');
  L.push('    changed: &mut bool, revised: &mut usize,');
  L.push(') -> bool {');
  L.push('    if !eig_hc4_valid(allowed) { return true; }');
  L.push('    let current = eig_hc4_eval(nodes, index, b);');
  L.push('    if !eig_hc4_valid(current) { return true; }');
  L.push('    let narrowed = match eig_hc4_intersect(current, allowed) { Some(v) => v, None => return false };');
  L.push('    match nodes[index] {');
  L.push('        EigHc4Node::Num(_) => true,');
  L.push('        EigHc4Node::Var(i) => {');
  L.push('            let old = b[i];');
  L.push('            let next = match eig_hc4_narrow_coord(old, narrowed) { Some(v) => v, None => return false };');
  L.push('            if !eig_hc4_coord_eq(old, next) { b[i] = next; *changed = true; *revised += 1; }');
  L.push('            true');
  L.push('        }');
  L.push('        EigHc4Node::Neg(a) => eig_hc4_revise(nodes, a, eig_iv_neg(narrowed), b, changed, revised),');
  L.push('        EigHc4Node::Square(a) => {');
  L.push('            if narrowed.hi < 0.0 { return false; }');
  L.push('            let x = eig_hc4_eval(nodes, a, b);');
  L.push('            if !eig_hc4_valid(x) { return true; }');
  L.push('            let lo_root = if narrowed.lo > 0.0 { narrowed.lo.sqrt() } else { 0.0 };');
  L.push('            let hi_root = if narrowed.hi > 0.0 { narrowed.hi.sqrt() } else { 0.0 };');
  L.push('            let next = if x.lo >= 0.0 && narrowed.lo > 0.0 {');
  L.push('                EigIv::new(lo_root.next_down(), hi_root.next_up())');
  L.push('            } else if x.hi <= 0.0 && narrowed.lo > 0.0 {');
  L.push('                EigIv::new((-hi_root).next_down(), (-lo_root).next_up())');
  L.push('            } else if x.lo >= 0.0 {');
  L.push('                EigIv::new(0.0, hi_root.next_up())');
  L.push('            } else if x.hi <= 0.0 {');
  L.push('                EigIv::new((-hi_root).next_down(), 0.0)');
  L.push('            } else {');
  L.push('                EigIv::new((-hi_root).next_down(), hi_root.next_up())');
  L.push('            };');
  L.push('            eig_hc4_revise(nodes, a, next, b, changed, revised)');
  L.push('        }');
  L.push('        EigHc4Node::Add(..) | EigHc4Node::Sub(..) | EigHc4Node::Mul(..) | EigHc4Node::Div(..) => {');
  L.push('            let (left_index, right_index) = match nodes[index] {');
  L.push('                EigHc4Node::Add(a, c) | EigHc4Node::Sub(a, c) | EigHc4Node::Mul(a, c) | EigHc4Node::Div(a, c) => (a, c),');
  L.push('                _ => unreachable!(),');
  L.push('            };');
  L.push('            let a = eig_hc4_eval(nodes, left_index, b);');
  L.push('            let c = eig_hc4_eval(nodes, right_index, b);');
  L.push('            if !eig_hc4_valid(a) || !eig_hc4_valid(c) { return true; }');
  L.push('            let mut left_allowed: Option<EigIv> = None;');
  L.push('            let mut right_allowed: Option<EigIv> = None;');
  L.push('            match nodes[index] {');
  L.push('                EigHc4Node::Add(..) => { left_allowed = Some(eig_iv_sub(narrowed, c)); right_allowed = Some(eig_iv_sub(narrowed, a)); }');
  L.push('                EigHc4Node::Sub(..) => { left_allowed = Some(eig_iv_add(narrowed, c)); right_allowed = Some(eig_iv_sub(a, narrowed)); }');
  L.push('                EigHc4Node::Mul(..) => {');
  L.push('                    left_allowed = if eig_hc4_has_zero(c) { None } else { Some(eig_iv_div(narrowed, c)) };');
  L.push('                    right_allowed = if eig_hc4_has_zero(a) { None } else { Some(eig_iv_div(narrowed, a)) };');
  L.push('                }');
  L.push('                EigHc4Node::Div(..) => {');
  L.push('                    left_allowed = if eig_hc4_has_zero(c) { None } else { Some(eig_iv_mul(narrowed, c)) };');
  L.push('                    right_allowed = if eig_hc4_has_zero(narrowed) { None } else { Some(eig_iv_div(a, narrowed)) };');
  L.push('                }');
  L.push('                _ => unreachable!(),');
  L.push('            }');
  L.push('            if let Some(v) = left_allowed { if !eig_hc4_revise(nodes, left_index, v, b, changed, revised) { return false; } }');
  L.push('            if let Some(v) = right_allowed { if !eig_hc4_revise(nodes, right_index, v, b, changed, revised) { return false; } }');
  L.push('            true');
  L.push('        }');
  L.push('    }');
  L.push('}');
  L.push('fn eig_hc4_relation(a: EigIv, b: EigIv, op: i32) -> i8 {');
  L.push('    if op == 4 || op == 5 { let eq = eig_iv_eq(a, b); return if op == 5 { eig_tri_not(eq) } else { eq }; }');
  L.push('    let lower_wins = op == 0 || op == 1;');
  L.push('    let strict = op == 0 || op == 2;');
  L.push('    if lower_wins {');
  L.push('        if if strict { a.hi < b.lo } else { a.hi <= b.lo } { return 1; }');
  L.push('        if if strict { b.hi <= a.lo } else { b.hi < a.lo } { return 0; }');
  L.push('    } else {');
  L.push('        if if strict { a.lo > b.hi } else { a.lo >= b.hi } { return 1; }');
  L.push('        if if strict { b.lo >= a.hi } else { b.lo > a.hi } { return 0; }');
  L.push('    }');
  L.push('    -1');
  L.push('}');
  L.push('fn eig_hc4_compare(');
  L.push('    nodes: &[EigHc4Node], lhs: usize, rhs: usize, op: i32, b: &mut Vec<EigCoord>,');
  L.push('    changed: &mut bool, revised: &mut usize,');
  L.push(') -> bool {');
  L.push('    let a = eig_hc4_eval(nodes, lhs, b);');
  L.push('    let c = eig_hc4_eval(nodes, rhs, b);');
  L.push('    if !eig_hc4_valid(a) || !eig_hc4_valid(c) { return true; }');
  L.push('    let status = eig_hc4_relation(a, c, op);');
  L.push('    if status == 0 { return false; }');
  L.push('    if status == 1 || op == 5 { return true; }');
  L.push('    let mut a_allowed = a; let mut c_allowed = c;');
  L.push('    match op {');
  L.push('        0 | 1 => {');
  L.push('            let ahi = if a.hi < c.hi { a.hi } else { c.hi };');
  L.push('            let clo = if c.lo > a.lo { c.lo } else { a.lo };');
  L.push('            if a.lo > ahi || clo > c.hi { return false; }');
  L.push('            a_allowed = EigIv::new(a.lo, ahi); c_allowed = EigIv::new(clo, c.hi);');
  L.push('        }');
  L.push('        2 | 3 => {');
  L.push('            let alo = if a.lo > c.lo { a.lo } else { c.lo };');
  L.push('            let chi = if c.hi < a.hi { c.hi } else { a.hi };');
  L.push('            if alo > a.hi || chi < c.lo { return false; }');
  L.push('            a_allowed = EigIv::new(alo, a.hi); c_allowed = EigIv::new(c.lo, chi);');
  L.push('        }');
  L.push('        4 => {');
  L.push('            let both = match eig_hc4_intersect(a, c) { Some(v) => v, None => return false };');
  L.push('            a_allowed = both; c_allowed = both;');
  L.push('        }');
  L.push('        _ => return true,');
  L.push('    }');
  L.push('    if !eig_hc4_revise(nodes, lhs, a_allowed, b, changed, revised) { return false; }');
  L.push('    if !eig_hc4_revise(nodes, rhs, c_allowed, b, changed, revised) { return false; }');
  L.push('    true');
  L.push('}');
  return L;
}

/** The `certified` block a search result carries (src/certify.mjs). */
function certifyStruct() {
  return [
    'struct EigCert {',
    '    method: &\'static str,',
    '    tolerance: f64,',
    '    budget: usize,',
    '    gap: f64,',
    '    boxes: usize,',
    '    splits: usize,',
    '    evaluated: usize,',
    '    remaining: usize,',
    '    pruned_by_bound: usize,',
    '    pruned_infeasible: usize,',
    '    narrowed: usize,',
    '    revised: usize,',
    '    status: &\'static str,',
    '}',
  ];
}

/** The opcode `eig_iv_cmp` takes, from the IR operator. */
const CMP_OPCODE = { '<': 0, '<=': 1, '>': 2, '>=': 3 };

/**
 * Enclosure of an IR expression over a box, as Rust source of type `EigIv`.
 *
 * This is the second lowering of the same expressions: `expr()` above emits the
 * exact evaluation, this emits the interval image. Keeping them separate is the
 * point — an enclosure that quietly reused the exact path would be a number, not
 * a bound.
 */
function ivExprGen(where) {
  const fail = (node) => {
    throw new Error(`codegen: '${node.k}' has no interval form in ${where} — the strategy refusal should have caught it`);
  };
  const gen = (node) => {
    switch (node.k) {
      case 'num': return `EigIv::point(${Number.isInteger(node.v) && node.t?.base !== 'real' ? `${BigInt(node.v)} as f64` : f64lit(node.v)})`;
      case 'const': return 'EigIv::point(std::f64::consts::PI)';
      case 'cast': return gen(node.e);
      case 'convert': return `eig_iv_scale(${gen(node.e)}, ${f64lit(node.factor)})`;
      case 'unary':
        if (node.op === '-') return `eig_iv_neg(${gen(node.e)})`;
        return fail(node);
      case 'binary': {
        const op = node.op;
        if (op === '+' || op === '-' || op === '*' || op === '/') {
          const l = gen(node.l);
          const r = gen(node.r);
          // The dependency problem: `x * x` is a square, not two factors.
          if (op === '*' && sameIrExpr(node.l, node.r)) return `eig_iv_square(${l})`;
          const fn = { '+': 'eig_iv_add', '-': 'eig_iv_sub', '*': 'eig_iv_mul', '/': 'eig_iv_div' }[op];
          return `${fn}(${l}, ${r})`;
        }
        return fail(node);
      }
      case 'field': {
        const obj = node.obj;
        if (obj && obj.k === 'ident' && obj.name === 'cfg') {
          const i = where.dimIndex.get(node.name);
          if (i === undefined) throw new Error(`codegen: certify objective reads cfg.${node.name}, which is not a dimension of '${where.space}'`);
          return `eig_iv_coord(b[${i}])`;
        }
        if (obj && obj.k === 'ident' && obj.name === 'profile') {
          if (!where.profile) throw new Error(`codegen: certify enclosure reads profile.${node.name} but the search declares no profile`);
          return `EigIv::point((profile.${escIdent(node.name)}) as f64)`;
        }
        return fail(node);
      }
      case 'builtin': {
        const name = node.name;
        if (name === 'abs') return `eig_iv_abs(${gen(node.args[0])})`;
        if (name === 'min') return `eig_iv_min(${gen(node.args[0])}, ${gen(node.args[1])})`;
        if (name === 'max') return `eig_iv_max(${gen(node.args[0])}, ${gen(node.args[1])})`;
        if (name === 'sqrt') return `eig_iv_sqrt(${gen(node.args[0])})`;
        if (name === 'exp') return `eig_iv_exp(${gen(node.args[0])})`;
        if (name === 'log') return `eig_iv_log(${gen(node.args[0])})`;
        if (name === 'sin') return `eig_iv_sin(${gen(node.args[0])})`;
        if (name === 'cos') return `eig_iv_cos(${gen(node.args[0])})`;
        if (name === 'pow') {
          const k = foldedIrNumber(node.args[1]);
          if (k === null || !Number.isInteger(k)) throw new Error('codegen: certify enclosure needs a literal integer exponent for pow');
          return `eig_iv_pow_int(${gen(node.args[0])}, ${k}i64)`;
        }
        return fail(node);
      }
      default: return fail(node);
    }
  };
  return gen;
}

/** Enclosure of a boolean IR expression, as Rust source of type `i8` (3-valued). */
function triExprGen(where) {
  const iv = ivExprGen(where);
  const fail = (node) => {
    throw new Error(`codegen: '${node.k}' has no three-valued form in ${where.where} — the strategy refusal should have caught it`);
  };
  const gen = (node) => {
    switch (node.k) {
      case 'bool': return node.v ? '1i8' : '0i8';
      case 'unary':
        if (node.op === '!') return `eig_tri_not(${gen(node.e)})`;
        return fail(node);
      case 'binary': {
        const op = node.op;
        if (op in CMP_OPCODE) return `eig_iv_cmp(${iv(node.l)}, ${iv(node.r)}, ${CMP_OPCODE[op]})`;
        if (op === '==') return `eig_iv_eq(${iv(node.l)}, ${iv(node.r)})`;
        if (op === '!=') return `eig_tri_not(eig_iv_eq(${iv(node.l)}, ${iv(node.r)}))`;
        if (op === '&&') return `eig_tri_and(${gen(node.l)}, ${gen(node.r)})`;
        if (op === '||') return `eig_tri_or(${gen(node.l)}, ${gen(node.r)})`;
        return fail(node);
      }
      default: return fail(node);
    }
  };
  return gen;
}

/** A folded numeric constant from an IR node (`pow`'s exponent). */
function foldedIrNumber(node) {
  if (!node) return null;
  if (node.k === 'num') return node.v;
  if (node.k === 'unary' && node.op === '-') {
    const v = foldedIrNumber(node.e);
    return v === null ? null : -v;
  }
  if (node.k === 'binary' && node.l && node.r) {
    const l = foldedIrNumber(node.l);
    const r = foldedIrNumber(node.r);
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

/** Structural equality over IR expressions, ignoring types and check text. */
function sameIrExpr(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameIrExpr(x, b[i]));
  const keysA = Object.keys(a).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  const keysB = Object.keys(b).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => keysB.includes(k) && sameIrExpr(a[k], b[k]));
}

// ---------------------------------------------------------------------------
// HC4 neutral expression encoding
// ---------------------------------------------------------------------------

const HC4_RELATION_OPCODE = { '<': 0, '<=': 1, '>': 2, '>=': 3, '==': 4, '!=': 5 };
const HC4_ARITHMETIC = new Set(['+', '-', '*', '/']);

function encodeHc4IrNode(node, dimIndex) {
  if (!node) return null;
  switch (node.k) {
    case 'num': return { kind: 'num', value: Number(node.v) };
    case 'const': return node.name === 'PI' ? { kind: 'num', value: Math.PI } : null;
    case 'field': {
      if (node.obj?.k === 'ident' && node.obj.name === 'cfg' && dimIndex.has(node.name)) {
        return { kind: 'var', index: dimIndex.get(node.name) };
      }
      return null;
    }
    case 'cast': return encodeHc4IrNode(node.e, dimIndex);
    case 'unary': {
      if (node.op !== '-') return null;
      const arg = encodeHc4IrNode(node.e, dimIndex);
      return arg ? { kind: 'neg', arg } : null;
    }
    case 'binary': {
      if (!HC4_ARITHMETIC.has(node.op)) return null;
      const left = encodeHc4IrNode(node.l, dimIndex);
      const right = encodeHc4IrNode(node.r, dimIndex);
      if (!left || !right) return null;
      if (node.op === '*' && sameIrExpr(node.l, node.r)) return { kind: 'square', arg: left };
      return { kind: { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div' }[node.op], left, right };
    }
    default: return null;
  }
}

function flattenHc4Tree(nodes, tree) {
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

function encodeHc4IrPredicate(node, dimIndex) {
  if (!node || node.k !== 'binary' || !(node.op in HC4_RELATION_OPCODE)) return null;
  const lhs = encodeHc4IrNode(node.l, dimIndex);
  const rhs = encodeHc4IrNode(node.r, dimIndex);
  if (!lhs || !rhs) return null;
  const nodes = [];
  const l = flattenHc4Tree(nodes, lhs);
  const r = flattenHc4Tree(nodes, rhs);
  return { nodes, lhs: l, rhs: r, op: node.op };
}

function collectHc4IrPredicates(decl, constraints, dimIndex) {
  const out = [];
  decl.constraints.forEach((cname, ci) => {
    const c = constraints.get(cname);
    if (!c) return;
    c.predicates.forEach((predicate, k) => {
      const encoded = encodeHc4IrPredicate(predicate, dimIndex);
      if (encoded) out.push({ ...encoded, ci, k });
    });
  });
  return out;
}

function rustHc4Node(node) {
  switch (node.kind) {
    case 'num': return `EigHc4Node::Num(${f64lit(node.value)})`;
    case 'var': return `EigHc4Node::Var(${node.index})`;
    case 'neg': return `EigHc4Node::Neg(${node.arg})`;
    case 'square': return `EigHc4Node::Square(${node.arg})`;
    case 'add': return `EigHc4Node::Add(${node.left}, ${node.right})`;
    case 'sub': return `EigHc4Node::Sub(${node.left}, ${node.right})`;
    case 'mul': return `EigHc4Node::Mul(${node.left}, ${node.right})`;
    case 'div': return `EigHc4Node::Div(${node.left}, ${node.right})`;
    default: throw new Error(`codegen: unknown HC4 node '${node.kind}'`);
  }
}

/** The guarantee a run reports, from the status it proved (src/solver.mjs). */
const CERTIFY_GUARANTEE = {
  certified_optimal: 'certified_optimal_within_tolerance',
  proven_infeasible: 'proven_infeasible_over_the_whole_space',
  no_feasible_point_found: 'no_feasible_point_found',
};

/**
 * One certified search, as Rust: the enclosure functions, the exact evaluation
 * at sampled points, and the branch-and-bound loop from src/certify.mjs.
 *
 * Every ordering decision here is deliberate and is copied, not invented: the
 * sample fractions, the split rule (widest unsettled axis, strict `>`), the
 * strictness of the incumbent update, the heap's sift comparisons, the
 * stopping rule, and the point at which the box budget is consulted. Two
 * engines that disagree about *which* boxes they visited would report different
 * `boxes`/`evaluated` counts and different gaps while both calling them proven,
 * which is the one outcome a certified search may not produce.
 */
function emitCertifySearch(ctx) {
  const { lines, idx, decl, space, structName, profileStructName, profileDeclared, objectives } = ctx;
  const L = lines;
  const dims = space.dimensions;
  const dimIndex = new Map(dims.map((d, i) => [d.name, i]));
  const profParam = profileDeclared ? `, profile: &${profileStructName}` : '';
  const profArg = profileDeclared ? ', &profile' : '';
  const where = { space: space.name, dimIndex, profile: profileDeclared, label: `certify search ${idx}` };
  const iv = ivExprGen(where);
  const tri = triExprGen(where);
  const hc4Predicates = collectHc4IrPredicates(decl, ctx.constraints, dimIndex);

  // Enclosures: the objective, and each constraint check (three-valued).
  L.push(`fn eig_iv_obj_${idx}(b: &Vec<EigCoord>${profParam}) -> EigIv { ${iv(objectives[0].expr)} }`);
  decl.constraints.forEach((cname, ci) => {
    const c = ctx.constraints.get(cname);
    if (!c) throw new Error(`codegen: unknown constraint '${cname}'`);
    c.predicates.forEach((e, k) => {
      L.push(`fn eig_iv_ck_${idx}_${ci}_${k}(b: &Vec<EigCoord>${profParam}) -> i8 { ${tri(e)} }`);
    });
  });
  const refutableParts = [];
  decl.constraints.forEach((cname, ci) => {
    const c = ctx.constraints.get(cname);
    c.predicates.forEach((_, k) => refutableParts.push(`eig_iv_ck_${idx}_${ci}_${k}(b${profArg}) == 0`));
  });
  L.push(`fn eig_refutable_${idx}(b: &Vec<EigCoord>${profParam}) -> bool { ${refutableParts.length ? refutableParts.join(' || ') : 'false'} }`);

  // Encode only the predicates for which the neutral HC4 subset has an
  // inverse rule.  The other predicates remain in eig_refutable and the
  // bisection loop, so their existing behavior is unchanged.
  if (hc4Predicates.length > 0) {
    for (const p of hc4Predicates) {
      L.push(`fn eig_hc4_ck_${idx}_${p.ci}_${p.k}(b: &mut Vec<EigCoord>, changed: &mut bool, revised: &mut usize) -> bool {`);
      L.push(`    let nodes = vec![${p.nodes.map(rustHc4Node).join(', ')}];`);
      L.push(`    eig_hc4_compare(&nodes, ${p.lhs}, ${p.rhs}, ${HC4_RELATION_OPCODE[p.op]}, b, changed, revised)`);
      L.push('}');
    }
    L.push(`fn eig_hc4_${idx}(b: &mut Vec<EigCoord>, revised: &mut usize) -> bool {`);
    L.push(`    for _ in 0..${HC4_ROUNDS}usize {`);
    L.push('        let mut changed = false;');
    for (const p of hc4Predicates) {
      L.push(`        if !eig_hc4_ck_${idx}_${p.ci}_${p.k}(b, &mut changed, revised) { return false; }`);
    }
    L.push('        if !changed { break; }');
    L.push('    }');
    L.push('    true');
    L.push('}');
  }

  // Exact evaluation at a sampled point: the same predicate functions the grid
  // path uses, so a feasible-point answer cannot differ between strategies.
  const admParts = decl.constraints.map((cname) => `eig_constraint_${idx}_${escIdent(cname)}(cfg${profArg})`);
  L.push(`fn eig_admissible_${idx}(cfg: &${structName}${profParam}) -> bool { ${admParts.length ? admParts.join(' && ') : 'true'} }`);

  // A sampled point, exactly as the interpreter builds it from its own sample.
  const cfgFields = dims.map((d, i) => `${escIdent(d.name)}: ${d.type.base === 'int' ? `vals[${i}] as i64` : `vals[${i}]`}`);
  L.push(`fn eig_cfg_${idx}(vals: &Vec<f64>) -> ${structName} { ${structName} { ${cfgFields.join(', ')} } }`);

  // The configuration as JSON, for the one message a non-finite objective
  // produces. `eig_num_text` is `Number::toString`, which JSON.stringify uses.
  L.push(`fn eig_cfg_json_${idx}(cfg: &${structName}) -> String {`);
  L.push('    let mut s = String::from("{");');
  dims.forEach((d, i) => {
    if (i > 0) L.push('    s.push_str(",");');
    L.push(`    s.push_str(&format!("\\"${escString(d.name)}\\":{}", eig_num_text(cfg.${escIdent(d.name)} as f64)));`);
  });
  L.push("    s.push('}');");
  L.push('    s');
  L.push('}');

  L.push(`fn eig_consider_${idx}(cfg: &${structName}${profParam}, evaluated: &mut usize, incumbent: &mut Option<(${structName}, f64)>, sign: f64) -> Result<(), String> {`);
  L.push('    *evaluated += 1;');
  L.push(`    if !eig_admissible_${idx}(cfg${profArg}) { return Ok(()); }`);
  L.push(`    let v = eig_objective_${idx}_0(cfg${profArg});`);
  L.push(`    if !v.is_finite() { return Err(format!("non-finite objective value at configuration {}; search refused", eig_cfg_json_${idx}(cfg))); }`);
  L.push('    let better = match incumbent { None => true, Some((_, best)) => sign * v < sign * *best };');
  L.push(`    if better { *incumbent = Some((cfg.clone(), v)); }`);
  L.push('    Ok(())');
  L.push('}');

  // The root box: the declared bounds, integers clamped the way the sampler
  // clamps them (the integer image of a real-valued bound is its interior).
  const coord = (d) => {
    const [lo, hi] = d.bounds;
    if (d.kind === 'int') return `EigCoord::Int { lo: ${Math.ceil(lo)}i64, hi: ${Math.floor(hi)}i64 }`;
    return `EigCoord::Real { lo: ${f64lit(lo)}, hi: ${f64lit(hi)} }`;
  };
  L.push(`fn eig_initial_box_${idx}() -> Vec<EigCoord> { vec![${dims.map(coord).join(', ')}] }`);
  L.push(`fn eig_bounds_${idx}(b: &Vec<EigCoord>${profParam}, sign: f64) -> (f64, f64) {`);
  L.push(`    let enc = eig_iv_obj_${idx}(b${profArg});`);
  L.push('    if sign == 1.0 { (enc.hi, enc.lo) } else { (-enc.lo, -enc.hi) }');
  L.push('}');

  // Constraint propagation (src/certify.mjs narrowBox): bisect a dimension,
  // discard a half the constraints have already refuted, keep the other. Same
  // round count, same order of refutation calls, same early exit when both
  // halves are refuted — the box the search then splits has to be the same box
  // in both engines or the certificates differ, and a certificate that differs
  // is not a proof of the same thing.
  const narrowRounds = refutableParts.length > 0 ? 6 : 0;
  L.push(`fn eig_narrow_${idx}(b: &Vec<EigCoord>${profParam}, narrowed: &mut usize, revised: &mut usize) -> Option<Vec<EigCoord>> {`);
  L.push('    let mut cur = b.clone();');
  if (hc4Predicates.length > 0) {
    L.push(`    if !eig_hc4_${idx}(&mut cur, revised) { return None; }`);
  }
  L.push('    for i in 0..cur.len() {');
  L.push(`        for _ in 0..${narrowRounds}usize {`);
  L.push('            let parts = match eig_split_at(&cur, i) { Some(p) => p, None => break };');
  L.push('            let (left, right) = parts;');
  L.push(`            if eig_refutable_${idx}(&left${profArg}) {`);
  L.push(`                if eig_refutable_${idx}(&right${profArg}) { return None; }`);
  L.push('                cur = right; *narrowed += 1; continue;');
  L.push('            }');
  L.push(`            if eig_refutable_${idx}(&right${profArg}) { cur = left; *narrowed += 1; continue; }`);
  L.push('            break;');
  L.push('        }');
  L.push('    }');
  L.push('    Some(cur)');
  L.push('}');

  const tolerance = decl.tolerance;
  // The IR carries the author's budget; the interpreter's default applies when
  // the source did not name one (src/certify.mjs DEFAULT_CERTIFY_BUDGET).
  const budget = decl.boxBudget ?? 20000;
  const maximize = objectives[0].direction === 'maximize';
  const N = objectives.length;

  L.push(`fn eig_search_${idx}() -> (Option<usize>, usize, usize, Vec<(${structName}, [f64; ${N}])>, Option<String>, Option<EigCert>) {`);
  if (profileDeclared) L.push(`    let profile = eig_profile_${escIdent(decl.profile)}();`);
  L.push(`    let sign: f64 = if ${maximize} { -1.0 } else { 1.0 };`);
  L.push('    let mut evaluated: usize = 0;');
  L.push('    let mut boxes: usize = 1;');
  L.push('    let mut splits: usize = 0;');
  L.push('    let mut pruned_by_bound: usize = 0;');
  L.push('    let mut pruned_infeasible: usize = 0;');
  L.push('    let mut exhausted = false;');
  L.push('    let mut narrowed: usize = 0;');
  L.push('    let mut revised: usize = 0;');
  L.push(`    let mut incumbent: Option<(${structName}, f64)> = None;`);
  L.push(`    let root_raw = eig_initial_box_${idx}();`);
  L.push('    let mut heap = EigHeap::new();');
  L.push('    let mut arena: Vec<(Vec<EigCoord>, f64)> = Vec::new();');
  L.push('    let mut root = root_raw.clone();');
  L.push(`    let root_ok = match eig_narrow_${idx}(&root_raw${profArg}, &mut narrowed, &mut revised) {`);
  L.push('        Some(b) => { root = b; true },');
  L.push('        None => false,');
  L.push('    };');
  L.push('    if root_ok {');
  L.push('        for vals in eig_sample_values(&root, 12) {');
  L.push(`            let cfg = eig_cfg_${idx}(&vals);`);
  L.push(`            if let Err(e) = eig_consider_${idx}(&cfg${profArg}, &mut evaluated, &mut incumbent, sign) {`);
  L.push('                return (None, evaluated, 0, Vec::new(), Some(e), None);');
  L.push('            }');
  L.push('        }');
  L.push('        if !root.iter().all(|c| eig_settled(*c)) {');
  L.push(`            let (upper, floor) = eig_bounds_${idx}(&root${profArg}, sign);`);
  L.push('            arena.push((root.clone(), upper));');
  L.push('            heap.push(floor, 0);');
  L.push('        }');
  L.push('    }');
  L.push('    while heap.size() > 0 {');
  L.push('        let inc_value = incumbent.as_ref().map(|(_, v)| *v);');
  L.push('        if inc_value.is_some() && eig_proven_gap(&heap, inc_value, sign) <= ' + f64lit(tolerance) + ' { break; }');
  L.push('        let node = match heap.pop() { Some(n) => n, None => break };');
  L.push('        let node_idx = node.1;');
  L.push('        let upper = arena[node_idx].1;');
  L.push('        if eig_cannot_beat(upper, inc_value, sign, ' + f64lit(tolerance) + ') { pruned_by_bound += 1; continue; }');
  L.push(`        if eig_refutable_${idx}(&arena[node_idx].0${profArg}) { pruned_infeasible += 1; continue; }`);
  L.push(`        if boxes >= ${budget}usize {`);
  L.push('            exhausted = true;');
  L.push(`            let (_, floor) = eig_bounds_${idx}(&arena[node_idx].0${profArg}, sign);`);
  L.push('            heap.push(floor, node_idx);');
  L.push('            break;');
  L.push('        }');
  L.push('        let children = match eig_split_box(&arena[node_idx].0) { Some(c) => c, None => continue };');
  L.push('        for child in [children.0, children.1] {');
  L.push('            boxes += 1;');
  L.push('            splits += 1;');
  L.push(`            let child = match eig_narrow_${idx}(&child${profArg}, &mut narrowed, &mut revised) {`);
  L.push('                Some(b) => b,');
  L.push('                None => { pruned_infeasible += 1; continue; }');
  L.push('            };');
  L.push('            for vals in eig_sample_values(&child, 3) {');
  L.push(`                let cfg = eig_cfg_${idx}(&vals);`);
  L.push(`                if let Err(e) = eig_consider_${idx}(&cfg${profArg}, &mut evaluated, &mut incumbent, sign) {`);
  L.push('                    return (None, evaluated, 0, Vec::new(), Some(e), None);');
  L.push('                }');
  L.push('            }');
  L.push(`            let (upper_c, floor_c) = eig_bounds_${idx}(&child${profArg}, sign);`);
  L.push('            if eig_cannot_beat(upper_c, incumbent.as_ref().map(|(_, v)| *v), sign, ' + f64lit(tolerance) + ') { pruned_by_bound += 1; continue; }');
  L.push(`            if eig_refutable_${idx}(&child${profArg}) { pruned_infeasible += 1; continue; }`);
  L.push('            arena.push((child.clone(), upper_c));');
  L.push('            heap.push(floor_c, arena.len() - 1);');
  L.push('        }');
  L.push('    }');
  L.push('    let gap = eig_proven_gap(&heap, incumbent.as_ref().map(|(_, v)| *v), sign);');
  L.push('    let status = if incumbent.is_none() { if exhausted { "no_feasible_point_found" } else { "proven_infeasible" } }');
  L.push(`        else if gap <= ${f64lit(tolerance)} { "certified_optimal" } else { "certified_gap" };`);
  L.push('    let cert = EigCert {');
  L.push('        method: "branch_and_bound_over_intervals",');
  L.push(`        tolerance: ${f64lit(tolerance)},`);
  L.push(`        budget: ${budget}usize,`);
  L.push('        gap, boxes, splits, evaluated,');
  L.push('        remaining: heap.size(),');
  L.push('        pruned_by_bound, pruned_infeasible, narrowed, revised, status,');
  L.push('    };');
  L.push('    let mut scored: Vec<(' + structName + ', [f64; ' + N + '])> = Vec::new();');
  L.push('    if let Some((cfg, v)) = incumbent { scored.push((cfg, [v])); }');
  L.push('    let returned = scored.len();');
  if (decl.limit !== null && decl.limit !== undefined) L.push(`    scored.truncate(${decl.limit}usize);`);
  L.push('    (None, evaluated, returned, scored, None, Some(cert))');
  L.push('}');
  L.push('');
}

/** Free helpers the certified search above needs, emitted once. */
function certifyHelpers() {
  return [
    'fn eig_proven_gap(heap: &EigHeap, inc: Option<f64>, sign: f64) -> f64 {',
    '    if heap.size() == 0 { return 0.0; }',
    '    let inc = match inc { Some(v) => v, None => return f64::INFINITY };',
    '    let best = heap.peek_key();',
    '    if !best.is_finite() { return f64::INFINITY; }',
    '    let g = sign * inc - best;',
    '    if g > 0.0 { g } else { 0.0 }',
    '}',
    'fn eig_cannot_beat(upper: f64, inc: Option<f64>, sign: f64, tol: f64) -> bool {',
    '    match inc { None => false, Some(v) => upper.is_finite() && upper <= sign * v + tol }',
    '}',
  ];
}

/** The `certified` block of the record, plus the claim sentence (src/solver.mjs). */
function certifyRecordJson(idx, objectiveName, direction) {
  const L = [];
  L.push(`fn eig_cert_json_${idx}(c: &EigCert) -> String {`);
  L.push('    let guarantee = match c.status {');
  L.push(`        "certified_optimal" => "${CERTIFY_GUARANTEE.certified_optimal}",`);
  L.push(`        "proven_infeasible" => "${CERTIFY_GUARANTEE.proven_infeasible}",`);
  L.push(`        "no_feasible_point_found" => "${CERTIFY_GUARANTEE.no_feasible_point_found}",`);
  L.push('        _ => "certified_gap",');
  L.push('    };');
  L.push('    let mut s = String::new();');
  L.push('    s.push_str(&format!(",\\"strategy\\":\\"certify\\",\\"guarantee\\":\\"{}\\"", guarantee));');
  L.push('    s.push_str(&format!(",\\"sample\\":{{\\"tolerance\\":{},\\"budget\\":{}}}", eig_json_f64(c.tolerance), c.budget));');
  L.push('    s.push_str(",\\"certified\\":{");');
  L.push('    s.push_str(&format!("\\"method\\":\\"{}\\",", c.method));');
  L.push('    s.push_str(&format!("\\"tolerance\\":{},", eig_json_f64(c.tolerance)));');
  L.push('    s.push_str(&format!("\\"budget\\":{},", c.budget));');
  L.push('    s.push_str(&format!("\\"gap\\":{},", eig_json_f64(c.gap)));');
  L.push('    s.push_str(&format!("\\"boxes\\":{},", c.boxes));');
  L.push('    s.push_str(&format!("\\"splits\\":{},", c.splits));');
  L.push('    s.push_str(&format!("\\"evaluated\\":{},", c.evaluated));');
  L.push('    s.push_str(&format!("\\"remaining\\":{},", c.remaining));');
  L.push('    s.push_str(&format!("\\"pruned_by_bound\\":{},", c.pruned_by_bound));');
  L.push('    s.push_str(&format!("\\"pruned_infeasible\\":{},", c.pruned_infeasible));');
  L.push('    s.push_str(&format!("\\"narrowed\\":{},", c.narrowed));');
  L.push('    s.push_str(&format!("\\"revised\\":{},", c.revised));');
  L.push('    s.push_str(&format!("\\"status\\":\\"{}\\",", c.status));');
  L.push(`    s.push_str("\\"objective\\":\\"${escString(objectiveName)}\\",");`);
  L.push(`    s.push_str("\\"direction\\":\\"${direction}\\",");`);
  L.push('    let dir = if c.status == "certified_optimal" {');
  L.push(`        format!("no configuration in the space is ${direction === 'maximize' ? 'larger' : 'smaller'} than the reported value by more than the {} tolerance", eig_num_text(c.tolerance))`);
  L.push('    } else if c.status == "certified_gap" {');
  L.push(`        format!("no configuration in the space is ${direction === 'maximize' ? 'larger' : 'smaller'} than the reported value by more than {} (proven bound, budget exhausted before the {} tolerance)", eig_num_text(c.gap), eig_num_text(c.tolerance))`);
  L.push('    } else if c.status == "proven_infeasible" {');
  L.push('        "the constraints admit no configuration anywhere in the space".to_string()');
  L.push('    } else {');
  L.push('        "no configuration satisfying the constraints was found, and the budget ran out before infeasibility was proven".to_string()');
  L.push('    };');
  L.push('    s.push_str(&format!("\\"claim\\":\\"{}\\"}}", dir));');
  L.push('    s');
  L.push('}');
  return L;
}
