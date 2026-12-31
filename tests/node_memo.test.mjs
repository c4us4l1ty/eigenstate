// I2 slice 2: node-level memoization. What these tests protect, in order of
// importance:
//
//   1. A memoized run and an unmemoized run produce the *same* search evidence.
//      An optimization that changes a result is not an optimization.
//   2. A hit is work that did not happen: the evaluated-node counter (which
//      `evalExpr` increments) falls by the reuse, so the numbers in the report
//      mean what they say.
//   3. The cache is allowed to see only pure scalar subexpressions: an impure
//      callee is a barrier, an unknown callee is a barrier, and an object value
//      is never stored (two configurations must not share a mutable value).
//   4. The declaration cache cannot hand a memo-disabled run an entry that was
//      computed with the memo on, or the counters it reports would be a
//      different execution's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { planNodeMemo, NodeMemo } from '../src/node-memo.mjs';
import { analyzeFunctionPurity } from '../src/constraint-reuse.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-node-memo-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

// An objective and a constraint that both name the same product. The product
// reads (t, w) and not h, so it has one value per (t, w) pair: 81 evaluations
// over a 9x9x9 grid instead of 729, and the constraint's own occurrence is a
// hit too.
const SHARED = `
  space s {
    t: real in [0.0, 1.0]
    w: real in [0.0, 1.0]
    h: real in [0.0, 1.0]
  }
  constraint thin { cfg.t * cfg.t * cfg.t * cfg.w >= 0.001 }
  eigenstate {
    space s
    subject to [thin]
    minimize cfg.t * cfg.t * cfg.t * cfg.w + cfg.h * cfg.h as work
    strategy grid mode one
  }
`;

// Every subterm reads both dimensions, so there is nothing to reuse across
// configurations: this is the shape most real workloads have, and the memo must
// leave it alone (no hits, same node count).
const NO_SHARING = `
  space s {
    x: real in [0.0, 1.0]
    y: real in [0.0, 1.0]
  }
  constraint both { cfg.x * cfg.y >= 0.0 }
  eigenstate {
    space s
    subject to [both]
    minimize cfg.x * cfg.x * cfg.y + cfg.y * cfg.y * cfg.x as work
    strategy grid mode one
  }
`;

// An impure callee: `mark` prints. The call site must not be memoized, and the
// program must still print once per evaluation rather than once per cache key.
const IMPURE = `
  fn mark(x: int) -> int { print x return x }
  space s { a: int in [0, 1] b: int in [0, 2] }
  eigenstate {
    space s
    minimize mark(cfg.a) + cfg.b as work
    strategy grid mode all
  }
`;

function semantic(report) {
  // Everything that is a search result. The memo is allowed to change the
  // counters and the declaration-cache status, and nothing else.
  return {
    errors: report.errors,
    returns: report.returns,
    thermo: report.thermo,
    eigenstates: report.eigenstates.map((search) => {
      const clean = { ...search };
      delete clean.nodeReuse;
      delete clean.reuse;
      delete clean.evaluation;
      delete clean.cache;
      clean.eigenstates = search.eigenstates.map((entry) => {
        const evidence = { ...entry.evidence };
        delete evidence.reuse;
        evidence.constraint_results = (evidence.constraint_results || []).map((result) => {
          const cleanResult = { ...result };
          delete cleanResult.reused;
          return cleanResult;
        });
        return { ...entry, evidence };
      });
      return clean;
    }),
  };
}

async function run(source, options = {}) {
  const { countEvaluatedNodes = true, ...rest } = options;
  const ast = parse(source);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], `checker refused the fixture: ${checked.errors.join('; ')}`);
  const log = console.log;
  console.log = () => {};
  try {
    return await evaluateProgram(ast, {
      resolution: 9, countEvaluatedNodes, quiet: true, ...rest,
    });
  } finally {
    console.log = log;
  }
}

function nodes(report) {
  return report.eigenstates.reduce(
    (sum, search) => sum + (search.evaluation ? search.evaluation.evaluatedNodes : 0), 0);
}

