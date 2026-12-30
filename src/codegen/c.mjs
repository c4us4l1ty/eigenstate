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
//   * profiles (a struct of folded constants) and every objective expression the
//     Rust backend's expression printer handles, except the builtins it refuses.
//
// It does not lower: functions and tasks (there is no statement emitter here),
// records, arrays, budgets, contracts, stores, memoisation, services, race/par,
// scope, `subsample` and `certify`. Each of those is a refusal with its name, not
// a silently different program.
//
// The numbers must match the interpreter, and the *sampling rule* is the thing
// that decides whether they do: `src/codegen/sampling.mjs` computes the sample
// list once and both backends print it. `tests/backend_conformance.test.mjs`
// runs the same obligations against every backend, so the claim "a backend can
// be written against ESIR alone" is checked rather than asserted.

import { buildEsir, assertCheckedAst, assertCheckedIr } from '../esir.mjs';
import { evidenceLineage } from '../lineage.mjs';
import { dimSamples } from './sampling.mjs';

const ESIR_VERSION = '0.2.0';

/** A C identifier from an Eigenstate name. */
function escIdent(name) {
  return String(name).replace(/[^A-Za-z0-9_]/g, '_');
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
  if (type.base === 'enum') return 'const char *';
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

  // ---- expression printers (IR nodes only) ----
  const profileOf = (decl) => decl.profile;

  function num(node, decl) {
    switch (node.k) {
      case 'num': {
        const t = node.t || {};
        if (t.base === 'int' || (Number.isInteger(node.v) && t.dimension === undefined)) {
          return `((double)${Number.isInteger(node.v) ? `${node.v}LL` : cDouble(node.v)})`;
        }
        return `((double)${cDouble(node.v)})`;
      }
      case 'const': return '((double)M_PI)';
      case 'cast': return num(node.e, decl);
      case 'convert': {
        if (!Number.isFinite(node.factor)) throw new Error('codegen: unit conversion factor is not finite');
        return `((${num(node.e, decl)}) * ${cDouble(node.factor)})`;
      }
      case 'unary':
        if (node.op === '-') return `(-(${num(node.e, decl)}))`;
        throw new Error(`codegen: unary '${node.op}' has no C lowering`);
      case 'binary': {
        const op = node.op;
        if (op === '%') {
          // Integer remainder: exact in both languages when both sides are
          // integers, which is the only form the checker admits.
          if (!(node.lt && node.lt.base === 'int' && node.rt && node.rt.base === 'int')) {
            throw new Error("codegen: '%' on non-integer operands has no C lowering");
          }
          return `((double)(${intExpr(node.l, decl)} % ${intExpr(node.r, decl)}))`;
        }
        if (['+', '-', '*', '/'].includes(op)) {
          return `((${num(node.l, decl)}) ${op} (${num(node.r, decl)}))`;
        }
        throw new Error(`codegen: operator '${op}' has no C lowering in an arithmetic position`);
      }
      case 'field': {
        const obj = node.obj;
        if (obj && obj.k === 'ident' && obj.name === 'cfg') {
          return `((double)cfg->${escIdent(node.name)})`;
        }
        if (obj && obj.k === 'ident' && obj.name === 'profile') {
          if (!profileOf(decl)) throw new Error(`codegen: objective reads profile.${node.name} but the search declares no profile`);
          return `((double)profile.${escIdent(node.name)})`;
        }
        throw new Error(`codegen: field access '.${node.name}' has no C lowering`);
      }
      case 'builtin': {
        const name = node.name;
        const a = () => num(node.args[0], decl);
        const b = () => num(node.args[1], decl);
        switch (name) {
          case 'abs': return `fabs(${a()})`;
          case 'min': return `eig_min(${a()}, ${b()})`;
          case 'max': return `eig_max(${a()}, ${b()})`;
          case 'sqrt': return `sqrt(${a()})`;
          case 'floor': return `((double)((int64_t)floor(${a()})))`;
          case 'ceil': return `((double)((int64_t)ceil(${a()})))`;
          case 'sin': return `sin(${a()})`;
          case 'cos': return `cos(${a()})`;
          case 'exp': return `exp(${a()})`;
          case 'log': return `log(${a()})`;
          case 'pow': {
            const k = foldedNumber(node.args[1]);
            if (k !== null && Number.isInteger(k) && Math.abs(k) <= 64) return `eig_powi(${a()}, ${k})`;
            throw new Error('codegen: pow in C needs a literal integer exponent (|n| <= 64)');
          }
          default:
            throw new Error(`codegen: builtin '${name}' has no C lowering`);
        }
      }
      default:
        throw new Error(`codegen: '${node.k}' has no C lowering in an arithmetic position`);
    }
  }

  function intExpr(node, decl) {
    if (node.k === 'num' && Number.isInteger(node.v)) return `${node.v}LL`;
    if (node.k === 'field') {
      const obj = node.obj;
      if (obj && obj.k === 'ident' && obj.name === 'cfg') return `cfg->${escIdent(node.name)}`;
      if (obj && obj.k === 'ident' && obj.name === 'profile') return `profile.${escIdent(node.name)}`;
    }
    if (node.k === 'cast') return intExpr(node.e, decl);
    if (node.k === 'binary' && ['+', '-', '*', '%'].includes(node.op)) {
      return `(${intExpr(node.l, decl)} ${node.op} ${intExpr(node.r, decl)})`;
    }
    throw new Error(`codegen: '${node.k}' has no integer C lowering`);
  }

  function cond(node, decl) {
    switch (node.k) {
      case 'bool': return node.v ? 'true' : 'false';
      case 'unary':
        if (node.op === '!') return `(!${cond(node.e, decl)})`;
        throw new Error(`codegen: unary '${node.op}' has no C lowering in a condition`);
      case 'binary': {
        const op = node.op;
        if (['<', '<=', '>', '>=', '==', '!='].includes(op)) {
          if (node.lt && node.lt.base === 'int' && node.rt && node.rt.base === 'int'
              && op !== '==' && op !== '!=') {
            return `(${intExpr(node.l, decl)} ${op} ${intExpr(node.r, decl)})`;
          }
          if (op === '==' || op === '!=') {
            // Enum variants compare as strings; numbers compare as doubles. The
            // IR says which, and the C type follows from it rather than from a
            // guess about the operand.
            if (node.lt && node.lt.base === 'enum') return `(strcmp(${enumExpr(node.l, decl)}, ${enumExpr(node.r, decl)}) ${op === '==' ? '==' : '!='} 0)`;
            if (node.lt && node.lt.base === 'int' && node.rt && node.rt.base === 'int') {
              return `(${intExpr(node.l, decl)} ${op} ${intExpr(node.r, decl)})`;
            }
            return `((${num(node.l, decl)}) ${op} (${num(node.r, decl)}))`;
          }
          return `((${num(node.l, decl)}) ${op} (${num(node.r, decl)}))`;
        }
        if (op === '&&') return `(${cond(node.l, decl)} && ${cond(node.r, decl)})`;
        if (op === '||') return `(${cond(node.l, decl)} || ${cond(node.r, decl)})`;
        throw new Error(`codegen: operator '${op}' has no C lowering in a condition`);
      }
      default:
        throw new Error(`codegen: '${node.k}' has no C lowering in a condition`);
    }
  }

  function enumExpr(node, decl) {
    if (node.k === 'enumlit') return `"${cString(node.variant)}"`;
    if (node.k === 'field') return `cfg->${escIdent(node.name)}`;
    throw new Error(`codegen: '${node.k}' is not an enum value in C`);
  }

  // ---- preamble ----
  lines.push('/* Generated by Eigenstate (C backend). Do not edit. */');
  lines.push('#include <stdio.h>');
  lines.push('#include <stdlib.h>');
  lines.push('#include <string.h>');
  lines.push('#include <math.h>');
  lines.push('#include <stdint.h>');
  lines.push('#include <stdbool.h>');
  lines.push('');
  lines.push('static double eig_min(double a, double b) { return a < b ? a : b; }');
  lines.push('static double eig_max(double a, double b) { return a > b ? a : b; }');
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
  // JSON numbers, the same normalisation the Rust backend applies: -0 prints as
  // 0 and a non-finite value prints as null, so a record that came out of a
  // broken run is still parseable and says "null" rather than "nan".
  lines.push('static void eig_pf64(double v) {');
  lines.push('    if (!isfinite(v)) { fputs("null", stdout); return; }');
  lines.push('    if (v == 0.0) v = 0.0;');
  lines.push('    printf("%.17g", v);');
  lines.push('}');
  lines.push('static int eig_cmp(double a, double b, bool maximize) {');
  lines.push('    int c = (a < b) ? -1 : ((a > b) ? 1 : 0);');
  lines.push('    return maximize ? -c : c;');
  lines.push('}');
  lines.push('');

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
      dims.push({ name: dim.name, ident: escIdent(dim.name), arr, len: samples.values.length });
    }
    dimLists.set(space.name, dims);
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
        lines.push(`static bool ${constraintFn(idx, cname, ci, k)}(const ${structName} *cfg${profArg}) { return ${cond(pred, decl)}; }`);
      });
      lines.push(`static bool eig_constraint_${idx}_${ci}(const ${structName} *cfg${profArg}) { return ${c.predicates.map((_, k) => `${constraintFn(idx, cname, ci, k)}(cfg${decl.profile ? ', profile' : ''})`).join(' && ') || 'true'}; }`);
    });
    decl.objectives.forEach((o, j) => {
      lines.push(`static double eig_objective_${idx}_${j}(const ${structName} *cfg${profArg}) { return ${num(o.expr, decl)}; }`);
    });
    lines.push('');
  });

  // ---- searches ----
  const jsonHead = (decl, idx) => {
    const irSearch = m.searches[idx];
    const meta = {
      strategy: irSearch.strategy,
      guarantee: irSearch.guarantee,
      sample: null,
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
    const objectives = decl.objectives;
    const N = objectives.length;
    const profArg = decl.profile ? `, EigProfile_${escIdent(decl.profile)} profile` : '';
    const profCall = decl.profile ? ', profile' : '';
    const meta = jsonHead(decl, idx);
    const cachePlan = activeCReusePlan(decl, space);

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
    lines.push('    size_t considered = total;');
    lines.push(`    ${structName} *rows = malloc(sizeof(${structName}) * (total ? total : 1));`);
    lines.push(`    double *vals = malloc(sizeof(double) * ${Math.max(1, N)} * (total ? total : 1));`);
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
        lines.push(`    unsigned char *eig_cache_valid_${idx}_${ci} = calloc(total ? total : 1, 1);`);
        lines.push(`    unsigned char *eig_cache_all_${idx}_${ci} = calloc(total ? total : 1, 1);`);
        lines.push(`    unsigned char *eig_cache_checks_${idx}_${ci} = calloc(total ? total : 1, ${stride});`);
        lines.push(`    size_t eig_reuse_hits_${idx}_${ci} = 0;`);
        lines.push(`    size_t eig_reuse_misses_${idx}_${ci} = 0;`);
        lines.push(`    if (!eig_cache_valid_${idx}_${ci} || !eig_cache_all_${idx}_${ci} || !eig_cache_checks_${idx}_${ci}) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }`);
      }
      lines.push(`    unsigned char *eig_evidence_checks_${idx} = calloc(total ? total : 1, ${Math.max(1, checkCount)});`);
      lines.push(`    unsigned char *eig_evidence_reused_${idx} = calloc(total ? total : 1, ${Math.max(1, constraintCount)});`);
      lines.push(`    unsigned char *eig_evidence_all_${idx} = calloc(total ? total : 1, ${Math.max(1, constraintCount)});`);
      lines.push(`    if (!eig_evidence_checks_${idx} || !eig_evidence_reused_${idx} || !eig_evidence_all_${idx}) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }`);
    }
    lines.push('    size_t admissible = 0;');
    // Nested enumeration, first dimension outermost, last innermost: the last
    // dimension varies fastest, exactly the order the Rust grid decodes.
    const loop = (d) => {
      const indent = '    ' + '    '.repeat(d);
      if (d === dims.length) {
        lines.push(`${indent}{`);
        const idxExpr = dims.map((dim, k) => `i_${dim.ident} * ${dims.slice(k + 1).map((o) => `${o.arr}_len`).join(' * ') || '1'}`).join(' + ');
        lines.push(`${indent}    size_t cfgi = ${idxExpr};`);
        lines.push(`${indent}    ${structName} cfg = { ${dims.map((dim) => `.${dim.ident} = ${dim.arr}[i_${dim.ident}]`).join(', ')} };`);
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
        return;
      }
      const dim = dims[d];
      lines.push(`${indent}for (size_t i_${dim.ident} = 0; i_${dim.ident} < ${dim.arr}_len; i_${dim.ident}++) {`);
      loop(d + 1);
      lines.push(`${indent}}`);
    };
    if (dims.length === 0) throw new Error(`codegen: the C backend needs a space with at least one dimension`);
    loop(0);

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
      else lines.push(`        eig_pf64(rows[rowi].${dim.ident});`);
    });
    lines.push('        fputs("},\\"objective\\":", stdout);');
    lines.push(`        eig_pf64(${N > 0 ? `vals[rowi * ${N}]` : '0.0'});`);
    lines.push('        fputs(",\\"objectives\\":{", stdout);');
    objectives.forEach((o, j) => {
      if (j > 0) lines.push('        fputc(\',\', stdout);');
      lines.push(`        fputs("\\"${cString(o.name)}\\":", stdout);`);
      lines.push(`        eig_pf64(vals[rowi * ${N} + ${j}]);`);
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

  // ---- main ----
  lines.push('int main(void) {');
  searches.forEach((decl, idx) => {
    lines.push(`    eig_search_${idx}();`);
  });
  lines.push('    return 0;');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}
