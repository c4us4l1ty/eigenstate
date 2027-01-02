// Eigenstate — lineage
//
// The ambition's `Dependency` entity (docs/ESIR-v0.2.md) is an edge
// `u → v` meaning "v's value is a function of u". This module turns that from a
// drawing into a number: every declaration gets a content digest, every
// declaration's digest is folded into the digests of what it references, and a
// search's key is the digest of its whole dependency closure.
//
// Two things this is used for, and one thing it is deliberately not:
//
//   * `eigenstate lineage <file>` prints the graph: what each declaration
//     depends on and the digest of its closure.
//   * `eigenstate solve <file> --cache <dir>` reuses a stored result only when
//     the closure digest is *identical* — same declarations, same resolution,
//     same tool. When it is not, the cache says which declaration changed.
//   * It is not a heuristic. There is no "probably unchanged" path: reuse is
//     exact digest equality, and anything else recomputes. A cache that reuses a
//     stale result is a silent wrong answer with extra steps.
//
// Digests are sha256 over a canonical JSON projection of the *parsed* tree
// (comments and whitespace are already gone by then), so reformatting a file
// does not invalidate anything, while any change to a literal, an operator, a
// bound or a type does.

import { createHash } from 'node:crypto';

// Bumped when the meaning of a digest changes (canonicalisation, closure rule,
// or the set of things folded in). Treating it as part of the key means an
// upgrade invalidates rather than mis-reads. `tests/lineage.test.mjs` pins
// TOOL.version against package.json so the two cannot drift silently.
export const LINEAGE_VERSION = 1;
export const TOOL = { version: '0.2.0', esir: 'v0.2.0', lineage: LINEAGE_VERSION };

/** Keys that carry checker annotations rather than source meaning. */
const isAnnotation = (k) => k.startsWith('_');

// Position fields are how a diagnostic finds its line, not what the program
// means. Reformating a file, or moving a declaration, must not invalidate a
// cached result — so a digest never folds in where something was written.
// (This is why adding line tracking to the lexer did not change any digest.)
const POSITION_FIELDS = new Set(['line', 'column', 'pos', 'offset', 'span']);
const isPosition = (k) => POSITION_FIELDS.has(k);

/**
 * Canonical JSON: object keys sorted, `undefined` dropped, annotations removed.
 * Two trees with the same meaning produce the same string.
 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`lineage: cannot canonicalize non-finite ${value}`);
      return JSON.stringify(value);
    }
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => !isAnnotation(k) && !isPosition(k) && value[k] !== undefined)
    // A function's *declared effect set* (`fn f() ! {print}`, §1.38) is part of
    // its interface, so a declared set is part of the digest. **Absent** is not
    // a value: a program written before the notation existed and one written
    // without it are the same program, so `effects: null` folds to nothing —
    // while `effects: []` (the explicit `! {}` claim) does not, because the
    // author asserted something there.
    .filter((k) => !(k === 'effects' && value[k] === null))
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

/**
 * The source shape of a declaration: checker annotations (`_type`) dropped, and
 * checker-inserted wrappers (`Cast` for int→real promotion, `Convert` for a unit
 * conversion) replaced by what they wrap.
 *
 * Both wrappers are derivable from the rest of the tree and the tool's own
 * tables, so keeping them would make a declaration's digest depend on whether
 * the tree had been checked — the same source would key a cache two ways.
 */
export function sourceShape(value) {
  if (Array.isArray(value)) return value.map(sourceShape);
  if (value === null || typeof value !== 'object') return value;
  if ((value.kind === 'Cast' || value.kind === 'Convert') && value.expr) return sourceShape(value.expr);
  // Fields the checker *resolves* onto a declaration (the default strategy, the
  // resolved cost model) are absent from a merely parsed tree. Both are already
  // covered by the source field they derive from (`strategyName`, `costName`)
  // and by the tool identity, so they are dropped rather than allowed to make
  // the same source key two ways.
  const derived = DERIVED_FIELDS[value.kind];
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isAnnotation(k) || isPosition(k)) continue;
    if (derived && derived.has(k)) continue;
    out[k] = sourceShape(v);
  }
  return out;
}