test('node memo: a shared subterm is evaluated once per key and the result is unchanged', async () => {
  const plain = await run(SHARED, { nodeMemo: false });
  const memo = await run(SHARED, { nodeMemo: true });

  assert.deepEqual(semantic(memo), semantic(plain), 'memoized result differs from the unmemoized one');

  const record = memo.eigenstates[0].nodeReuse;
  assert.equal(record.enabled, true);
  assert.ok(record.eligible > 0, 'no subtree was eligible');
  assert.ok(record.hits > 0, 'the shared product was never reused');
  assert.equal(record.evaluations, record.misses);

  // The baseline must be the honest one: with the memo off there is no reuse at
  // all, and the counters say so rather than reporting zeros that could also
  // mean "not measured".
  assert.equal(plain.eigenstates[0].nodeReuse.enabled, false);
  assert.equal(plain.eigenstates[0].nodeReuse.hits, 0);

  // A hit skips the node *and its subtree*, so the work removed is at least the
  // number of hits. This is the property that makes the counter a measurement
  // of work rather than of intent.
  assert.ok(nodes(memo) < nodes(plain), `no work removed: ${nodes(memo)} vs ${nodes(plain)}`);
  assert.ok(nodes(plain) - nodes(memo) >= record.hits,
    `${record.hits} hits removed only ${nodes(plain) - nodes(memo)} nodes`);
});

test('node memo: a space where every subterm reads every dimension has nothing to reuse', async () => {
  const plain = await run(NO_SHARING, { nodeMemo: false });
  const memo = await run(NO_SHARING, { nodeMemo: true });
  assert.deepEqual(semantic(memo), semantic(plain));
  assert.equal(memo.eigenstates[0].nodeReuse.enabled, false);
  assert.equal(nodes(memo), nodes(plain), 'the memo changed work on a workload with no reuse');
});

test('node memo: an impure callee is a barrier, so its call site is not planned', () => {
  const ast = parse(IMPURE);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, []);
  const decl = ast.decls.find((d) => d.kind === 'Eigenstate');
  const space = ast.decls.find((d) => d.kind === 'Space' && d.name === decl.space);
  const plan = planNodeMemo({
    objectives: decl.objectives,
    constraints: [],
    functions: analyzeFunctionPurity(ast.decls),
    dimensionCount: space.dims.length,
  });
  // `mark(cfg.a)` is a pure-looking subterm by size, but `mark` prints. The
  // `cfg.a` argument inside it may still be memoized; the call may not.
  const planned = [...plan.eligible.keys()];
  assert.ok(planned.every((node) => node.kind !== 'Call'), 'an impure call site was planned');
  assert.ok(plan.stats.barriers > 0, 'the impure call was not counted as a barrier');
  // The plan is a pure function of the AST: asking again gives the same answer.
  const again = planNodeMemo({
    objectives: decl.objectives,
    constraints: [],
    functions: analyzeFunctionPurity(ast.decls),
    dimensionCount: space.dims.length,
  });
  assert.deepEqual([...again.eligible.keys()], planned);
});

test('node memo: the plan refuses an unknown callee rather than assuming purity', () => {
  // No functions map at all: every name is unknown, so no call may be cached.
  const ast = parse(IMPURE);
  checkProgram(ast);
  const decl = ast.decls.find((d) => d.kind === 'Eigenstate');
  const plan = planNodeMemo({
    objectives: decl.objectives,
    constraints: [],
    functions: new Map(),
    dimensionCount: 2,
  });
  assert.ok([...plan.eligible.keys()].every((node) => node.kind !== 'Call'));
});

test('node memo: an object value is never stored, so two configurations cannot share one', () => {
  const memo = new NodeMemo();
  const node = { kind: 'Binary', op: '+', left: { kind: 'Number', value: 1 }, right: { kind: 'Number', value: 2 } };
  const slot = {};
  memo.begin({ eligible: new Map([[node, { deps: [], slot }]]), stats: {}, minSize: 1 });
  const cfg = {};
  memo.set(node, cfg, { x: 1 });
  assert.equal(memo.get(node, cfg), undefined, 'an object value was cached');
  memo.set(node, cfg, 0);
  assert.equal(memo.get(node, cfg), 0, 'a scalar value was not cached');
  // `false` and `0` are values, not absences: the sentinel is `undefined` alone.
  memo.set(node, cfg, false);
  assert.equal(memo.get(node, cfg), false);
  memo.end();
  assert.equal(memo.active, false);
});

