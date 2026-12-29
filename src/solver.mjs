// Eigenstate — Solver
// Searches a declared design space subject to constraints, optimizes an
// objective, and returns eigenstates (extremal configurations) with
// evidence. This is the engine that goes beyond Rattle (which proves one
// program) and Blood (which checks one program): it searches across the
// space of programs and returns a ranked, auditable set of admissible
// extremal points.

import { evalExpr, RuntimeError, truthy } from './runtime.mjs';

// ---------------------------------------------------------------------------
// Dimension sampling / enumeration
// ---------------------------------------------------------------------------

export function enumerateSpace(space, resolution = 16) {
  const configs = [{}];
  for (const dim of space.dims) {
    const next = [];
    const values = sampleDim(dim, resolution);
    for (const base of configs) {
      for (const v of values) next.push({ ...base, [dim.name]: v });
    }
    configs.length = 0;
    configs.push(...next);
  }
  return configs;
}

function sampleDim(dim, resolution) {
  // enum dims store their variants as { enum: [...] } rather than a string type
  if (dim.type && dim.type.enum) return dim.type.enum;
  switch (dim.type) {
    case 'bool': return [false, true];
    case 'int': {
      // Resolution-aware sampling, shared verbatim with the Rust codegen
      // (src/codegen/rust.mjs): a range with at most `resolution` integers
      // is enumerated exactly; a larger range is sampled at `resolution`
      // intervals (endpoints included, deduplicated), rounding half up via
      // floor(x + 0.5) so every backend derives identical values.
      const lo = Math.ceil(evalBound(dim.bounds.lo));
      const hi = Math.floor(evalBound(dim.bounds.hi));
      const out = [];
      if (hi - lo + 1 <= Math.max(1, Math.floor(resolution))) {
        for (let i = lo; i <= hi; i++) out.push(i);
      } else {
        const steps = Math.max(1, Math.floor(resolution));
        for (let i = 0; i <= steps; i++) {
          const v = Math.floor(lo + ((hi - lo) * i) / steps + 0.5);
          if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
        }
      }
      return out;
    }
    case 'real': {
      const lo = Number(evalBound(dim.bounds.lo));
      const hi = Number(evalBound(dim.bounds.hi));
      const out = [];
      const steps = Math.max(1, Math.floor(resolution));
      for (let i = 0; i <= steps; i++) out.push(lo + ((hi - lo) * i) / steps);
      return out;
    }
    default: return [];
  }
}

function evalBound(node) {
  if (node.kind === 'Number') return node.value;
  if (node.kind === 'Unary' && node.op === '-') return -evalBound(node.operand);
  if (node.kind === 'Binary') {
    const l = evalBound(node.left);
    const r = evalBound(node.right);
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return l / r;
      case '%': return l % r;
      default: return 0;
    }
  }
  return 0;
}