/** Fields the checker adds to a declaration that the parser does not emit. */
const DERIVED_FIELDS = {
  Eigenstate: new Set(['cost', 'strategy']),
};

/** sha256 of a canonicalized value, as lowercase hex. */
export function digest(value) {
  const text = typeof value === 'string' ? value : canonical(value);
  return createHash('sha256').update(text).digest('hex');
}

/** A digest short enough to read in a terminal, long enough to be unambiguous here. */
export const short = (d) => (d ? d.slice(0, 12) : d);

/** Declarations that can be depended on by name, and their ids. */
const NAMED_KINDS = new Set([
  'Fn', 'Task', 'Space', 'Profile', 'Constraint', 'Cost', 'Record',
  'Service', 'Store', 'Capability', 'Quantity', 'Law', 'Budget', 'Contract',
]);

/** Fields whose *string value* names a declaration (not every string does). */
const REFERENCE_FIELDS = new Set(['space', 'profile', 'costName', 'subjectTo', 'objectives', 'callee']);

function idFor(decl, index) {
  const name = decl.name ?? '';
  return name ? `${decl.kind}:${name}` : `${decl.kind}:#${index}`;
}

/**
 * Names a declaration refers to.
 *
 * Deliberately narrow: `{kind:'Ident'}` nodes, `Call` callees, and the
 * declaration-reference fields (`space`, `profile`, `costName`, `subjectTo`).
 * Every string anywhere would also catch string literals, which would make a
 * print statement look like a dependency on whatever it prints.
 */
function referencesOf(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const v of node) referencesOf(v, out);
    return out;
  }
  if (node.kind === 'Ident' && typeof node.name === 'string') out.add(node.name);
  if (node.kind === 'Call' && node.callee && node.callee.name) out.add(node.callee.name);
  // `replay log` names a store without using an `Ident` node: `store` is its own
  // field. A constraint can read a store's head, and the head is a function of
  // the store's declaration, so the store is a dependency like any other.
  if (node.kind === 'Replay' && typeof node.store === 'string') out.add(node.store);
  if (typeof node.name === 'string' && node.kind === 'EnumLit') out.add(node.name);
  for (const [k, v] of Object.entries(node)) {
    if (isAnnotation(k)) continue;
    if (REFERENCE_FIELDS.has(k)) {
      // A reference field holds a name, or a list of names (`subjectTo`).
      if (typeof v === 'string') out.add(v);
      else if (Array.isArray(v)) for (const item of v) if (typeof item === 'string') out.add(item);
    }
    referencesOf(v, out);
  }
  return out;
}

/**
 * Build the lineage graph for a parsed program.
 *
 * @param {{decls: object[]}} program  parsed AST (checking is not required)
 * @returns {{nodes: object[], byId: Map<string, object>, edges: object[],
 *            searches: object[], tool: object}}
 *   Each node is `{ id, kind, name, self, closure, deps: string[], unknownDeps: string[] }`.
 *   `deps` are resolved ids; anything a declaration references that is not
 *   declared here (a local variable, a builtin, `cfg`) lands in `unknownDeps`
 *   and contributes nothing — a local `let x` cannot change a result without
 *   changing the text that contains it.
 */