test('node memo: structurally identical subtrees share one slot, so two objectives share one cache', () => {
  const leaf = (field) => ({ kind: 'Field', object: { kind: 'Ident', name: 'cfg' }, field });
  const product = () => ({
    kind: 'Binary',
    op: '*',
    left: { kind: 'Binary', op: '*', left: leaf('t'), right: leaf('t') },
    right: leaf('t'),
  });
  const first = product();
  const second = product();
  const plan = planNodeMemo({
    objectives: [{ expr: first }, { expr: second }],
    constraints: [],
    functions: new Map(),
    // The subtree reads the space's only dimension, so it has no dependency
    // subset to reuse; the only reuse on offer is that the same expression is
    // written twice.
    dimensionCount: 1,
  });
  const a = plan.eligible.get(first);
  const b = plan.eligible.get(second);
  assert.ok(a && b, 'the duplicated subterm was not planned');
  assert.equal(a.slot, b.slot, 'identical subtrees did not share a cache slot');
  assert.deepEqual(a.deps, ['t']);
  // Sharing the slot is what makes the second reader a hit rather than a miss.
  const cfg = { t: 2 };
  assert.equal(memoRead(plan, first, cfg), 8);
  assert.equal(memoRead(plan, second, cfg), 8);
});

function memoRead(plan, node, cfg) {
  const memo = new NodeMemo();
  memo.begin(plan);
  const cached = memo.get(node, cfg);
  if (cached !== undefined) return cached;
  const value = cfg.t * cfg.t * cfg.t;   // what the subtree evaluates to
  memo.set(node, cfg, value);
  return memo.get(node, cfg);
}

test('node memo: the declaration cache does not hand a memo-disabled run a memo-enabled entry', async () => {
  const dir = join(work, 'cache-opt-out');
  const first = await run(SHARED, { nodeMemo: true, cache: dir, resolution: 3 });
  assert.equal(first.eigenstates[0].nodeReuse.enabled, true);
  assert.equal(first.cache.computed, 1);

  const second = await run(SHARED, { nodeMemo: false, cache: dir, resolution: 3 });
  assert.equal(second.cache.computed, 1, 'the opt-out read the memo-enabled entry');
  assert.equal(second.cache.reused, 0);
  assert.match(second.eigenstates[0].cache.key, /-node-memo-disabled$/);
  assert.equal(second.eigenstates[0].nodeReuse.enabled, false);

  const third = await run(SHARED, { nodeMemo: true, cache: dir, resolution: 3 });
  assert.equal(third.cache.reused, 1, 'the memo-enabled entry was not reused');
  assert.equal(third.eigenstates[0].nodeReuse.enabled, true);
  assert.ok(readdirSync(dir).length > 0);
});

test('node memo: the corpus keeps its results and the memo is inert where there is nothing to reuse', async () => {
  // Two real examples where the memo actually fires — the Pareto search's
  // objectives share a thermal subterm and the budgeted search repeats one —
  // so this is the case where a wrong cache would show up as a different
  // result. (The orbital example is the control that reuses nothing; it is
  // measured in `bench/node_memo.mjs`, whose `main` runs a full propagation and
  // would dominate a unit test.)
  for (const name of ['pareto_thermal', 'budgeted_search']) {
    const source = readFileSync(join(ROOT, 'examples', `${name}.es`), 'utf8');
    // The counter is not needed here: this test asks whether the results are
    // identical, and the node counts are measured in the first test and in
    // bench/node_memo.mjs.
    const plain = await run(source, { nodeMemo: false, resolution: 4, countEvaluatedNodes: false });
    const memo = await run(source, { nodeMemo: true, resolution: 4, countEvaluatedNodes: false });
    assert.deepEqual(semantic(memo), semantic(plain), `${name}: memo changed the result`);
  }
});
