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
// being silently dropped. Inert declarations (contract, capability,
// budget, law, quantity) are accepted and ignored, matching their
// registration-only role in the interpreter's main path.

import { assertChecked } from '../check.mjs';
import { ESIR_VERSION } from '../esir.mjs';
import { describeExpr } from '../exprtext.mjs';
import { foldConstant } from '../solver.mjs';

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

function rustTypeOf(t, what) {
  if (!t || t.base === 'any') return null;
  switch (t.base) {
    case 'int': return 'i64';
    case 'real': return 'f64';
    case 'bool': return 'bool';
    case 'string': return 'String';
    case 'enum': return "&'static str";
    case 'record': return t.record;
    case 'void': return '';
    default:
      throw new Error(`codegen: unsupported type ${t.base} ${t.name || t.enumType || ''} (${what}) — only int/real/bool/string/enum/record are supported by the native backend`);
  }
}

const UNSUPPORTED_KINDS = new Map([
  ['Admit', 'admit'], ['Refuse', 'refuse'], ['Observe', 'observe'],
  ['Fit', 'fit'], ['Replay', 'replay'], ['Provide', 'provide'],
  ['Scope', 'scope'], ['race', 'race'], ['par', 'par'],
  ['Race', 'race'], ['Par', 'par'], ['Service', 'service'], ['Store', 'store'],
  ['Index', 'indexing'],
]);

function collectUnsupported(ast) {
  const found = [];
  const rangeNodes = new Set();
  (function markRanges(node) {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'For' && node.iter) rangeNodes.add(node.iter);
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(markRanges);
      else if (v && typeof v === 'object') markRanges(v);
    }
  })(ast);
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.kind === 'string') {
      if (UNSUPPORTED_KINDS.has(node.kind)) found.push(UNSUPPORTED_KINDS.get(node.kind));
      if (node.kind === 'Range' && !rangeNodes.has(node)) found.push('range value');
      if (node.kind === 'Call' && node.callee?.kind === 'Ident' &&
          (node.callee.name === 'len' || node.callee.name === 'push')) {
        found.push(`builtin '${node.callee.name}'`);
      }
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  })(ast);
  // Service declarations only matter if used; the declaration itself was
  // collected above. Deduplicate, preserving order.
  return [...new Set(found)];
}

function cfgFieldsOf(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.kind === 'Field' && node.object?.kind === 'Ident' && node.object.name === 'cfg') {
    out.add(node.field);
  }
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => cfgFieldsOf(x, out));
    else if (v && typeof v === 'object') cfgFieldsOf(v, out);
  }
  return out;
}