export function buildLineage(program) {
  // Checking annotates and rewrites the tree (`Cast`/`Convert` wrappers,
  // `_type` fields). `sourceShape` removes exactly that so a checked and an
  // unchecked parse of the same text produce the same digests — which is what
  // makes the key stable whether the CLI checked the file before solving.
  const decls = program.decls || [];
  const nodes = [];
  const byId = new Map();
  const byName = new Map();

  decls.forEach((decl, index) => {
    const id = idFor(decl, index);
    const node = {
      id,
      kind: decl.kind,
      name: decl.name ?? null,
      index,
      self: digest({
        line: LINEAGE_VERSION,
        kind: decl.kind,
        name: decl.name ?? null,
        decl: sourceShape(decl),
      }),
      deps: [],
      unknownDeps: [],
      closure: null,
    };
    nodes.push(node);
    byId.set(id, node);
    if (decl.name && NAMED_KINDS.has(decl.kind)) {
      // A later declaration with the same name is a checker error; the lineage
      // graph keeps the first so the graph stays a graph.
      if (!byName.has(decl.name)) byName.set(decl.name, []);
      byName.get(decl.name).push(id);
    }
  });

  for (const node of nodes) {
    const decl = decls[node.index];
    for (const name of referencesOf(decl)) {
      const targets = byName.get(name);
      if (targets) node.deps.push(targets[0]);
      else if (name !== 'cfg' && name !== 'profile') node.unknownDeps.push(name);
    }
    node.deps = [...new Set(node.deps)].filter((d) => d !== node.id).sort();
    node.unknownDeps = [...new Set(node.unknownDeps)].sort();
  }

  // A budget is program-wide, not per search: the binding one is the smallest
  // limit across the whole program (src/budget.mjs), and the counter spans every
  // search. So it belongs to every search's closure even though no search names
  // it — and leaving it out was not a theoretical gap: with a warm cache, a
  // program whose budget was lowered from 64 to 10 reused the result computed
  // under 64 and reported a winner for a run that is refused as a budget
  // crossing. tests/lineage.test.mjs pins the fix.
  const budgetIds = nodes.filter((n) => n.kind === 'Budget').map((n) => n.id);
  if (budgetIds.length > 0) {
    for (const node of nodes) {
      if (node.kind !== 'Eigenstate') continue;
      node.deps = [...new Set([...node.deps, ...budgetIds])].sort();
    }
  }

  // Closure digests, computed over strongly connected components so that
  // recursion (a function calling itself, or a mutually recursive pair) is a
  // graph rather than an infinite loop. A cycle's digest folds in the digests of
  // its members and of everything they reach outside the cycle; nothing inside a
  // cycle can change without changing one of those member digests.
  for (const component of stronglyConnected(nodes)) {
    const members = component.map((id) => byId.get(id));
    const outside = new Set();
    for (const m of members) for (const d of m.deps) if (!component.includes(d)) outside.add(d);
    const value = {
      line: LINEAGE_VERSION,
      members: members.map((m) => m.self).sort(),
      deps: [...outside].map((d) => byId.get(d).closure).sort(),
    };
    const closure = digest(value);
    for (const m of members) m.closure = closure;
  }

  // Searches, in declaration order, with the key their result is stored under.
  const searches = nodes
    .filter((n) => n.kind === 'Eigenstate')
    .map((n, i) => {
      const decl = decls[n.index];
      return {
        id: `${decl.space}#${i}`,
        declId: n.id,
        space: decl.space,
        closure: n.closure,
        digests: closureDigests(n, byId),
      };
    });

  return {
    tool: TOOL,
    nodes,
    byId,
    edges: nodes.flatMap((n) => n.deps.map((d) => ({ from: n.id, to: d }))),
    searches,
  };
}

/** Every declaration in a search's closure, name → closure digest. */
function closureDigests(node, byId, out = new Map()) {
  if (out.has(node.id)) return out;
  out.set(node.id, node.closure);
  for (const d of node.deps) {
    const dep = byId.get(d);
    if (dep) closureDigests(dep, byId, out);
  }
  return out;
}

/**
 * The key a search result is stored under.
 *
 * Everything that can change the result is in it: the closure of the `eigenstate`
 * declaration (which reaches the space, the constraints, the profile, the cost
 * model, the objectives, the strategy and the limit through the declaration's
 * own references), the resolution, and the tool identity.
 */
export function searchKey(search, options = {}) {
  const resolution = options.resolution ?? 16;
  return digest({
    line: LINEAGE_VERSION,
    decl: search.closure,
    resolution,
    tool: TOOL,
  });
}

/**
 * The resolution-free part of a search's lineage: what the search lives in, and
 * every declaration it is a function of with its own digest.
 *
 * Split from `evidenceLineage` because it is the part the *IR* can carry: the
 * resolution is a flag of the run (or of the compile), not of the source, and
 * the native backend has only the IR when it emits the record — reaching for
 * the AST there would break the "codegen reads the IR alone" invariant
 * (`tests/esir_expr.test.mjs`). Returns `null` when the index names no
 * declaration: a block with no digest would be a claim dressed as a reading.
 */
