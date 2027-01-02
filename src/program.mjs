// Eigenstate — Program orchestration
// Binds declarations into a Runtime, runs the main function, executes any
// top-level `eigenstate` directives, and returns a structured report.

import { Runtime, evalStmt, evalExpr, RuntimeError, ReturnSignal, formatValue } from './runtime.mjs';
import { intRangeMessage } from './int-range.mjs';
import { solveEigenstate } from './solver.mjs';
import { foldConstant } from './fold.mjs';
import { thermoReport } from './thermo.mjs';
import { buildLineage, closureBlock, evidenceLineage, searchKey, searchParts } from './lineage.mjs';
import { openCache } from './cache.mjs';
import { analyzeProgramReuse, analyzeFunctionPurity } from './constraint-reuse.mjs';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  GENESIS, STORE_ENCODING, StoreError, encodeRecord, verifyLines, headAsInt, seedOf, typeTag,
} from './store.mjs';

function evaluationSnapshot(stats) {
  return {
    evaluatedNodes: stats?.nodes || 0,
    constraintNodes: stats?.constraint || 0,
    objectiveNodes: stats?.objective || 0,
    evidenceNodes: stats?.evidence || 0,
    otherNodes: stats?.other || 0,
  };
}

// Declaration caches predate I2 slice 1. A result without the new reuse
// record is not a valid current result, even when its lineage digest matches;
// recompute and replace it rather than returning incomplete evidence. The
// checks below also reject partially written or tampered entries: an empty
// constraint_results array is not evidence for a search with constraints.
function validReuseCounters(record) {
  return Boolean(record
    && Number.isSafeInteger(record.hits) && record.hits >= 0
    && Number.isSafeInteger(record.misses) && record.misses >= 0
    && Number.isSafeInteger(record.evaluations) && record.evaluations >= 0
    // A miss is the evaluation that populated the entry; a hit does not
    // evaluate the predicate again. Thus evaluations is misses, not lookups.
    && record.evaluations === record.misses);
}

function validReuseRecord(reuse, expectedNames = null) {
  if (!Boolean(reuse && typeof reuse.enabled === 'boolean'
    && validReuseCounters(reuse)
    && reuse.constraints && typeof reuse.constraints === 'object'
    && !Array.isArray(reuse.constraints)
    && Object.values(reuse.constraints).every(validReuseCounters))) return false;

  const counters = Object.values(reuse.constraints);
  for (const key of ['hits', 'misses', 'evaluations']) {
    if (reuse[key] !== counters.reduce((sum, counter) => sum + counter[key], 0)) return false;
  }
  const names = Object.keys(reuse.constraints).sort();
  if (!reuse.enabled) {
    return names.length === 0 && reuse.hits === 0 && reuse.misses === 0 && reuse.evaluations === 0;
  }
  if (expectedNames) {
    const expected = [...new Set(expectedNames)].sort();
    // The solver enables a cache only when at least one constraint plan is
    // cacheable; an empty subjectTo list therefore always has reuse disabled.
    if (expected.length === 0 || JSON.stringify(names) !== JSON.stringify(expected)) return false;
  }
  return true;
}

function validConstraintResult(result, name, origin, checkCount) {
  return Boolean(result && result.constraint === name && result.origin === origin
    && Array.isArray(result.checks) && result.checks.length === checkCount
    && typeof result.allSatisfied === 'boolean' && typeof result.reused === 'boolean'
    && result.evidenceKind === 'runtime_check'
    && result.checks.every((check) => check && typeof check.check === 'string'
      && typeof check.satisfied === 'boolean')
    && result.allSatisfied === result.checks.every((check) => check.satisfied));
}

function validNodeReuseRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (typeof record.enabled !== 'boolean') return false;
  for (const field of ['eligible', 'hits', 'misses', 'evaluations']) {
    if (!Number.isSafeInteger(record[field]) || record[field] < 0) return false;
  }
  // An evaluation is a miss that stored nothing, so the two are the same count
  // (a store may be skipped for an object value, but the evaluation happened).
  return record.evaluations === record.misses;
}