export function compileRust(ast, options = {}) {
  const resolution = Math.max(1, Math.floor(options.resolution ?? 16));
  assertChecked(ast);
  const unsupported = collectUnsupported(ast);
  if (unsupported.length > 0) {
    throw new Error(
      'codegen: the native backend does not yet lower: ' + unsupported.join(', ') +
      '. Run the program with the interpreter (`eigenstate run`) or remove the construct.');
  }

  const spaces = new Map(ast.decls.filter((d) => d.kind === 'Space').map((d) => [d.name, d]));
  const constraints = new Map(ast.decls.filter((d) => d.kind === 'Constraint').map((d) => [d.name, d]));
  const records = ast.decls.filter((d) => d.kind === 'Record');
  const searches = ast.decls.filter((d) => d.kind === 'Eigenstate');

  let uniq = 0;
  const lines = [];
  lines.push('// Auto-generated by Eigenstate native backend (src/codegen/rust.mjs).');
  lines.push(`// Source: ${options.source || '(inline)'} · resolution: ${resolution}`);
  lines.push('#![allow(dead_code, unused_mut, unreachable_code)]');
  lines.push('');

  // ---- records ----
  for (const rec of records) {
    const fields = rec.fields.map((f) => `${escIdent(f.name)}: ${rustTypeOf(f._type, `record '${rec.name}' field '${f.name}'`)}`);
    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push(`struct ${escIdent(rec.name)} { ${fields.join(', ')} }`);
    lines.push('');
  }

  // ---- spaces ----
  for (const space of spaces.values()) {
    const fields = space.dims.map((d) => `${escIdent(d.name)}: ${rustTypeOf(d._type, `space '${space.name}' dimension '${d.name}'`)}`);
    lines.push('#[derive(Debug, Clone)]');
    lines.push(`struct EigSpace_${escIdent(space.name)} { ${fields.join(', ')} }`);
    lines.push('');
  }

  // ---- expressions ----
  function expr(node) {
    switch (node.kind) {
      case 'Number': {
        if (node._type?.base === 'real') return f64lit(node.value);
        if (Number.isInteger(node.value) && node.value >= -9223372036854775808 && node.value < 9223372036854775808) {
          return `${BigInt(node.value)}i64`;
        }
        return f64lit(node.value);
      }
      case 'String': return `"${escString(node.value)}".to_string()`;
      case 'Bool': return node.value ? 'true' : 'false';
      case 'Ident': {
        if (node.name === 'PI') return 'std::f64::consts::PI';
        if (node._type?.base === 'enumlit') return `"${escString(node.name)}"`;
        return escIdent(node.name);
      }
      case 'Cast': return `(${expr(node.expr)} as f64)`;
      case 'Unary': return node.op === '!' ? `!(${expr(node.operand)})` : `-(${expr(node.operand)})`;
      case 'Binary': {
        if (node.op === '%') return `eig_mod(${expr(node.left)}, ${expr(node.right)})`;
        const op = node.op === '==' ? '==' : node.op;
        return `(${expr(node.left)} ${op} ${expr(node.right)})`;
      }
      case 'Field': return `${expr(node.object)}.${escIdent(node.field)}`;
      case 'RecordLit': {
        const fs = node.fields.map((f) => `${escIdent(f.name)}: ${expr(f.expr)}`).join(', ');
        return `${escIdent(node.name)} { ${fs} }`;
      }
      case 'Call': return callExpr(node);
      default:
        throw new Error(`codegen: cannot lower expression kind '${node.kind}'`);
    }
  }

  function callExpr(node) {
    const callee = node.callee;
    if (callee.kind === 'Ident') {
      const name = callee.name;
      const args = node.args.map(expr);
      switch (name) {
        case 'abs': return `(${args[0]}).abs()`;
        case 'min': return `(${args[0]}).min(${args[1]})`;
        case 'max': return `(${args[0]}).max(${args[1]})`;
        case 'floor': case 'ceil': case 'round': {
          const inner = node.args[0]._type?.base === 'int' ? `(${args[0]} as f64)` : `(${args[0]})`;
          return `${inner}.${name}() as i64`;
        }
        case 'sqrt': return `(${args[0]}).sqrt()`;
        case 'pow': {
          const k = foldConstant(node.args[1]);
          if (k !== null && Number.isInteger(k)) return `(${args[0]}).powi(${k})`;
          return `(${args[0]}).powf(${args[1]} as f64)`;
        }
        case 'sin': case 'cos': case 'exp': case 'log':
          return `(${args[0]}).${name}()`;
        case 'print': return `{ let __es_p = ${args[0]}; println!("{}", __es_p); __es_p }`;
        default: {
          // Record arguments are cloned at the call site: Eigenstate values
          // are reusable after a call (value semantics), Rust moves by default.
          return `${escIdent(name)}(${node.args.map((a) => a._type?.base === 'record' ? `(${expr(a)}).clone()` : expr(a)).join(', ')})`;
        }
      }
    }
    throw new Error(`codegen: cannot lower call target kind '${callee.kind}'`);
  }

  // ---- statements ----
  function stmt(node, depth) {
    const pad = '    '.repeat(depth);
    switch (node.kind) {
      case 'Let': {
        const t = rustTypeOf(node._type, `let '${node.name}'`);
        return `${pad}let mut ${escIdent(node.name)}${t ? `: ${t}` : ''} = ${expr(node.expr)};`;
      }
      case 'Assign': return `${pad}${escIdent(node.name)} = ${expr(node.expr)};`;
      case 'ExprStmt': return `${pad}${expr(node.expr)};`;
      case 'PrintStmt': {
        const fmt = node.expr._type?.base === 'record' ? '{:?}' : '{}';
        return `${pad}println!("${fmt}", ${expr(node.expr)});`;
      }
      case 'Return':
        return node.expr ? `${pad}return ${expr(node.expr)};` : `${pad}return;`;
      case 'If': {
        let out = `${pad}if ${expr(node.test)} {\n${block(node.then, depth + 1)}\n${pad}}`;
        if (node.else_ && node.else_.length > 0) {
          out += ` else {\n${block(node.else_, depth + 1)}\n${pad}}`;
        } else if (node.else_) {
          out += ` else {}`;
        }
        return out;
      }
      case 'While':
        return `${pad}while ${expr(node.test)} {\n${block(node.body, depth + 1)}\n${pad}}`;
      case 'For': {
        if (node.iter.kind !== 'Range') throw new Error('codegen: for-loop over a non-range value is not supported by the native backend');
        const id = uniq++;
        const lo = `__es_lo_${id}`;
        const hi = `__es_hi_${id}`;
        const body = block(node.body, depth + 2);
        return `${pad}{ let ${lo}: i64 = ${expr(node.iter.lo)}; let ${hi}: i64 = ${expr(node.iter.hi)};\n` +
          `${pad}if ${lo} <= ${hi} { for ${escIdent(node.name)} in ${lo}..=${hi} {\n${body}\n${pad}  } } else { for ${escIdent(node.name)} in (${hi}..=${lo}).rev() {\n${body}\n${pad}  } } }`;
      }
      default:
        throw new Error(`codegen: cannot lower statement kind '${node.kind}'`);
    }
  }
  function block(stmts, depth) {
    return stmts.map((s) => stmt(s, depth)).join('\n');
  }

  // ---- @derive Memo machinery (emitted only when used) ----
  const memoDecls = ast.decls.filter((d) =>
    (d.kind === 'Fn' || d.kind === 'Task') && (d.derives || []).includes('Memo'));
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

  // ---- user functions ----
  let memoIndex = 0;
  for (const decl of ast.decls) {
    if (decl.kind !== 'Fn' && decl.kind !== 'Task') continue;
    const rustName = decl.name === 'main' ? 'eig_user_main' : escIdent(decl.name);
    const sig = decl._sig;
    const params = sig.params.map((p) => `${escIdent(p.name)}: ${rustTypeOf(p.type, `parameter '${p.name}' of '${decl.name}'`)}`).join(', ');
    const retT = sig.ret && sig.ret.base !== 'void' ? ` -> ${rustTypeOf(sig.ret, `return type of '${decl.name}'`)}` : '';
    const bodyLines = decl.body.length ? block(decl.body, 1) : '';
    let tail = '';
    if (retT && decl.body[decl.body.length - 1]?.kind !== 'Return') {
      tail = `\n    panic!("fallthrough in ${escIdent(decl.name)}")`;
    }
    if ((decl.derives || []).includes('Memo')) {
      // Wrapper + body split: recursive calls resolve to the wrapper (and
      // its cache); the body keeps the original statements verbatim.
      const bodyName = `${rustName}__es_body`;
      const cacheName = `EIG_MEMO_CACHE_${memoIndex++}`;
      const retInner = retT ? retT.slice(4) : '()';
      const argNames = sig.params.map((p) => escIdent(p.name));
      const keyExpr = argNames.length === 0
        ? 'String::new()'
        : `format!("${argNames.map(() => '{:?}').join('|')}", ${argNames.join(', ')})`;
      lines.push(`fn ${bodyName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
      lines.push(`fn ${rustName}(${params})${retT} {`);
      lines.push(`    thread_local! { static ${cacheName}: RefCell<HashMap<String, ${retInner}>> = RefCell::new(HashMap::new()); }`);
      lines.push(`    let __es_key = ${keyExpr};`);
      lines.push(`    if let Some(v) = ${cacheName}.with(|c| c.borrow().get(&__es_key).cloned()) { eig_memo_record("${escString(decl.name)}", true); return v; }`);
      lines.push(`    eig_memo_record("${escString(decl.name)}", false);`);
      lines.push(`    let __es_result = ${bodyName}(${argNames.join(', ')});`);
      lines.push(`    ${cacheName}.with(|c| { c.borrow_mut().insert(__es_key, __es_result.clone()); });`);
      lines.push('    __es_result');
      lines.push('}');
    } else {
      lines.push(`fn ${rustName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
    }
    lines.push('');
  }

  // ---- profiles ----
  const profileDecls = ast.decls.filter((d) => d.kind === 'Profile');
  const profileStruct = (name) => `EigProfile_${escIdent(name)}`;
  for (const prof of profileDecls) {
    const fields = prof.fields.map((f) => `${escIdent(f.name)}: ${rustTypeOf(f._type, `profile '${prof.name}' field '${f.name}'`)}`);
    lines.push('#[derive(Debug, Clone)]');
    if (fields.length === 0) {
      lines.push(`struct ${profileStruct(prof.name)} { _empty: u8 }`);
      lines.push(`fn eig_profile_${escIdent(prof.name)}() -> ${profileStruct(prof.name)} { ${profileStruct(prof.name)} { _empty: 0 } }`);
    } else {
      lines.push(`struct ${profileStruct(prof.name)} { ${fields.join(', ')} }`);
      const inits = prof.fields.map((f) => {
        const v = f._value;
        const lit = f._type.base === 'bool' ? String(v) : f._type.base === 'int' ? `${v}i64` : f64lit(v);
        return `${escIdent(f.name)}: ${lit}`;
      }).join(', ');
      lines.push(`fn eig_profile_${escIdent(prof.name)}() -> ${profileStruct(prof.name)} { ${profileStruct(prof.name)} { ${inits} } }`);
    }
    lines.push('');
  }

  // ---- space samplers (mirror solver.mjs enumerateSpace/sampleDim) ----
  for (const space of spaces.values()) {
    const sname = escIdent(space.name);
    lines.push(`fn eig_sample_${sname}() -> Vec<EigSpace_${sname}> {`);
    lines.push(`    let mut configs: Vec<EigSpace_${sname}> = Vec::new();`);
    lines.push(`    // seed with a placeholder row, overwritten field-by-field below`);
    lines.push(`    configs.push(EigSpace_${sname} { ${space.dims.map((d) => `${escIdent(d.name)}: ${defaultLiteral(d._type)}`).join(', ')} });`);
    for (const dim of space.dims) {
      const values = dimValues(dim, resolution);
      lines.push(`    { let vals: Vec<${rustTypeOf(dim._type, `dimension '${dim.name}'`)}> = ${values};`);
      lines.push(`      let mut next: Vec<EigSpace_${sname}> = Vec::new();`);
      lines.push(`      for base in &configs { for v in &vals { let mut c = base.clone(); c.${escIdent(dim.name)} = v.clone(); next.push(c); } }`);
      lines.push(`      configs = next; }`);
    }
    lines.push('    configs');
    lines.push('}');
    lines.push('');
  }

  // Integer modulo by zero is a runtime error in both engines. A literal
  // `% 0` is refused by the checker; a computed zero reaches this guard
  // (previously the interpreter produced NaN and Rust panicked with no
  // message the user could act on). Emitted unconditionally because `%`
  // appears in ordinary programs, not only in searches.
  lines.push('fn eig_mod(a: i64, b: i64) -> i64 { if b == 0 { panic!("integer modulo by zero"); } a % b }');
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
    // JSON numbers must be finite: non-finite f64 -> null (the same value
    // JSON.stringify produces for NaN/Infinity in the interpreter report).
    // -0.0 normalizes to 0.0 so the JSON number matches JSON.stringify in the
    // interpreter report (JSON.stringify(-0) is "0").
    lines.push('fn eig_json_f64(v: f64) -> String { let v = if v == 0.0 { 0.0 } else { v }; if v.is_finite() { format!("{:?}", v) } else { "null".to_string() } }');

    lines.push('');
  }

  // ---- searches ----
  // The subsampling helpers are emitted once, only when some search asks for
  // them, so a program that never subsamples carries no dead code.
  if (searches.some((d) => (d.strategy || {}).name === 'subsample')) {
    for (const line of subsampleHelpers()) lines.push(line);
  }
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    if (!space) throw new Error(`codegen: unknown space '${decl.space}'`);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const objectives = decl._objectives || decl.objectives || (decl.objective ? [decl.objective] : []);
    const objName = (o, j) => o._name || o.name || (j === 0 ? 'objective' : `objective_${j + 1}`);
    const dimNames = new Set(space.dims.map((d) => d.name));
    decl.subjectTo.forEach((cname) => {
      const c = constraints.get(cname);
      if (!c) throw new Error(`codegen: unknown constraint '${cname}'`);
      for (const e of cfgFieldsOf(c)) {
        if (!dimNames.has(e)) {
          throw new Error(`codegen: constraint '${cname}' reads cfg.${e}, which is not a dimension of space '${space.name}'`);
        }
      }
    });

    const profParam = decl.profile ? `, profile: &${profileStruct(decl.profile)}` : '';
    const profArg = decl.profile ? ', &profile' : '';
    decl.subjectTo.forEach((cname) => {
      const c = constraints.get(cname);
      // One function per *check*, not per constraint: the interpreter's evidence
      // record lists each check with its own result, and the native record must
      // be the same record, or the engines agree on the chosen configuration
      // while disagreeing on evidence (found by tests/differential.test.mjs).
      c.body.forEach((e, k) => {
        lines.push(`fn eig_check_${idx}_${escIdent(cname)}_${k}(cfg: &${structName}${profParam}) -> bool { ${expr(e)} }`);
      });
      const conj = c.body.length > 0
        ? c.body.map((_, k) => `eig_check_${idx}_${escIdent(cname)}_${k}(cfg${profArg})`).join(' && ')
        : 'true';
      lines.push(`fn eig_constraint_${idx}_${escIdent(cname)}(cfg: &${structName}${profParam}) -> bool { ${conj} }`);
    });
    objectives.forEach((o, j) => {
      lines.push(`fn eig_objective_${idx}_${j}(cfg: &${structName}${profParam}) -> f64 { (${expr(o.expr)}) as f64 }`);
    });
    lines.push(`fn eig_search_${idx}() -> (usize, usize, usize, Vec<(${structName}, [f64; ${objectives.length}])>, Option<String>) {`);
    lines.push(`    let all = eig_sample_${escIdent(space.name)}();`);
    lines.push(`    let total = all.len();`);
    const strat = decl.strategy || { name: 'grid', k: null };
    if (strat.name === 'subsample') {
      lines.push(`    let idx: Vec<usize> = eig_subsample_indices(total, ${strat.k});`);
    } else {
      lines.push(`    let idx: Vec<usize> = (0..total).collect();`);
    }
    lines.push(`    let considered = idx.len();`);
    if (decl.profile) lines.push(`    let profile = eig_profile_${escIdent(decl.profile)}();`);
    lines.push(`    let mut scored: Vec<(${structName}, [f64; ${objectives.length}])> = Vec::new();`);
    lines.push(`    for &cfgi in idx.iter() {`);
    lines.push(`        let cfg0 = &all[cfgi];`);
    for (const cname of decl.subjectTo) {
      lines.push(`        if !eig_constraint_${idx}_${escIdent(cname)}(cfg0${profArg}) { continue; }`);
    }
    lines.push(`        let values = [${objectives.map((o, j) => `eig_objective_${idx}_${j}(cfg0${profArg})`).join(', ')}];`);
    // Non-finite objectives are refused, not ranked. The message matches the
    // interpreter's byte for byte (src/solver.mjs) so parity is checkable.
    if (objectives.length > 0) {
      const objNames = objectives.map((o, j) => objName(o, j));
      lines.push(`        for (j, v) in values.iter().enumerate() {`);
      lines.push(`            if !v.is_finite() {`);
      lines.push(`                let names: [&str; ${objNames.length}] = [${objNames.map((n) => `"${escString(n)}"`).join(', ')}];`);
      lines.push(`                return (total, considered, scored.len(), Vec::new(), Some(format!("non-finite objective value for objective '{}' at configuration index {}; search refused", names[j], cfgi)));`);
      lines.push(`            }`);
      lines.push(`        }`);
    }
    lines.push(`        scored.push((cfg0.clone(), values));`);
    lines.push(`    }`);
    lines.push(`    let admissible = scored.len();`);
    if (decl.mode === 'one') {
      if (objectives.length > 0) {
        const cmp1 = objectives[0].dir === 'maximize' ? 'eig_cmp(a.1[0], b.1[0], true)' : 'eig_cmp(a.1[0], b.1[0], false)';
        lines.push(`    scored.sort_by(|a, b| ${cmp1});`);
      }
      lines.push(`    scored.truncate(1);`);
    } else if (decl.mode === 'pareto' && objectives.length > 0) {
      const ve = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.dir === 'maximize'}) != std::cmp::Ordering::Greater`).join(' && ');
      const strict = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.dir === 'maximize'}) == std::cmp::Ordering::Less`).join(' || ');
      lines.push(`    let mut front: Vec<(${structName}, [f64; ${objectives.length}])> = Vec::new();`);
      lines.push(`    for c in &scored {`);
      lines.push(`        let dominated = scored.iter().any(|o| (${ve}) && (${strict}));`);
      lines.push(`        if !dominated { front.push(c.clone()); }`);
      lines.push(`    }`);
      lines.push(`    front.sort_by(|a, b| {`);
      lines.push(`        let mut ord = std::cmp::Ordering::Equal;`);
      objectives.forEach((o, j) => {
        const cmp = `eig_cmp(a.1[${j}], b.1[${j}], ${o.dir === 'maximize'})`;
        lines.push(`        if ord == std::cmp::Ordering::Equal { ord = ${cmp}; }`);
      });
      lines.push(`        ord`);
      lines.push(`    });`);
      lines.push(`    scored = front;`);
    }
    if (decl.limit !== null && decl.limit !== undefined) {
      const lim = foldConstant(decl.limit);
      lines.push(`    scored.truncate(${lim}usize);`);
    }
    lines.push(`    (total, considered, admissible, scored, None)`);
    lines.push('}');
    lines.push('');
  });

  // ---- main ----
  lines.push('fn main() {');
  const hasUserMain = ast.decls.some((d) => (d.kind === 'Fn' || d.kind === 'Task') && d.name === 'main');
  if (hasUserMain) lines.push('    eig_user_main();');
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    const structName = `EigSpace_${escIdent(space.name)}`;
    lines.push(`    {`);
    lines.push(`        let (total, considered, admissible, result, search_error) = eig_search_${idx}();`);
    if (decl.profile) lines.push(`        let profile = eig_profile_${escIdent(decl.profile)}();`);
    // A refused search emits one JSON record carrying the error and exits
    // nonzero: no winner is reported for a selection that cannot be ranked.
    // The message contains only identifier characters, spaces, digits, ';'
    // and single quotes (built by codegen above), so it needs no JSON
    // escaping; keeping it interpolation-only avoids a fragile replace chain.
    lines.push(`        if let Some(e) = search_error {`);
    lines.push(`            println!("{{\\\"space\\\":\\\"${escString(decl.space)}\\\",\\\"profile\\\":${decl.profile ? `\\\"${escString(decl.profile)}\\\"` : 'null'},\\\"mode\\\":\\\"${escString(decl.mode)}\\\",\\\"resolution\\\":${resolution},\\\"error\\\":\\\"{}\\\"}}", e);`);
    lines.push(`            std::process::exit(1);`);
    lines.push(`        }`);
    lines.push(`        let mut js = String::new();`);
    lines.push(`        js.push_str("{\\"space\\":\\"${escString(decl.space)}\\",\\"profile\\":${decl.profile ? `\\"${escString(decl.profile)}\\"` : 'null'},\\"mode\\":\\"${escString(decl.mode)}\\",\\"resolution\\":${resolution},\\"total\\":");`);
    lines.push(`        js.push_str(&total.to_string());`);
    lines.push(`        js.push_str(",\\"considered\\":");`);
    lines.push(`        js.push_str(&considered.to_string());`);
    lines.push(`        js.push_str(",\\"admissible\\":");`);
    lines.push(`        js.push_str(&admissible.to_string());`);
    lines.push(`        js.push_str(",\\"returned\\":");`);
    lines.push(`        js.push_str(&result.len().to_string());`);
    // Evidence metadata mirroring the interpreter report (ESIR-v0.1 §7-§9):
    // the strategy and what it guarantees, the declared cost model and its
    // calibration, and the provenance of this run. Built as JSON here and
    // injected as one escaped literal so no hand-written escaping can drift.
    const strat = decl.strategy || { name: 'grid', k: null };
    const metaJson = JSON.stringify({
      strategy: strat.name,
      guarantee: strat.name === 'subsample' ? 'best_of_k_sampled_points' : 'optimal_over_sampled_points',
      sample: strat.name === 'subsample' ? { k: strat.k } : null,
      cost_model: decl.cost
        ? { name: decl.cost.name, unit: decl.cost.unit, calibration: decl.cost.calibration }
        : null,
      provenance: {
        backend: 'native',
        esir: ESIR_VERSION,
        resolution,
        profile: decl.profile || null,
        source: options.source || null,
      },
    }).slice(1, -1); // drop the outer braces: the record already has one open
    lines.push(`        js.push(',');`);
    lines.push(`        js.push_str("${escString(metaJson)}");`);
    lines.push(`        js.push_str(",\\"eigenstates\\":[");`);
    lines.push(`        for (i, (cfg, values)) in result.iter().enumerate() {`);
    lines.push(`            if i > 0 { js.push(','); }`);
    lines.push(`            js.push_str("{\\"config\\":{");`);
    space.dims.forEach((dim, di) => {
      if (di > 0) lines.push(`            js.push(',');`);
      const access = `cfg.${escIdent(dim.name)}`;
      if (dim._type.base === 'enum') {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":\\""); js.push_str(${access}); js.push('"');`);
      } else if (dim._type.base === 'real') {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":"); js.push_str(&eig_json_f64(${access}));`);
      } else {
        lines.push(`            js.push_str("\\"${escString(dim.name)}\\":"); js.push_str(&${access}.to_string());`);
      }
    });
    const objectives = decl._objectives || decl.objectives || (decl.objective ? [decl.objective] : []);
    const objName = (o, j) => o._name || o.name || (j === 0 ? 'objective' : `objective_${j + 1}`);
    lines.push(`            js.push_str("},\\"objective\\":");`);
    lines.push(`            js.push_str(&eig_json_f64(values.first().copied().unwrap_or(0.0)));`);
    lines.push(`            js.push_str(",\\"objectives\\":{");`);
    objectives.forEach((o, j) => {
      if (j > 0) lines.push(`            js.push(',');`);
      lines.push(`            js.push_str("\\"${escString(objName(o, j))}\\":");`);
      lines.push(`            js.push_str(&eig_json_f64(values[${j}]));`);
    });
    lines.push(`            js.push_str("},\\"constraint_results\\":[");`);
    decl.subjectTo.forEach((cname, ci) => {
      const c = constraints.get(cname);
      const callArg = decl.profile ? ', &profile' : '';
      // Evaluate every check exactly once and derive `allSatisfied` from those
      // results. Calling the conjunction *and* each check would evaluate the
      // predicate twice, which changes memo hit counts and broke engine parity
      // (caught by tests/native_parity.test.mjs).
      const arr = `eig_ck_${idx}_${ci}`;
      const calls = c.body.map((_, k) => `eig_check_${idx}_${escIdent(cname)}_${k}(cfg${callArg})`);
      lines.push(`            let ${arr}: [bool; ${Math.max(1, calls.length)}] = [${calls.length ? calls.join(', ') : 'true'}];`);
      if (ci > 0) lines.push(`            js.push(',');`);
      const head = `{"constraint":${JSON.stringify(cname)},"checks":[`;
      lines.push(`            js.push_str("${escString(head)}");`);
      c.body.forEach((e, k) => {
        if (k > 0) lines.push(`            js.push(',');`);
        const checkHead = `{"check":${JSON.stringify(describeExpr(e))},"satisfied":`;
        lines.push(`            js.push_str("${escString(checkHead)}"); js.push_str(&${arr}[${k}].to_string()); js.push('}');`);
      });
      lines.push(`            js.push_str("],\\"allSatisfied\\":");`);
      lines.push(`            js.push_str(&${arr}.iter().all(|b| *b).to_string());`);
      lines.push(`            js.push_str(",\\"evidenceKind\\":\\"runtime_check\\"}");`);
    });
    // Epistemic classification (ESIR-v0.1 §7): a constraint predicate that
    // returned true here is a runtime result for this run, never a proof.
    const classFragment = ',"classification":' + JSON.stringify(
      Object.fromEntries(decl.subjectTo.map((n) => [n, 'runtime_check'])));
    lines.push(`            js.push_str("]${escString(classFragment)}}");`);
    lines.push(`        }`);
    lines.push(`        js.push_str("]}");`);
    lines.push(`        println!("{}", js);`);
    lines.push(`    }`);
    void structName;
  });
  if (memoDecls.length > 0) lines.push('    eig_print_memo_stats();');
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

function defaultLiteral(t) {
  switch (t.base) {
    case 'real': return '0.0f64';
    case 'int': return '0i64';
    case 'bool': return 'false';
    case 'enum': return '""';
    default: return '0.0f64';
  }
}

// Rust expression for one dimension's sample values, mirroring
// solver.mjs sampleDim at the same resolution.
function dimValues(dim, resolution) {
  const t = dim._type;
  if (t.base === 'enum') {
    return `vec![${t.variants.map((v) => `"${escString(v)}"`).join(', ')}]`;
  }
  if (t.base === 'bool') return 'vec![false, true]';
  const lo = foldConstant(dim.bounds.lo);
  const hi = foldConstant(dim.bounds.hi);
  if (lo === null || hi === null) throw new Error(`codegen: dimension '${dim.name}' bounds must be constants`);
  if (t.base === 'real') {
    return `(0..=${resolution}i64).map(|i| ${f64lit(lo)} + (${f64lit(hi)} - ${f64lit(lo)}) * (i as f64) / (${resolution}.0f64)).collect::<Vec<f64>>()`;
  }
  if (t.base === 'int') {
    const loI = Math.ceil(lo);
    const hiI = Math.floor(hi);
    const out = [];
    if (hiI - loI + 1 <= resolution) {
      for (let i = loI; i <= hiI; i++) out.push(i);
    } else {
      for (let i = 0; i <= resolution; i++) {
        const v = Math.floor(loI + ((hiI - loI) * i) / resolution + 0.5);
        if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
      }
    }
    return `vec![${out.map((v) => `${v}i64`).join(', ')}]`;
  }
  throw new Error(`codegen: unsupported dimension type '${t.base}' for '${dim.name}'`);
}
