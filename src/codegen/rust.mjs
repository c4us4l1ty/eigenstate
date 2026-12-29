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

import { assertChecked } from '../check.mjs';
import { ESIR_VERSION, buildEsir, backendRefusals } from '../esir.mjs';
import { contractMessage } from '../contract.mjs';
import { effectiveBudget } from '../budget.mjs';
import { evidenceLineage } from '../lineage.mjs';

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
  assertChecked(ast);
  // Structure and metadata come from ESIR; expression bodies still travel as
  // AST nodes (the IR links them rather than copying them). Where the two
  // disagreed — objective names, strategy, sample budget, cost model — the IR
  // is now the single source, and `tests/codegen_snapshot.test.mjs` proves the
  // generated Rust is byte-identical to the pre-IR generator.
  const ir = options.ir || buildEsir(ast, { checked: true });
  // The supported subset is data, not a second walk: ESIR owns the table
  // (src/esir.mjs, `BACKEND_SUPPORT`) and reports what this backend cannot
  // lower, in first-use order. `eigenstate compile --support` prints the same
  // decision without compiling.
  const unsupported = (options.ir && options.ir.support.native.refused)
    || backendRefusals(ast, 'native');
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

  const transforms = module.transforms;

  let uniq = 0;
  const lines = [];
  lines.push('// Auto-generated by Eigenstate native backend (src/codegen/rust.mjs).');
  lines.push(`// Source: ${options.source || '(inline)'} · resolution: ${resolution}`);
  // `non_upper_case_globals` is here for the per-store `thread_local!`: a store
  // called `log` produces `EIG_STORE_log`, which Rust warns about on every
  // compile of every program that declares a lowercase store. Silence is the
  // right answer — the name is generated, not written by the author.
  lines.push('#![allow(dead_code, unused_mut, unreachable_code, non_upper_case_globals)]');
  lines.push('');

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
  function expr(node) {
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
        return `(${expr(node.l)} ${node.op} ${expr(node.r)})`;
      }
      case 'field': return `${expr(node.obj)}.${escIdent(node.name)}`;
      case 'recordlit': {
        const fs = node.fields.map((f) => `${escIdent(f.name)}: ${expr(f.e)}`).join(', ');
        return `${escIdent(node.name)} { ${fs} }`;
      }
      case 'call': case 'builtin': return callExpr(node);
      case 'arraylit': return `[${node.elems.map(expr).join(', ')}]`;
      // Reads go through a checked helper so an out-of-range index is the same
      // error in both engines (the interpreter throws; this panics with the
      // identical message) rather than a Rust panic with its own wording.
      case 'index': return `eig_index_get(&${expr(node.obj)}, ${expr(node.idx)})`;
      // `replay log` as a value: the chain head as an int (docs/ESIR-v0.2.md §1.23).
      case 'replay': return `eig_store_replay("${escString(node.store)}")`;
      // These lower into the IR (the language has them) but this backend does
      // not emit them; the refusal table stops such a program before it gets
      // here, so reaching this case would be a bug in `support.native`.
      case 'svcmethod': case 'range':
        throw new Error(`codegen: '${node.k}' is in the IR but not lowered by this backend — the refusal table should have caught it`);
      default:
        throw new Error(`codegen: cannot lower expression kind '${node.k}'`);
    }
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
      // Record arguments are cloned at the call site: Eigenstate values are
      // reusable after a call (value semantics), Rust moves by default.
      return `${escIdent(name)}(${node.args.map((a, i) => (node.argTypes[i]?.base === 'record' ? `(${expr(a)}).clone()` : expr(a))).join(', ')})`;
    }
    const args = node.args.map(expr);
    switch (name) {
      case 'abs': return `(${args[0]}).abs()`;
      case 'min': return `(${args[0]}).min(${args[1]})`;
      case 'max': return `(${args[0]}).max(${args[1]})`;
      case 'floor': case 'ceil': case 'round': {
        const inner = node.argTypes[0]?.base === 'int' ? `(${args[0]} as f64)` : `(${args[0]})`;
        return `${inner}.${name}() as i64`;
      }
      case 'sqrt': return `(${args[0]}).sqrt()`;
      case 'pow': {
        const k = foldedNumber(node.args[1]);
        if (k !== null && Number.isInteger(k)) return `(${args[0]}).powi(${k})`;
        return `(${args[0]}).powf(${args[1]} as f64)`;
      }
      case 'sin': case 'cos': case 'exp': case 'log':
        return `(${args[0]}).${name}()`;
      case 'print': return `{ let __es_p = ${args[0]}; println!("{}", __es_p); __es_p }`;
      default:
        throw new Error(`codegen: builtin '${name}' has no native lowering`);
    }
  }

  // ---- statements (IR nodes) ----
  function stmt(node, depth) {
    const pad = '    '.repeat(depth);
    switch (node.k) {
      case 'let': {
        const t = rustTypeOf(node.t, `let '${node.name}'`);
        return `${pad}let mut ${escIdent(node.name)}${t ? `: ${t}` : ''} = ${expr(node.e)};`;
      }
      case 'assign': return `${pad}${escIdent(node.name)} = ${expr(node.e)};`;
      case 'indexassign':
        // Both the index and the value may read the array being written
        // (`a[0] = a[1] + 1`), and Rust forbids borrowing it immutably while
        // it is borrowed mutably. Evaluate both into temporaries in a block
        // first: same semantics, no borrow conflict.
        return `${pad}{ let __es_i = ${expr(node.idx)}; let __es_v = ${expr(node.e)}; `
          + `eig_index_set(&mut ${escIdent(node.name)}, __es_i, __es_v); }`;
      case 'expr': return `${pad}${expr(node.e)};`;
      // `replay log` on its own line: the chain is verified (and the run stops
      // with the same sentence as the interpreter if it does not), and the head
      // is discarded, exactly as the interpreter discards the statement's value.
      case 'replay': return `${pad}let _ = eig_store_replay("${escString(node.store)}");`;
      case 'print': {
        // `{:?}` for a record: the interpreter prints the value, and Rust's
        // Display is not implemented for generated structs.
        const fmt = node.t?.base === 'record' ? '{:?}' : '{}';
        return `${pad}println!("${fmt}", ${expr(node.e)});`;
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
      case 'while':
        return `${pad}while ${expr(node.test)} {\n${block(node.body, depth + 1)}\n${pad}}`;
      case 'for': {
        if (node.iter.k !== 'range') {
          throw new Error('codegen: for-loop over a non-range value is not supported by the native backend');
        }
        const id = uniq++;
        const lo = `__es_lo_${id}`;
        const hi = `__es_hi_${id}`;
        const body = block(node.body, depth + 2);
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
      if (st.k === 'assign' || st.k === 'indexassign') out.add(st.name);
      if (st.k === 'if') { assignedIn(st.then, out); assignedIn(st.else, out); }
      if (st.k === 'while' || st.k === 'for') assignedIn(st.body, out);
    }
    return out;
  };

  let memoIndex = 0;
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
      const cacheName = `EIG_MEMO_CACHE_${memoIndex++}`;
      const retInner = retT ? retT.slice(4) : '()';
      const argNames = decl.parameters.map((p) => escIdent(p.name));
      const keyExpr = argNames.length === 0
        ? 'String::new()'
        : `format!("${argNames.map(() => '{:?}').join('|')}", ${argNames.join(', ')})`;
      lines.push(`fn ${bodyName}(${params})${retT} {\n${bodyLines}${tail}\n}`);
      const memoName = contract ? innerName : rustName;
      lines.push(`fn ${memoName}(${params})${retT} {`);
      lines.push(`    thread_local! { static ${cacheName}: RefCell<HashMap<String, ${retInner}>> = RefCell::new(HashMap::new()); }`);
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
    lines.push(`fn eig_grid_at_${sname}(g: &EigGrid_${sname}, mut i: usize) -> EigSpace_${sname} {`);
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
    lines.push('');
  }

  // Integer modulo by zero is a runtime error in both engines. A literal
  // `% 0` is refused by the checker; a computed zero reaches this guard
  // (previously the interpreter produced NaN and Rust panicked with no
  // message the user could act on). Emitted unconditionally because `%`
  // appears in ordinary programs, not only in searches.
  lines.push('fn eig_mod(a: i64, b: i64) -> i64 { if b == 0 { panic!("integer modulo by zero"); } a % b }');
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
    lines.push('fn eig_store_fail(msg: &str) -> ! { eprintln!("{}", msg); std::process::exit(1); }');
    lines.push('fn eig_store_verify(name: &str, lines: &[String]) -> (usize, String) {');
    lines.push('    let mut prev = "--------".to_string();');
    lines.push('    let mut head = "--------".to_string();');
    lines.push('    let mut count = 0usize;');
    lines.push('    for (i, line) in lines.iter().enumerate() {');
    lines.push('        let parts: Vec<&str> = line.trim().split(\' \').collect();');
    lines.push('        if parts.len() != 5 { eig_store_fail(&format!("store \'{}\': unreadable record at record {}", name, i + 1)); }');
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

  // Bounds checks with the interpreter's exact wording. Rust's own panic is
  // equally fatal but says something different, and a divergence in an error
  // message is still a divergence. Emitted only for programs that index, so
  // the prelude of every other program stays byte-identical.
  const stmtUsesArray = (stmts) => (stmts || []).some((st) => {
    if (!st || typeof st !== 'object') return false;
    if (st.k === 'index' || st.k === 'indexassign' || st.k === 'arraylit') return true;
    const kids = [st.e, st.idx, st.expr, st.test, st.obj, st.l, st.r]
      .concat(st.then || [], st.else || [], st.body || [], st.elems || []);
    return kids.some((x) => (x && x.k ? stmtUsesArray([x]) : false));
  });
  const needsIndex = transforms.some((t) => stmtUsesArray(t.body));
  if (needsIndex) {
    lines.push('fn eig_index_get<T: Copy>(a: &[T], i: i64) -> T {');
    lines.push('    if i < 0 || i as usize >= a.len() { panic!("index {} is out of bounds for an array of length {}", i, a.len()); }');
    lines.push('    a[i as usize]');
    lines.push('}');
    lines.push('fn eig_index_set<T: Copy>(a: &mut [T], i: i64, v: T) {');
    lines.push('    if i < 0 || i as usize >= a.len() { panic!("index {} is out of bounds for an array of length {}", i, a.len()); }');
    lines.push('    a[i as usize] = v;');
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
  if (searches.some((d) => d.strategy === 'subsample')) {
    for (const line of subsampleHelpers()) lines.push(line);
  }
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    if (!space) throw new Error(`codegen: unknown space '${decl.space}'`);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const objectives = decl.objectives;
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
    const profArg = decl.profile ? ', &profile' : '';
    decl.constraints.forEach((cname) => {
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
    lines.push(`fn eig_search_${idx}() -> (usize, usize, usize, Vec<(${structName}, [f64; ${objectives.length}])>, Option<String>) {`);
    lines.push(`    let grid = eig_grid_${escIdent(space.name)}();`);
    lines.push(`    let total = eig_grid_len_${escIdent(space.name)}(&grid);`);
    const strat = { name: decl.strategy, k: decl.sampleBudget };
    if (strat.name === 'subsample') {
      lines.push(`    let idx: Vec<usize> = eig_subsample_indices(total, ${strat.k});`);
    } else {
      lines.push(`    let idx: Vec<usize> = (0..total).collect();`);
    }
    lines.push(`    let considered = idx.len();`);
    if (decl.profile) lines.push(`    let profile = eig_profile_${escIdent(decl.profile)}();`);
    lines.push(`    let mut scored: Vec<(${structName}, [f64; ${objectives.length}])> = Vec::new();`);
    lines.push(`    for &cfgi in idx.iter() {`);
    if (budget) {
      // Before the configuration is read, exactly where the interpreter counts.
      lines.push('        let __es_used = eig_budget_take();');
      lines.push(`        if __es_used > ${budget.limit}u64 {`);
      lines.push('            return (total, considered, scored.len(), Vec::new(), Some(eig_budget_message(__es_used)));');
      lines.push('        }');
    }
    lines.push(`        let cfg0 = &eig_grid_at_${escIdent(space.name)}(&grid, cfgi);`);
    for (const cname of decl.constraints) {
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
        const cmp1 = objectives[0].direction === 'maximize' ? 'eig_cmp(a.1[0], b.1[0], true)' : 'eig_cmp(a.1[0], b.1[0], false)';
        lines.push(`    scored.sort_by(|a, b| ${cmp1});`);
      }
      lines.push(`    scored.truncate(1);`);
    } else if (decl.mode === 'pareto' && objectives.length > 0) {
      const ve = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.direction === 'maximize'}) != std::cmp::Ordering::Greater`).join(' && ');
      const strict = objectives.map((o, j) => `eig_cmp(o.1[${j}], c.1[${j}], ${o.direction === 'maximize'}) == std::cmp::Ordering::Less`).join(' || ');
      lines.push(`    let mut front: Vec<(${structName}, [f64; ${objectives.length}])> = Vec::new();`);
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
    lines.push(`    (total, considered, admissible, scored, None)`);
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
  const hasUserMain = transforms.some((t) => t.name === 'main');
  if (hasUserMain) lines.push('    eig_user_main();');
  searches.forEach((decl, idx) => {
    const space = spaces.get(decl.space);
    const structName = `EigSpace_${escIdent(space.name)}`;
    const irSearch = ir.module.searches[idx];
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
    const metaJson = JSON.stringify({
      strategy: irSearch.strategy,
      guarantee: irSearch.guarantee,
      sample: irSearch.strategy === 'subsample' ? { k: irSearch.sampleBudget } : null,
      cost_model: irSearch.objectives.length > 0 && irSearch.objectives[0].costModel
        ? {
          name: irSearch.objectives[0].costModel,
          unit: irSearch.objectives[0].unit,
          calibration: irSearch.objectives[0].calibration,
        }
        : null,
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
    lines.push(`        js.push(',');`);
    lines.push(`        js.push_str("${escString(metaJson)}");`);
    lines.push(`        js.push_str(",\\"eigenstates\\":[");`);
    lines.push(`        for (i, (cfg, values)) in result.iter().enumerate() {`);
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
    decl.constraints.forEach((cname, ci) => {
      const c = constraints.get(cname);
      const callArg = decl.profile ? ', &profile' : '';
      // Evaluate every check exactly once and derive `allSatisfied` from those
      // results. Calling the conjunction *and* each check would evaluate the
      // predicate twice, which changes memo hit counts and broke engine parity
      // (caught by tests/native_parity.test.mjs).
      const arr = `eig_ck_${idx}_${ci}`;
      const calls = c.predicates.map((_, k) => `eig_check_${idx}_${escIdent(cname)}_${k}(cfg${callArg})`);
      lines.push(`            let ${arr}: [bool; ${Math.max(1, calls.length)}] = [${calls.length ? calls.join(', ') : 'true'}];`);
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
      lines.push(`            js.push_str(",\\"evidenceKind\\":\\"runtime_check\\"}");`);
    });
    // Epistemic classification (ESIR-v0.1 §7): a constraint predicate that
    // returned true here is a runtime result for this run, never a proof.
    const classFragment = ',"classification":' + JSON.stringify(
      Object.fromEntries(decl.constraints.map((n) => [n, 'runtime_check'])));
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

// Rust expression for one dimension's sample values, mirroring
// solver.mjs sampleDim at the same resolution.
//
// The dimension is an *IR* dimension: its type is a resolved type and its
// bounds are already folded numbers (the IR carries `bounds: [lo, hi]`), because
// a backend that has to re-fold a bounds expression is looking at the AST again.
function dimValues(dim, resolution) {
  const t = dim.type;
  if (t.base === 'enum') {
    return `vec![${(dim.variants || []).map((v) => `"${escString(v)}"`).join(', ')}]`;
  }
  if (t.base === 'bool') return 'vec![false, true]';
  const [lo, hi] = dim.bounds || [];
  if (lo === null || lo === undefined || hi === null || hi === undefined) {
    throw new Error(`codegen: dimension '${dim.name}' bounds must be constants`);
  }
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