/**
 * A cache entry written before node-level memoization existed has no
 * `nodeReuse` block, and reusing it under a memo-enabled run would report work
 * through a field that is not there. Entries written by a memo-disabled run live
 * under their own key, so this only has to catch history.
 */
function hasNodeReuseEvidence(result) {
  return Boolean(result) && validNodeReuseRecord(result.nodeReuse);
}

function hasConstraintReuseEvidence(result, decl, rt) {
  // This validator is for interpreter declaration-cache entries. Native
  // records use the same search-level counters but print constraint_results
  // directly and are not read from this cache.
  if (!result || !Array.isArray(result.eigenstates)) return false;
  // An empty eigenstate array is valid only when the counts agree with it.
  // Without this check, deleting every entry from an otherwise well-formed
  // cache result makes the vacuous `.every` below accept incomplete evidence.
  if (result.returned !== result.eigenstates.length
    || !Number.isSafeInteger(result.admissible) || result.admissible < 0
    || result.returned > result.admissible) return false;
  const names = Array.from(decl?.subjectTo || []);
  if (!validReuseRecord(result.reuse, names)) return false;
  return result.eigenstates.every((entry) => {
    const evidence = entry?.evidence;
    if (!evidence || !validReuseRecord(evidence.reuse, names)
      || !isDeepStrictEqual(evidence.reuse, result.reuse)
      || !Array.isArray(evidence.constraint_results)
      || evidence.constraint_results.length !== names.length) return false;
    return evidence.constraint_results.every((constraintResult, index) => {
      const name = names[index];
      const constraint = rt?.constraints?.get(name);
      if (!constraint || !Array.isArray(constraint.body)) return false;
      return validConstraintResult(constraintResult, name,
        constraint.kind === 'Law' ? 'law' : 'constraint', constraint.body.length);
    });
  });
}

