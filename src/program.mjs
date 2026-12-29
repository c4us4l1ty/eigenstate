// Eigenstate — Program orchestration
// Binds declarations into a Runtime, runs the main function, executes any
// top-level `eigenstate` directives, and returns a structured report.

import { Runtime, evalStmt, evalExpr, RuntimeError, ReturnSignal, formatValue } from './runtime.mjs';
import { solveEigenstate } from './solver.mjs';
import { foldConstant } from './fold.mjs';
import { thermoReport } from './thermo.mjs';
import { buildLineage, searchKey, searchParts } from './lineage.mjs';
import { openCache } from './cache.mjs';

export async function evaluateProgram(ast, options = {}) {
  const rt = new Runtime();
  const report = {
    language: 'eigenstate',
    version: '0.2.0',
    eigenstates: [],
    returns: [],
    errors: [],
    thermo: null,
    memo: null,
    function_calls: {},
    cache: null,
  };

  const pendingEigenstates = [];

  // 1. bind declarations
  for (const decl of ast.decls) {
    switch (decl.kind) {
      case 'Space':
        rt.spaces.set(decl.name, decl);
        for (const dim of decl.dims) {
          if (dim.type && dim.type.enum) {
            for (const v of dim.type.enum) rt.enumLiterals.add(v);
          }
        }
        break;
      case 'Record':
        rt.records.set(decl.name, decl);
        break;
      case 'Profile': {
        const values = {};
        for (const f of decl.fields) {
          values[f.name] = await evalExpr(f.expr, {}, rt.services, rt);
        }
        rt.profiles.set(decl.name, { name: decl.name, values });
        break;
      }
      case 'Constraint':
        rt.constraints.set(decl.name, decl);
        break;
      case 'Contract':
        rt.contracts.set(decl.name, decl);
        break;
      case 'Service':
        rt.services.register(decl.name, makeDefaultService(rt, decl));
        break;
      case 'Quantity':
        bindQuantity(rt, decl);
        break;
      case 'Law':
        // A law *is* a named predicate (src/parser.mjs): the invariant is its
        // body, so it is registered where the search reads constraints. The
        // decision to enforce it belongs to the search that names it, which is
        // exactly the semantics a `constraint` has.
        rt.laws.set(decl.name, decl);
        if ((decl.body || []).length > 0) rt.constraints.set(decl.name, decl);
        break;
      case 'Store':
        rt.stores.set(decl.name, await makeStore(rt, decl));
        break;
      case 'Capability':
        rt.capabilities.set(decl.name, makeCapability(decl));
        rt.rootCapabilities.add(decl.name);
        break;
      case 'Budget': {
        // The checker validates the limit; an unchecked run folds the same
        // expression here, so both paths agree on the number or agree that
        // there is none.
        const limit = foldConstant(decl.limit);
        if (limit !== null) rt.budgets.set(decl.name, limit);
        break;
      }
      case 'Fn':
      case 'Task': {
        const fn = function (...args) { return rt.callFn(fn, args, {}, rt.services); };
        fn.__eigenstate = true;
        fn.__esName = decl.name;
        if ((decl.derives || []).includes('Memo')) fn.__memo = true;
        fn.params = decl.params;
        fn.body = decl.body;
        fn.kind = decl.kind;
        // `fn f requires [net]` narrows what the body may reach (runtime.mjs).
        fn.__capabilities = decl.capabilities || null;
        // `contract C for f { requires .., ensures .. }` attaches itself to the
        // function it names in the checker; both engines read it from here, so
        // neither can enforce a clause the other does not have.
        fn.__contract = decl.contract || null;
        rt.fns.set(decl.name, fn);
        break;
      }
      case 'Cost':
        // A cost model has no runtime effect: it is metadata an objective
        // carries so its calibration is stated rather than implied.
        rt.costs.set(decl.name, { name: decl.name, unit: decl.unit, calibration: decl.calibration });
        break;
      case 'Eigenstate':
        pendingEigenstates.push(decl);
        break;
      default:
        report.errors.push(`Unhandled declaration kind: ${decl.kind}`);
    }
  }

  // 2. register builtins
  registerBuiltins(rt);

  // 3. run main if present
  const main = rt.fns.get('main');
  if (main) {
    const env = {};
    try {
      const result = await rt.callFn(main, [], env, rt.services);
      report.returns.push({ function: 'main', value: result });
    } catch (e) {
      if (e instanceof ReturnSignal) {
        report.returns.push({ function: 'main', value: e.value });
      } else if (e && typeof e === 'object' && '__return' in e) {
        report.returns.push({ function: 'main', value: e.__return });
      } else {
        report.errors.push(`${e.name || 'Error'}: ${e.message}`);
      }
    }
  }

  // 4. execute pending eigenstate directives
  //
  // With `options.cache` (a directory), a search is reused only when the digest
  // of its whole dependency closure is identical to the one it was stored
  // under (src/cache.mjs). The lineage is built from the parsed tree, so it is
  // computed once and every search keys off it.
  const resolution = options.resolution ?? 16;
  const cache = options.cache ? openCache(options.cache) : null;
  const lineage = cache ? buildLineage(ast) : null;
  if (cache) report.cache = { dir: cache.dir, reused: 0, computed: 0, invalidated: [] };

  for (const decl of pendingEigenstates) {
    try {
      const search = cache
        ? lineage.searches.find((s) => s.declId === `Eigenstate:#${ast.decls.indexOf(decl)}`)
        : null;
      if (cache && search) {
        const parts = searchParts(search, { resolution });
        const key = searchKey(search, { resolution });
        const found = cache.lookup({ key, search: search.id, parts });
        if (found.hit) {
          const reused = { ...found.result, cache: { status: 'reused', key, stored: found.entry.created } };
          // The path is not part of the digest (identical content under another
          // name is the same program), so the provenance is relabelled to the
          // file actually being run.
          if (reused.provenance) reused.provenance = { ...reused.provenance, source: options.source ?? null };
          report.eigenstates.push(reused);
          report.cache.reused += 1;
          continue;
        }
        const res = await solveEigenstate(decl, rt, { resolution, source: options.source ?? null });
        cache.store({ key, search: search.id, parts, result: res });
        report.eigenstates.push({ ...res, cache: { status: 'computed', key, reason: found.reason } });
        report.cache.computed += 1;
        report.cache.invalidated.push({ search: search.id, reason: found.reason });
        continue;
      }
      const res = await solveEigenstate(decl, rt, {
        resolution,
        source: options.source ?? null,
      });
      report.eigenstates.push(res);
    } catch (e) {
      // A cache that cannot be read is not a search failure to be reported and
      // skipped: it means the reuse decision itself is untrustworthy, so it
      // stops the run (src/cache.mjs).
      if (e && e.name === 'CacheError') throw e;
      report.errors.push(`Eigenstate '${decl.space}': ${e.message}`);
      // A budget is program-wide: once it is exhausted, every later search
      // would fail at its first configuration. Report the crossing once and
      // stop, which is what the compiled binary does (src/budget.mjs).
      if (e && e.budget) break;
    }
  }

  // 4b. memoization + call-count evidence
  {
    const functions = {};
    let hits = 0;
    let misses = 0;
    for (const name of [...rt.memoStats.keys()].sort()) {
      const s = rt.memoStats.get(name);
      functions[name] = { hits: s.hits, misses: s.misses };
      hits += s.hits;
      misses += s.misses;
    }
    report.memo = { functions, hits, misses, entries: rt.memoCache.size };
    report.function_calls = Object.fromEntries(
      [...rt.fnCalls.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  // 5. thermodynamic report
  report.thermo = thermoReport({
    ops: rt.thermo.ops,
    bitsErased: rt.thermo.bitsErased,
    T: rt.thermo.T,
    measuredJ: options.measuredJ ?? 0,
  });

  return report;
}

function bindQuantity(rt, decl) {
  const q = { name: decl.name, dims: decl.dims, facts: {} };
  for (const fact of decl.facts) {
    q.facts[fact.name] = fact;
    rt.admitted.set(fact.name, { value: 0, unit: fact.unit, node: fact });
  }
  rt.states.set(decl.name, q);
}

async function makeStore(rt, decl) {
  const records = [];
  let prevDigest = null;
  const store = {
    name: decl.name,
    chained: decl.chained,
    append(record) {
      // chain: each record's digest includes the prior record's digest
      const digest = hashRecord(record, prevDigest);
      records.push({ ...record, prev: prevDigest, digest });
      prevDigest = digest;
      return digest;
    },
    replay() {
      // Re-derive state by replaying the chain; a broken chain throws.
      let digest = null;
      for (const r of records) {
        const expected = hashRecord(r, r.prev);
        if (expected !== r.digest) {
          throw new RuntimeError(`Store '${decl.name}': broken chain at record (edit or deletion detected)`);
        }
        digest = r.digest;
      }
      return { records: records.length, head: digest };
    },
    records,
  };
  // Ingest declaration records, evaluating each expression in an empty env.
  for (const rec of decl.records || []) {
    const value = await evalExpr(rec.expr, {}, rt.services, rt);
    store.append({ name: rec.name, value });
  }
  return store;
}

function hashRecord(record, prev) {
  // Simple deterministic chained digest (not cryptographic; the principle is
  // what matters: an edit or deletion breaks the chain on replay). Hash only
  // the stable content fields (name + value), not the prev/digest metadata.
  const content = { name: record.name, value: record.value };
  const s = JSON.stringify({ content, prev });
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function makeCapability(decl) {
  const grants = {};
  for (const g of decl.grants) grants[g.name] = g.arg;
  return grants;
}

function makeDefaultService(rt, decl) {
  const impl = {};
  for (const m of decl.methods) {
    impl[m.name] = async function (...args) {
      const env = {};
      m.params.forEach((p, i) => { env[p.name] = args[i]; });
      // Sibling methods are in scope inside a method body: `twice(k)` may call
      // `get(k)`. Without this, a method that calls its own service's other
      // method failed at check time AND at runtime ("Unbound identifier
      // 'get'"), which made multi-method services unusable rather than merely
      // unimplemented.
      for (const sibling of decl.methods) env[sibling.name] = impl[sibling.name];
      let ret;
      for (const s of m.body) {
        try {
          await evalStmt(s, env, rt.services, rt);
        } catch (e) {
          if (e instanceof ReturnSignal) { ret = e.value; break; }
          throw e;
        }
      }
      return ret;
    };
    impl[m.name].__eigenstate = true;
    // Marks a plain JS method (not an Fn wrapper) so call resolution applies it
    // directly instead of treating it as an Eigenstate function.
    impl[m.name].__serviceMethod = true;
    // Capabilities a caller must hold (ESIR-v0.2 §1.10). Attached to the method
    // so the runtime can refuse a gated call from a body that does not hold it;
    // `eigenstate run` checks first, but `evaluateProgram` is a public entry
    // point, and a skip-the-checker run must not get a different answer.
    impl[m.name].__serviceRequires = decl.capabilities || [];
    impl[m.name].__serviceName = decl.name;
  }
  return impl;
}

function registerBuiltins(rt) {
  const builtins = {
    abs: (x) => Math.abs(x),
    min: (a, b) => Math.min(a, b),
    max: (a, b) => Math.max(a, b),
    floor: (x) => Math.floor(x),
    ceil: (x) => Math.ceil(x),
    round: (x) => Math.round(x),
    sqrt: (x) => Math.sqrt(x),
    pow: (x, y) => Math.pow(x, y),
    sin: (x) => Math.sin(x),
    cos: (x) => Math.cos(x),
    exp: (x) => Math.exp(x),
    log: (x) => Math.log(x),
    len: (x) => x.length,
    push: (arr, v) => { arr.push(v); return arr; },
    print: (x) => { console.log(formatValue(x)); return x; },
  };
  for (const [name, fn] of Object.entries(builtins)) {
    rt.fns.set(name, fn);
  }
}