export function closureBlock(graph, where = {}) {
  // A search written inside a body has no declaration of its own, and the
  // checker refuses it outright ("no engine runs a search statement"), so there
  // is no closure to report and none is invented. `in` is read here rather than
  // ignored, so the day that changes this is the place that has to decide.
  if (where.in) return null;
  const node = graph.nodes.find((n) => n.index === where.declIndex);
  if (!node) return null;
  const closure = [...closureDigests(node, graph.byId)]
    .map(([decl, d]) => ({ decl, digest: d }))
    .sort((a, b) => (a.decl < b.decl ? -1 : a.decl > b.decl ? 1 : 0));
  return { self: node.id, decl: node.closure, closure };
}

/**
 * The lineage block a search's *evidence record* carries (ESIR-v0.2 §1.15).
 *
 * Declaration lineage used to exist only behind `eigenstate lineage` and inside
 * the cache key. This is the same closure inside the record a run produces, so
 * a report answers "what is this result a function of" without a second
 * command — and, because the answer is a property of the source rather than of
 * the run, the compiled binary bakes in the identical block at compile time
 * instead of computing anything at runtime.
 *
 * The `key` is exactly the digest `solve --cache` stores the result under, so
 * the record can be checked against the cache rather than merely resembling it:
 * whatever else a record is, it is not a second opinion about the key.
 */
export function evidenceLineage(block, options = {}) {
  if (!block) return null;
  const resolution = options.resolution ?? 16;
  // Same inputs as `searchKey` (plus the enclosing function when the search has
  // no declaration of its own), so the two cannot disagree about a key.
  const key = digest({ line: LINEAGE_VERSION, decl: block.decl, resolution, tool: TOOL });
  return {
    key,
    self: block.self,
    decl: block.decl,
    resolution,
    tool: TOOL,
    closure: block.closure,
  };
}

/**
 * The parts a cache entry keeps, so a later miss can be explained: the search's
 * own closure (strategy, mode, limit, objective included), the resolution, the
 * tool, and every declaration the search reaches with its closure digest.
 */
export function searchParts(search, options = {}) {
  return {
    search: search.id,
    self: search.declId,
    decl: search.closure,
    resolution: options.resolution ?? 16,
    tool: TOOL,
    digests: Object.fromEntries(search.digests),
  };
}

/** Human-readable summary of one node, used by `eigenstate lineage`. */
export function describeNode(node) {
  const deps = node.deps.length === 0 ? '—' : node.deps.map((d) => d.split(':').slice(1).join(':')).join(', ');
  return `${node.kind.padEnd(10)} ${(node.name ?? '·').padEnd(22)} ${short(node.closure)}  ← ${deps}`;
}

/** Tarjan's algorithm, iterative enough for the declaration counts here. */
function stronglyConnected(nodes) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  let counter = 0;

  const adj = new Map(nodes.map((n) => [n.id, n.deps]));

  for (const root of nodes) {
    if (index.has(root.id)) continue;
    // Explicit work stack: [node, next child index].
    const work = [[root.id, 0]];
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [id, childIndex] = frame;
      if (childIndex === 0) {
        index.set(id, counter);
        low.set(id, counter);
        counter += 1;
        stack.push(id);
        onStack.add(id);
      }
      const children = adj.get(id) || [];
      let advanced = false;
      for (let i = childIndex; i < children.length; i += 1) {
        const child = children[i];
        if (!index.has(child)) {
          frame[1] = i + 1;
          work.push([child, 0]);
          advanced = true;
          break;
        }
        if (onStack.has(child)) low.set(id, Math.min(low.get(id), index.get(child)));
      }
      if (advanced) continue;
      frame[1] = children.length;
      if (low.get(id) === index.get(id)) {
        const component = [];
        for (;;) {
          const top = stack.pop();
          onStack.delete(top);
          component.push(top);
          if (top === id) break;
        }
        out.push(component);
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(id)));
      }
    }
  }
  return out;
}