export async function evaluateProgram(ast, options = {}) {
  const rt = new Runtime();
  const countEvaluatedNodes = options.countEvaluatedNodes === true;
  // F6 effect totality, the observed half: opt-in, so a normal run's report is
  // unchanged. When on, `report.effects` carries what this run actually did, per
  // transform, for comparison against the IR's derived closure.
  const traceEffects = options.traceEffects === true;
  if (traceEffects) rt.enableEffectTrace();
  // Constraint reuse is a per-program dependency analysis. It is deliberately
  // separate from the optional declaration cache below and from @derive Memo.
  rt.constraintReuse = analyzeProgramReuse(ast.decls);
  // The same analysis answers a different question for the node-level memo:
  // may this *call* be evaluated once and reused? A different projection of one
  // walk, so the two cannot disagree about what "pure" means.
  rt.functionPurity = analyzeFunctionPurity(ast.decls);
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
  const pendingScopes = [];
  // Set when a store's log does not verify while it is bound: nothing after the
  // declaration pass may run, because the binaries never get that far.
  let fatalStore = false;

  // 1. bind declarations
  for (const decl of ast.decls) {
    // A failed store ends the declaration pass as well as the run: the binaries
    // exit inside the store's own initialiser, so declarations after it are never
    // bound there. Binding them here would write a second log file the emitted
    // program never writes — the same divergence, one layer down.
    if (fatalStore) break;
    switch (decl.kind) {
      case 'Space':
        rt.spaces.set(decl.name, decl);
        for (const dim of decl.dims) {
          if (dim.type && (dim.type.enum || dim.type.layout)) {
            for (const v of (dim.type.enum || dim.type.layout)) rt.enumLiterals.add(v);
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
      case 'Service': {
        // The capabilities a service requires travel with its implementation,
        // because that is what a scope has to consult: a scope grants
        // capabilities, not service names, so "is this service reachable here"
        // is "are all of its required capabilities granted" — the same question
        // the checker answers statically (src/check.mjs checkGating).
        const impl = makeDefaultService(rt, decl);
        impl.__capabilities = [...(decl.capabilities || [])];
        rt.services.register(decl.name, impl);
        break;
      }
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
      case 'Store': {
        // A durable store is verified while it is bound, and a log that does not
        // chain, or one written by a different program, stops the run *here* —
        // before `main`, before any of the program's own output — because that is
        // what the emitted binaries do: Rust pre-initialises its stores at the
        // top of `main` and the C backend opens them before `eig_fn_main()`, and
        // both exit 1 with one sentence.
        //
        // This used to record the sentence and carry on. A program that printed
        // before replaying therefore printed `7` in the interpreter and nothing
        // natively: the comment said "stops the run here", the code did not, and
        // the port to the C backend is what made the difference visible.
        try {
          rt.stores.set(decl.name, await makeStore(rt, decl, { dir: options.storeDir || null }));
        } catch (e) {
          if (e.name !== 'StoreError') throw e;
          // One sentence, no `Name:` prefix: the emitted binary prints exactly
          // this line, and a store divergence in an error message is still a
          // divergence (`tests/persistence.test.mjs` compares them).
          report.errors.push(e.message);
          fatalStore = true;
        }
        break;
      }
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
        fn.__decl = decl;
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
        rt.costs.set(decl.name, {
          name: decl.name, unit: decl.unit, calibration: decl.calibration,
          ...(decl.calibration !== 'none' ? {
            measuredOn: decl.measuredOn, method: decl.method,
            samples: decl.samples, uncertainty: decl.uncertainty,
          } : {}),
        });
        break;
      case 'Eigenstate':
        pendingEigenstates.push(decl);
        break;
      case 'Scope':
        // A scope's body is the only executable top-level block, so it runs in
        // source order, after every declaration is registered (a scope may name
        // a capability or call a service declared further down, and running it
        // early would refuse a program the checker accepted). Authority is
        // narrowed for the body, not augmented: runScope builds a service
        // registry holding only what the scope grants (src/runtime.mjs), so an
        // unchecked AST gets a runtime refusal where the checker would have
        // reported the same call.
        pendingScopes.push(decl);
        break;
      default:
        report.errors.push(`Unhandled declaration kind: ${decl.kind}`);
    }
  }

  // 2. register builtins
  registerBuiltins(rt);

  // 3. run top-level scope bodies, in source order
  //
  // A runtime failure in a scope body stops the program, and stops the scopes
  // after it. That is what the compiled backends do — a bounds violation, an int
  // outside its range or a failed store exits 1 *inside* the body — so carrying
  // on to the next scope and to `main` here would print lines no binary prints
  // (docs/ESIR-v0.2.md §1.40). Before this the interpreter reported the error
  // and ran `main` anyway: same exit code, different output.
  let fatalScope = false;
  for (const decl of fatalStore ? [] : pendingScopes) {
    try {
      await rt.runScope(decl, {}, rt.services);
    } catch (e) {
      if (e && e.name === 'StoreError') {
        if (!e.reported) report.errors.push(e.message);
      } else {
        report.errors.push(`${e.name || 'Error'}: ${e.message}`);
      }
      fatalScope = true;
      break;
    }
  }

  // 4. run main if present
  const main = fatalStore || fatalScope ? null : rt.fns.get('main');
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
      } else if (e && e.name === 'StoreError') {
        if (!e.reported) report.errors.push(e.message);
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
  // CEGIS narrowing (F5 spike): excluded configurations change the result
  // record (considered/narrowing), so a narrowed search must never read or
  // write the un-narrowed cache entry. The cache is bypassed for the run.
  const narrowed = Boolean(options.excludeBoxes && options.excludeBoxes.length > 0);
  // The lineage graph is built whenever there is a search to describe, not only
  // when a cache is in use: every search's evidence record carries its own
  // closure (ESIR-v0.2 §1.15), and the compiled binary carries the identical
  // block because it is a property of the source, not of the run.
  const lineage = cache || pendingEigenstates.length > 0 ? buildLineage(ast) : null;
  if (cache) report.cache = { dir: cache.dir, reused: 0, computed: 0, invalidated: [] };

  for (const decl of fatalStore || fatalScope ? [] : pendingEigenstates) {
    // Start each search with a fresh counter. Declaration binding and `main`
    // have already run, so their expression nodes are not search work.
    rt.evaluationStats = countEvaluatedNodes ? { nodes: 0, category: 'other' } : null;
    try {
      const declIndex = ast.decls.indexOf(decl);
      const evidence = lineage
        ? evidenceLineage(closureBlock(lineage, { declIndex, in: null }), { resolution })
        : null;
      const search = cache
        ? lineage.searches.find((s) => s.declId === `Eigenstate:#${declIndex}`)
        : null;
      if (cache && search && !narrowed) {
        const parts = searchParts(search, { resolution });
        const key = searchKey(search, { resolution });
        // Reuse changes both evidence and observable evaluation counts. An
        // opt-out must not hit an entry computed with reuse enabled (or vice
        // versa). Keep the source lineage key in the result unchanged; only
        // the cache filename gets an execution-mode namespace.
        const cacheKey = [
          options.constraintReuse === false ? `${key}-constraint-reuse-disabled` : key,
          options.nodeMemo === false ? 'node-memo-disabled' : null,
        ].filter(Boolean).join('-');
        let found = cache.lookup({ key: cacheKey, search: search.id, parts });
        if (found.hit && !hasConstraintReuseEvidence(found.result, decl, rt)) {
          found = {
            hit: false,
            reason: 'cache entry predates constraint-reuse evidence',
            previous: found.entry,
          };
        }
        if (found.hit && options.nodeMemo !== false && !hasNodeReuseEvidence(found.result)) {
          found = {
            hit: false,
            reason: 'cache entry predates node-memo evidence',
            previous: found.entry,
          };
        }
        if (found.hit) {
          const reused = { ...found.result, cache: { status: 'reused', key: cacheKey, stored: found.entry.created } };
          if (countEvaluatedNodes) reused.evaluation = evaluationSnapshot(rt.evaluationStats);
          // The path is not part of the digest (identical content under another
          // name is the same program), so the provenance is relabelled to the
          // file actually being run.
          if (reused.provenance) reused.provenance = { ...reused.provenance, source: options.source ?? null };
          // The lineage block is recomputed rather than trusted from the entry:
          // the key matched, so it is by definition the same closure, and an
          // entry written before this field existed must not produce a record
          // that quietly lacks it.
          if (evidence) reused.lineage = evidence;
          report.eigenstates.push(reused);
          report.cache.reused += 1;
          continue;
        }
        const res = await solveEigenstate(decl, rt, {
          resolution,
          source: options.source ?? null,
          lineage: evidence,
          constraintReuse: options.constraintReuse,
          nodeMemo: options.nodeMemo,
          excludeBoxes: narrowed ? options.excludeBoxes : undefined,
          // §1.66: the axis rule is the search's, and the alternative is a
          // measured negative result rather than a feature — forwarded so a
          // benchmark can measure it, never chosen by the CLI or a backend.
          certifySplit: options.certifySplit,
        });
        cache.store({ key: cacheKey, search: search.id, parts, result: res });
        const reported = { ...res, cache: { status: 'computed', key: cacheKey, reason: found.reason } };
        if (countEvaluatedNodes) reported.evaluation = evaluationSnapshot(rt.evaluationStats);
        report.eigenstates.push(reported);
        report.cache.computed += 1;
        report.cache.invalidated.push({ search: search.id, reason: found.reason });
        continue;
      }
      const res = await solveEigenstate(decl, rt, {
        resolution,
        source: options.source ?? null,
        lineage: evidence,
        certifySplit: options.certifySplit,
        constraintReuse: options.constraintReuse,
        nodeMemo: options.nodeMemo,
        excludeBoxes: narrowed ? options.excludeBoxes : undefined,
      });
      if (countEvaluatedNodes) res.evaluation = evaluationSnapshot(rt.evaluationStats);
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

  // 5. effect trace (opt-in): what this run actually did, per transform
  if (traceEffects) {
    const byTransform = {};
    for (const [transform, set] of [...(rt.effectTrace ?? new Map()).entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      byTransform[transform] = [...set].sort();
    }
    report.effects = {
      by_transform: byTransform,
      observed: [...new Set(Object.values(byTransform).flat())].sort(),
      method: 'runtime trace: every effect site that executed, attributed to the innermost region whose body ran (scope:<name>, else a transform, else (top level))',
    };
  }

  // 6. thermodynamic report
  report.thermo = thermoReport({
    ops: rt.thermo.ops,
    bitsErased: rt.thermo.bitsErased,
    T: rt.thermo.T,
    measuredJ: options.measuredJ ?? 0,
    sites: { ...rt.thermo.sites },
    unaccounted: rt.thermo.sites.unaccounted,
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

/**
 * Build one store.
 *
 * The chain rule, the encoding and the sentences are `src/store.mjs`'s; this
 * function is only where the log *lives*. With `options.dir` the log is a file
 * (`<dir>/<store>.log`) that outlives the run, so `replay` reads what is on
 * disk — which is what makes an edit or a deletion detectable at all, and what
 * the emitted binary does too. Without it the log is in memory and `replay`
 * verifies exactly the process's own records.
 *
 * A durable store is *seeded once*: if the file exists, the program's
 * declaration records must match its first records (a different program than
 * the one that wrote it is refused), and re-running does not append a second
 * copy. That is what makes a second run print the same head as the first.
 */
async function makeStore(rt, decl, options = {}) {
  const values = [];
  for (const rec of decl.records || []) {
    values.push(await evalExpr(rec.expr, {}, rt.services, rt));
  }
  const seed = seedOf(decl, values);
  const path = options.dir ? join(options.dir, `${decl.name}.log`) : null;
  let lines = seed.records.map((r) => r.line);

  // The file system is the one part of a store that can fail for reasons the
  // program did not cause: `--store` pointing at a file, a read-only directory,
  // a full disk. Left alone, those surface as a Node stack trace for a directory
  // that turns out to be a file — not a sentence, and nothing like what the
  // emitted binary prints ("store 'log': cannot create /p: File exists (os error
  // 17)"). The prefix is therefore the same in both engines; only the host's own
  // reason at the end differs, which is stated in SYNTAX §4.10 rather than
  // papered over by pretending two languages word the same errno identically.
  const io = (what, where, op) => {
    try {
      return op();
    } catch (e) {
      throw new StoreError(`store '${decl.name}': cannot ${what} ${where}: ${e.code || e.message}`);
    }
  };

  if (path) {
    io('create', options.dir, () => mkdirSync(options.dir, { recursive: true }));
    if (existsSync(path)) {
      // Replay what is there, and require it to begin with this program's own
      // records: a log is state, and state belongs to the program that wrote it.
      const existing = io('read', path, () => readFileSync(path, 'utf8'))
        .split('\n').filter((l) => l.trim() !== '');
      verifyLines(existing, decl.name);
      for (let i = 0; i < seed.records.length; i += 1) {
        if (existing[i] !== seed.records[i].line) {
          throw new StoreError(`store '${decl.name}': the log at ${path} was written by a different program `
            + `(record ${i + 1} is '${seed.records[i].name}' here and not in the file) — delete the file to start over`);
        }
      }
      lines = existing;
    } else {
      io('write', path, () => writeFileSync(path, `${lines.join('\n')}${lines.length ? '\n' : ''}`));
    }
  }

  const store = {
    name: decl.name,
    chained: decl.chained,
    path,
    encoding: STORE_ENCODING,
    append(record) {
      const prev = lines.length ? parsePrev(lines[lines.length - 1]) : GENESIS;
      const encoded = encodeRecord(record, prev);
      lines.push(encoded.line);
      if (path) io('write', path, () => appendFileSync(path, `${encoded.line}\n`));
      return encoded.digest;
    },
    replay() {
      // Re-derive the chain from where it actually lives.
      const source = path ? io('read', path, () => readFileSync(path, 'utf8')).split('\n') : lines;
      const verified = verifyLines(source, decl.name);
      return { records: verified.records, head: verified.head, durable: Boolean(path), encoding: STORE_ENCODING };
    },
    records: lines,
  };
  return store;
}

/** The digest on the last field of a log line is the first. */
function parsePrev(line) {
  const parts = line.trim().split(' ');
  return parts[0] || GENESIS;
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

/**
 * The `int` a real-to-int conversion produced, or a refusal.
 *
 * `floor`/`ceil`/`round` are typed `int` by the checker, so their result has to
 * be one: a NaN has no int value, a magnitude past ±(2^53 - 1) has none either,
 * and neither zero is spelled `-0` (docs/ESIR-v0.2.md §1.31, src/int-range.mjs).
 * The interpreter's numbers are doubles, so this is also the one place the range
 * is enforced: the compiled backends hold an `i64` and would otherwise saturate.
 */
function intResult(name, x) {
  if (Number.isNaN(x)) throw new RuntimeError(intRangeMessage(name, 'nan'));
  if (x > 9007199254740991 || x < -9007199254740991) {
    throw new RuntimeError(intRangeMessage(name, 'range'));
  }
  return x === 0 ? 0 : x;
}

function registerBuiltins(rt) {
  const builtins = {
    abs: (x) => Math.abs(x),
    // `Math.min`/`Math.max` are the language's rule for reals — IEEE 754's
    // `minimum`/`maximum` number operations: NaN propagates and -0 is below +0.
    // Both compiled backends emit that rule rather than the library's, because
    // neither `a < b ? a : b` nor `f64::min` is it (docs/ESIR-v0.2.md §1.34).
    min: (a, b) => Math.min(a, b),
    max: (a, b) => Math.max(a, b),
    floor: (x) => intResult('floor', Math.floor(x)),
    ceil: (x) => intResult('ceil', Math.ceil(x)),
    // `Math.round` is the rule the language has: the nearest integer, ties
    // toward +inf, so `round(-0.5)` is 0 and `round(-1.5)` is -1. Rust's
    // `f64::round` ties away from zero and C's `round` does too, so neither is
    // this function; both backends emit the rule rather than the library's
    // (src/codegen/{rust,c}.mjs, docs/ESIR-v0.2.md §1.31).
    round: (x) => intResult('round', Math.round(x)),
    sqrt: (x) => Math.sqrt(x),
    pow: (x, y) => Math.pow(x, y),
    sin: (x) => Math.sin(x),
    cos: (x) => Math.cos(x),
    exp: (x) => Math.exp(x),
    log: (x) => Math.log(x),
    // Bytes, not code units: a compiled engine's `len` is `str::len` / `strlen`,
    // so the interpreter counts UTF-8 bytes too and the three engines agree about
    // a string that is not ASCII (docs/ESIR-v0.2.md §1.26).
    len: (x) => (typeof x === 'string' ? Buffer.byteLength(x, 'utf8') : x.length),
    push: (arr, v) => { arr.push(v); return arr; },
    print: (x) => { console.log(formatValue(x)); return x; },
  };
  for (const [name, fn] of Object.entries(builtins)) {
    rt.fns.set(name, fn);
  }
}