// Constant-fold a bounds/limit expression. Exported for the checker, which
// requires space bounds and search limits to be compile-time constants so
// the interpreter and the native backend sample identical grids.
export function foldConstant(node) {
  if (!node) return null;
  if (node.kind === 'Number') return node.value;
  if (node.kind === 'Unary' && node.op === '-') {
    const v = foldConstant(node.operand);
    return v === null ? null : -v;
  }
  if (node.kind === 'Binary') {
    const l = foldConstant(node.left);
    const r = foldConstant(node.right);
    if (l === null || r === null) return null;
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r === 0 ? null : l / r;
      case '%': return r === 0 ? null : l % r;
      default: return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Constraint checking
// ---------------------------------------------------------------------------

export async function isAdmissible(cfg, constraintNames, env, rt) {
  const e = { cfg, ...env };
  for (const name of constraintNames) {
    const c = rt.constraints.get(name);
    if (!c) throw new RuntimeError(`Unknown constraint '${name}'`);
    for (const expr of c.body) {
      const v = await evalExpr(expr, e, rt.services, rt);
      if (!truthy(v)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Objective evaluation
// ---------------------------------------------------------------------------

export async function evaluateObjective(cfg, objective, env, rt) {
  const e = { cfg, ...env };
  return Number(await evalExpr(objective.expr, e, rt.services, rt));
}

export async function evaluateObjectives(cfg, objectives, env, rt) {
  const out = [];
  for (const objective of objectives) {
    out.push(await evaluateObjective(cfg, objective, env, rt));
  }
  return out;
}

export function objectiveName(objective, index) {
  return objective.name || (index === 0 ? 'objective' : `objective_${index + 1}`);
}

// ---------------------------------------------------------------------------
// Pareto dominance (multi-objective)
// ---------------------------------------------------------------------------

// a dominates b iff a is at least as good as b on every objective
// (respecting each objective's direction) and strictly better on one.
// With a single objective this reduces to the previous semantics.
function dominates(aValues, bValues, objectives) {
  let strict = false;
  for (let i = 0; i < objectives.length; i++) {
    const a = aValues[i];
    const b = bValues[i];
    if (objectives[i].dir === 'maximize') {
      if (a < b) return false;
      if (a > b) strict = true;
    } else {
      if (a > b) return false;
      if (a < b) strict = true;
    }
  }
  return strict;
}

function compareValues(aValues, bValues, objectives) {
  for (let i = 0; i < objectives.length; i++) {
    const a = aValues[i];
    const b = bValues[i];
    if (a === b) continue;
    const less = objectives[i].dir === 'maximize' ? a > b : a < b;
    return less ? -1 : 1;
  }
  return 0;
}

function paretoFront(candidates, objectives) {
  const out = [];
  for (const c of candidates) {
    let dominated = false;
    for (const other of candidates) {
      if (other === c) continue;
      if (dominates(other.values, c.values, objectives)) { dominated = true; break; }
    }
    if (!dominated) out.push(c);
  }
  out.sort((a, b) => compareValues(a.values, b.values, objectives));
  return out;
}

// ---------------------------------------------------------------------------
// The eigenstate search
// ---------------------------------------------------------------------------

export async function solveEigenstate(decl, rt, options = {}) {
  const space = rt.spaces.get(decl.space);
  if (!space) throw new RuntimeError(`Unknown space '${decl.space}'`);
  const resolution = options.resolution ?? 16;
  const objectives = decl.objectives || (decl.objective ? [decl.objective] : []);

  // Profile (P): a named bundle of constants readable as `profile.<field>`
  // inside constraints and objectives for this search.
  let profileValues = null;
  if (decl.profile) {
    const prof = rt.profiles.get(decl.profile);
    if (!prof) throw new RuntimeError(`Unknown profile '${decl.profile}'`);
    profileValues = prof.values;
  }

  // 1. enumerate the design space
  const all = enumerateSpace(space, resolution);

  // Collect enum variant names so constraints can reference them as literals
  // (e.g. `cfg.kind == fast`).
  const env = {};
  for (const dim of space.dims) {
    if (dim.type && dim.type.enum) {
      for (const v of dim.type.enum) env[v] = v;
    }
  }
  if (profileValues) env.profile = profileValues;

  // 2. filter by constraints -> admissible set
  const admissible = [];
  for (const cfg of all) {
    if (await isAdmissible(cfg, decl.subjectTo, env, rt)) admissible.push(cfg);
  }

  // 3. compute objective values (vector per configuration)
  const scored = [];
  for (const cfg of admissible) {
    const values = objectives.length > 0
      ? await evaluateObjectives(cfg, objectives, env, rt)
      : [];
    scored.push({ cfg, values });
  }

  // 4. reduce by mode
  let result;
  switch (decl.mode) {
    case 'all':
      result = scored;
      break;
    case 'one': {
      const first = objectives[0];
      const sorted = [...scored].sort((a, b) => {
        if (!first) return 0;
        const av = a.values[0];
        const bv = b.values[0];
        if (av === bv) return 0;
        return first.dir === 'maximize' ? (av > bv ? -1 : 1) : (av < bv ? -1 : 1);
      });
      result = sorted.slice(0, 1);
      break;
    }
    case 'pareto':
      result = objectives.length > 0 ? paretoFront(scored, objectives) : scored;
      break;
    default:
      throw new RuntimeError(`Unknown eigenstate mode '${decl.mode}'`);
  }

  // 5. apply limit
  const limit = decl.limit !== null
    ? Math.floor(await evalExpr(decl.limit, {}, null, null))
    : result.length;
  if (result.length > limit) result = result.slice(0, limit);

  // 6. build evidence for each eigenstate
  const eigenstates = await Promise.all(result.map(async (e, i) => ({
    index: i,
    config: e.cfg,
    objective: e.values.length > 0 ? e.values[0] : 0,
    objectives: Object.fromEntries(
      objectives.map((o, j) => [objectiveName(o, j), e.values[j]])),
    evidence: await buildEvidence(e, decl, objectives, rt, env, i, all.length, admissible.length),
  })));

  return {
    space: decl.space,
    profile: decl.profile || null,
    mode: decl.mode,
    total: all.length,
    admissible: admissible.length,
    returned: eigenstates.length,
    eigenstates,
  };
}

async function buildEvidence(e, decl, objectives, rt, env, index, total, admissibleCount) {
  const proofs = [];
  for (const name of decl.subjectTo) {
    const c = rt.constraints.get(name);
    if (!c) continue;
    const ce = { cfg: e.cfg, ...env };
    const checks = await Promise.all(c.body.map(async (expr) => {
      const v = await evalExpr(expr, ce, rt.services, rt);
      return { check: describeExpr(expr), satisfied: truthy(v), value: v };
    }));
    proofs.push({ constraint: name, checks, allSatisfied: checks.every((r) => r.satisfied) });
  }
  return {
    strategy: `enumerate-filter-${decl.mode}`,
    spaceSize: total,
    admissibleCount,
    rank: index,
    objective: objectives.length > 0 ? { dir: objectives[0].dir, value: e.values[0] } : null,
    objectives: objectives.map((o, j) => ({ name: objectiveName(o, j), dir: o.dir, value: e.values[j] })),
    proofs,
    granularity: decl.evidence,
  };
}

function describeExpr(node) {
  switch (node.kind) {
    case 'Binary': return `${describeExpr(node.left)} ${node.op} ${describeExpr(node.right)}`;
    case 'Unary': return `${node.op}${describeExpr(node.operand)}`;
    case 'Field': return `${describeExpr(node.object)}.${node.field}`;
    case 'Ident': return node.name;
    case 'Number': return String(node.value);
    case 'Bool': return String(node.value);
    default: return node.kind;
  }
}
