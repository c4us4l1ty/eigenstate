// I2 slice 1: constraint-level reuse is keyed by the transitive inputs that
// actually affect a predicate. These tests use small deterministic grids so
// hits, invalidation, short-circuiting, and evidence are observable without a
// timing assertion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { analyzeProgramReuse } from '../src/constraint-reuse.mjs';
import { Runtime } from '../src/runtime.mjs';
import { solveEigenstate } from '../src/solver.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileC as emitC } from '../src/codegen/c.mjs';
import {
  compileNative, compileC as buildC, detectCc, detectRustc,
} from '../src/codegen/native.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-constraint-reuse-'));
const CLI = fileURLToPath(new URL('../bin/eigenstate.mjs', import.meta.url));
process.on('exit', () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ } });

const GRID = `
  space s { x: int in [0, 1] y: int in [0, 2] }
  constraint cx { cfg.x >= 0 }
  constraint cy { cfg.y >= 0 }
  eigenstate { space s subject to [cx, cy] minimize cfg.x + cfg.y as z mode all }
`;
const SUBSAMPLE = GRID.replace('mode all', 'mode all strategy subsample 4');
const ONE = GRID.replace('minimize cfg.x + cfg.y as z mode all', 'maximize cfg.x + cfg.y as z mode one');
const REJECT = GRID.replace('cfg.x >= 0', 'cfg.x > 0');
const MIXED = `
  fn mark(x: int) -> int { print x return x }
  fn loudMark(x: int) -> int { return mark(x) }
  space s { x: int in [0, 1] y: int in [0, 2] }
  constraint pure { cfg.x >= 0 }
  constraint loud { loudMark(cfg.y) > 0 }
  eigenstate { space s subject to [pure, loud] minimize cfg.x + cfg.y as z mode all }
`;
const SHORT_CIRCUIT = `
  fn mark(x: int) -> int { print x return x }
  space s { x: int in [0, 1] y: int in [0, 1] }
  constraint first { cfg.x > 0 cfg.y > 0 }
  constraint loud { mark(cfg.x) > 0 }
  eigenstate { space s subject to [first, loud] minimize cfg.x + cfg.y as z mode all }
`;
const HELPER = `
  fn get(x: int) -> int { let v = x v = v + 1 return v }
  fn getAgain(x: int) -> int { return get(x) }
  space s { x: int in [0, 1] y: int in [0, 2] }
  constraint c { getAgain(cfg.x) >= 1 }
  eigenstate { space s subject to [c] minimize cfg.x + cfg.y as z mode all }
`;
const DUPLICATE = `
  space s { x: int in [0, 1] y: int in [0, 1] }
  constraint c { cfg.x >= 0 }
  eigenstate { space s subject to [c, c] mode all }
`;
const DUPLICATE_THREE = `
  space s { x: int in [0, 1] y: int in [0, 1] }
  constraint c { cfg.x >= 0 }
  constraint d { cfg.y >= 0 }
  eigenstate { space s subject to [c, c, d] mode all }
`;
const DUPLICATE_MIXED = `
  fn mark(x: int) -> int { print x return x }
  space s { x: int in [0, 1] y: int in [0, 1] }
  constraint pure { cfg.x >= 0 }
  constraint loud { mark(cfg.y) >= 0 }
  eigenstate { space s subject to [pure, loud, pure] mode all }
`;
const PROFILES = `
  profile p { bound: int = 0 }
  profile q { bound: int = 1 }
  space s { x: int in [0, 1] y: int in [0, 1] }
  constraint c { cfg.x <= profile.bound }
  eigenstate { space s profile p subject to [c] minimize cfg.x + cfg.y as z mode all }
  eigenstate { space s profile q subject to [c] minimize cfg.x + cfg.y as z mode all }
`;

async function interpret(src, options = {}) {
  const report = await evaluateProgram(parse(src), { resolution: 3, ...options });
  assert.deepEqual(report.errors, []);
  return report;
}

async function interpretWithOutput(src, options = {}) {
  const output = [];
  const original = console.log;
  console.log = (...args) => { output.push(args.map(String).join(' ')); };
  try {
    return { report: await interpret(src, options), output };
  } finally {
    console.log = original;
  }
}

function records(stdout) {
  return stdout.split('\n').map((line) => line.trim())
    .filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
}

function oneRecord(stdout, profile = null) {
  const matches = records(stdout).filter((record) => record.space
    && (profile === null || record.profile === profile));
  assert.equal(matches.length, 1, `expected one search record for ${profile || 'default'}`);
  return matches[0];
}

function rustBinary(src, name, options = {}) {
  return compileNative(compileRust(parse(src), { resolution: 3, ...options }), {
    out: join(workDir, name),
  });
}

function cBinary(src, name, options = {}) {
  return buildC(emitC(parse(src), { resolution: 3, ...options }), {
    out: join(workDir, name),
  });
}

function assertSearchParity(expected, actual) {
  assert.equal(actual.total, expected.total);
  assert.equal(actual.considered, expected.considered);
  assert.equal(actual.admissible, expected.admissible);
  assert.equal(actual.returned, expected.returned);
  assert.deepEqual(actual.reuse, expected.reuse);
  assert.deepEqual(actual.eigenstates.map((entry) => entry.config),
    expected.eigenstates.map((entry) => entry.config));
  assert.deepEqual(actual.eigenstates.map((entry) => entry.objectives),
    expected.eigenstates.map((entry) => entry.objectives));
  assert.deepEqual(actual.eigenstates.map((entry) => entry.classification),
    expected.eigenstates.map((entry) => entry.classification));
  assert.deepEqual(actual.eigenstates.map((entry) => entry.constraint_results),
    expected.eigenstates.map((entry) => entry.evidence.constraint_results));
}

function reused(search) {
  return search.eigenstates.map((entry) => entry.evidence.constraint_results.map((result) => result.reused));
}

test('constraint reuse: projected keys invalidate only their declared inputs', async () => {
  const enabled = (await interpret(GRID)).eigenstates[0];
  assert.deepEqual(enabled.reuse, {
    enabled: true,
    hits: 7,
    misses: 5,
    evaluations: 5,
    constraints: {
      cx: { hits: 4, misses: 2, evaluations: 2 },
      cy: { hits: 3, misses: 3, evaluations: 3 },
    },
  });
  assert.deepEqual(reused(enabled), [
    [false, false], [true, false], [true, false],
    [false, true], [true, true], [true, true],
  ]);

  const disabled = (await interpret(GRID, { constraintReuse: false })).eigenstates[0];
  assert.equal(disabled.reuse.enabled, false);
  assert.deepEqual(disabled.eigenstates.map((entry) => entry.config),
    enabled.eigenstates.map((entry) => entry.config));
  assert.ok(disabled.eigenstates.every((entry) => entry.evidence.constraint_results
    .every((result) => result.reused === false)));

  // Reduction must carry the filtering evidence, not recompute it after the
  // winner has been selected.
  const one = (await interpret(ONE)).eigenstates[0];
  assert.deepEqual(one.eigenstates[0].config, { x: 1, y: 2 });
  assert.deepEqual(reused(one), [[true, true]]);
});

test('constraint reuse: evaluated-node counters count work, not cache hits', async () => {
  const ordinary = (await interpret(GRID, {
    constraintReuse: false, countEvaluatedNodes: true,
  })).eigenstates[0];
  const enabled = (await interpret(GRID, {
    countEvaluatedNodes: true,
  })).eigenstates[0];
  assert.ok(enabled.evaluation.evaluatedNodes < ordinary.evaluation.evaluatedNodes);
  assert.equal(enabled.evaluation.evidenceNodes, 0);
  assert.deepEqual(enabled.eigenstates.map((entry) => entry.config),
    ordinary.eigenstates.map((entry) => entry.config));

  const cache = join(workDir, 'node-counter-cache');
  await evaluateProgram(parse(GRID), { resolution: 3, cache, countEvaluatedNodes: true });
  const cached = await evaluateProgram(parse(GRID), {
    resolution: 3, cache, countEvaluatedNodes: true,
  });
  assert.equal(cached.cache.reused, 1);
  assert.equal(cached.eigenstates[0].evaluation.evaluatedNodes, 0);
});

test('constraint reuse: evaluated-node categories survive concurrent evidence', async () => {
  async function categoryProbe(mode) {
    const source = `
      space s { x: int in [0, 1] y: int in [0, 1] }
      constraint c { delay(cfg.x) > 0 }
      eigenstate { space s subject to [c] minimize 0 as z mode ${mode} }
    `;
    const ast = parse(source);
    const rt = new Runtime();
    for (const decl of ast.decls) {
      if (decl.kind === 'Space') rt.spaces.set(decl.name, decl);
      if (decl.kind === 'Constraint') rt.constraints.set(decl.name, decl);
    }
    // This embedder-only asynchronous function forces two evidence builders
    // to overlap. The first four calls are filtering; later calls are evidence.
    let calls = 0;
    let release;
    let notify;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { notify = resolve; });
    rt.fns.set('delay', async (x) => {
      calls += 1;
      if (calls > 4 && mode === 'all' && calls > 5) {
        notify();
        await gate;
      }
      return x + 1;
    });
    rt.constraintReuse = new Map();
    rt.evaluationStats = { nodes: 0, category: 'other' };
    const solving = solveEigenstate(ast.decls.find((decl) => decl.kind === 'Eigenstate'), rt, {
      resolution: 3, constraintReuse: false,
    });
    if (mode === 'all') {
      await started;
      release();
    }
    await solving;
    return rt.evaluationStats;
  }

  const all = await categoryProbe('all');
  const one = await categoryProbe('one');
  assert.equal(all.evidence, one.evidence * 4);
  assert.equal(all.other || 0, 0);
  assert.equal(all.nodes, all.constraint + all.objective + all.evidence + (all.other || 0));
});

test('constraint reuse: the real damping feasibility workload exceeds the node exit criterion', async () => {
  const source = readFileSync(new URL('../bench/workloads/damping_feasibility.es', import.meta.url), 'utf8');
  const ordinary = (await interpret(source, {
    resolution: 16, constraintReuse: false, countEvaluatedNodes: true,
  })).eigenstates[0];
  const enabled = (await interpret(source, {
    resolution: 16, countEvaluatedNodes: true,
  })).eigenstates[0];
  const semantic = (search) => ({
    total: search.total,
    admissible: search.admissible,
    returned: search.returned,
    eigenstates: search.eigenstates.map((entry) => ({
      config: entry.config,
      objective: entry.objective,
      objectives: entry.objectives,
      constraint_results: entry.evidence.constraint_results.map((result) => {
        const { reused, ...semanticResult } = result;
        return semanticResult;
      }),
    })),
  });
  assert.deepEqual(semantic(enabled), semantic(ordinary));
  assert.ok(ordinary.evaluation.evaluatedNodes >= 10 * enabled.evaluation.evaluatedNodes,
    `expected at least 10x fewer nodes, got ${ordinary.evaluation.evaluatedNodes} -> ${enabled.evaluation.evaluatedNodes}`);
  assert.deepEqual(enabled.reuse.constraints.stable, { hits: 272, misses: 17, evaluations: 17 });
});

test('constraint reuse: the declaration cache cannot bypass the opt-out', async () => {
  const cache = join(workDir, 'declaration-cache');
  const enabled = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  const disabled = await evaluateProgram(parse(GRID), {
    resolution: 3, cache, constraintReuse: false,
  });
  const enabledAgain = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(enabled.eigenstates[0].reuse.enabled, true);
  assert.equal(disabled.eigenstates[0].reuse.enabled, false);
  assert.equal(disabled.cache.reused, 0);
  assert.match(disabled.eigenstates[0].cache.key, /-constraint-reuse-disabled$/);
  assert.equal(enabledAgain.cache.reused, 1);
  assert.equal(enabledAgain.eigenstates[0].reuse.enabled, true);
  assert.equal(disabled.eigenstates[0].lineage.key, enabled.eigenstates[0].lineage.key);
});

test('constraint reuse: a legacy declaration-cache entry is recomputed with complete evidence', async () => {
  const cache = join(workDir, 'legacy-cache');
  const first = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(first.cache.computed, 1);
  const [name] = readdirSync(cache).filter((entry) => entry.endsWith('.json'));
  assert.ok(name, 'expected a stored declaration-cache entry');
  const file = join(cache, name);
  const entry = JSON.parse(readFileSync(file, 'utf8'));
  delete entry.result.reuse;
  for (const eigenstate of entry.result.eigenstates) {
    delete eigenstate.evidence.reuse;
    for (const result of eigenstate.evidence.constraint_results) delete result.reused;
  }
  writeFileSync(file, JSON.stringify(entry, null, 1));

  const recomputed = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(recomputed.cache.computed, 1);
  assert.equal(recomputed.cache.reused, 0);
  assert.equal(recomputed.eigenstates[0].reuse.enabled, true);
  assert.ok(recomputed.eigenstates[0].eigenstates.every((eigenstate) =>
    eigenstate.evidence.constraint_results.every((result) => typeof result.reused === 'boolean')));

  // A missing evidence array is not a vacuous success either: an old entry
  // without per-check reuse markers must be recomputed just like one with the
  // markers deleted.
  const [recomputedName] = readdirSync(cache).filter((entry) => entry.endsWith('.json'));
  const recomputedFile = join(cache, recomputedName);
  const incomplete = JSON.parse(readFileSync(recomputedFile, 'utf8'));
  delete incomplete.result.eigenstates[0].evidence.constraint_results;
  writeFileSync(recomputedFile, JSON.stringify(incomplete, null, 1));
  const missingArray = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(missingArray.cache.computed, 1);
  assert.equal(missingArray.cache.reused, 0);

  // The nested evidence copy is part of the current interpreter schema too.
  // Do not accept a partially updated entry just because its outer counters
  // and per-check markers were written by a newer run.
  const [partialName] = readdirSync(cache).filter((entry) => entry.endsWith('.json'));
  const partialFile = join(cache, partialName);
  const partial = JSON.parse(readFileSync(partialFile, 'utf8'));
  delete partial.result.eigenstates[0].evidence.reuse;
  writeFileSync(partialFile, JSON.stringify(partial, null, 1));
  const missingNestedReuse = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(missingNestedReuse.cache.computed, 1);
  assert.equal(missingNestedReuse.cache.reused, 0);

  const [counterName] = readdirSync(cache).filter((entry) => entry.endsWith('.json'));
  const counterFile = join(cache, counterName);
  const missingCounter = JSON.parse(readFileSync(counterFile, 'utf8'));
  delete missingCounter.result.eigenstates[0].evidence.reuse.hits;
  writeFileSync(counterFile, JSON.stringify(missingCounter, null, 1));
  const missingCounterResult = await evaluateProgram(parse(GRID), { resolution: 3, cache });
  assert.equal(missingCounterResult.cache.computed, 1);
  assert.equal(missingCounterResult.cache.reused, 0);
});

test('constraint reuse: declaration cache rejects incomplete or inconsistent evidence', async () => {
  async function recomputeAfter(mutate, name) {
    const cache = join(workDir, name);
    await evaluateProgram(parse(GRID), { resolution: 3, cache });
    const file = join(cache, readdirSync(cache).find((entry) => entry.endsWith('.json')));
    const entry = JSON.parse(readFileSync(file, 'utf8'));
    mutate(entry);
    writeFileSync(file, JSON.stringify(entry));
    const report = await evaluateProgram(parse(GRID), { resolution: 3, cache });
    assert.equal(report.cache.computed, 1, `${name}: invalid entry was not recomputed`);
    assert.equal(report.cache.reused, 0, `${name}: invalid entry was reused`);
  }

  await recomputeAfter((entry) => {
    entry.result.eigenstates[0].evidence.constraint_results = [];
  }, 'empty-constraint-evidence');

  await recomputeAfter((entry) => {
    entry.result.eigenstates = [];
  }, 'empty-eigenstate-list');

  await recomputeAfter((entry) => {
    const records = [entry.result.reuse, ...entry.result.eigenstates.map((eigenstate) => eigenstate.evidence.reuse)];
    for (const reuse of records) {
      reuse.constraints.cx.evaluations += 1;
      reuse.evaluations += 1;
    }
  }, 'inconsistent-reuse-counters');

  await recomputeAfter((entry) => {
    entry.result.eigenstates[0].evidence.constraint_results[0].constraint = 'cy';
  }, 'wrong-constraint-occurrence');

  await recomputeAfter((entry) => {
    entry.result.eigenstates[0].evidence.constraint_results[0].checks.pop();
  }, 'truncated-check-evidence');
});

test('constraint reuse: replay and array mutation fail closed', async () => {
  const replay = `
    store log chained { record x = 1 }
    space s { x: int in [0, 1] }
    constraint c { replay log >= 0 }
    eigenstate { space s subject to [c] mode all }
  `;
  const replaySearch = (await interpret(replay)).eigenstates[0];
  assert.equal(replaySearch.reuse.enabled, false);
  assert.equal(analyzeProgramReuse(parse(replay).decls).get('c').pure, false);

  const mutation = `
    fn f(x: int) -> int { let a = [x, x] a[0] = x + 1 return a[0] }
    space s { x: int in [0, 1] y: int in [0, 1] }
    constraint c { f(cfg.x) > 0 }
    eigenstate { space s subject to [c] mode all }
  `;
  assert.equal(analyzeProgramReuse(parse(mutation).decls).get('c').pure, false);
  const mutationSearch = (await interpret(mutation)).eigenstates[0];
  assert.equal(mutationSearch.reuse.enabled, false);
});

test('constraint reuse: bare cfg and profile values fail closed', async () => {
  const bareCfg = `
    fn get(c: cfg) -> int { return c.x }
    space s { x: int in [0, 1] y: int in [0, 1] }
    constraint c { get(cfg) > 0 }
    eigenstate { space s subject to [c] mode all }
  `;
  assert.equal(analyzeProgramReuse(parse(bareCfg).decls).get('c').pure, false);
  const ordinary = await interpret(bareCfg, { constraintReuse: false });
  const enabled = await interpret(bareCfg);
  assert.equal(enabled.eigenstates[0].reuse.enabled, false);
  assert.deepEqual(enabled.eigenstates[0].eigenstates.map((entry) => entry.config),
    ordinary.eigenstates[0].eigenstates.map((entry) => entry.config));
  assert.equal(enabled.eigenstates[0].admissible, ordinary.eigenstates[0].admissible);

  const bareProfile = `
    profile p { bound: int = 1 }
    fn get(p: int) -> int { return p.bound }
    space s { x: int in [0, 1] }
    constraint c { get(profile) > 0 }
    eigenstate { space s profile p subject to [c] mode all }
  `;
  assert.equal(analyzeProgramReuse(parse(bareProfile).decls).get('c').pure, false);
  const profileSearch = (await interpret(bareProfile)).eigenstates[0];
  assert.equal(profileSearch.reuse.enabled, false);
});

test('constraint reuse: unknown executable nodes fail closed but record metadata does not', () => {
  const declarations = (body) => [
    { kind: 'Space', name: 's', dims: [] },
    { kind: 'Constraint', name: 'c', body },
    { kind: 'Eigenstate', space: 's', subjectTo: ['c'] },
  ];
  assert.equal(analyzeProgramReuse(declarations([{}])).get('c').pure, false);
  assert.equal(analyzeProgramReuse(declarations([{ kind: 'FutureSyntax' }])).get('c').pure, false);
  for (const body of [undefined, null, 'not-a-body', [null], [42]]) {
    assert.equal(analyzeProgramReuse(declarations(body)).get('c').pure, false,
      `malformed constraint body ${String(body)} must fail closed`);
  }
  assert.equal(analyzeProgramReuse(declarations([{
    kind: 'Binary', op: '&&', left: { kind: 'Bool', value: false },
    right: { kind: 'Ident', name: 'notDeclared' },
  }])).get('c').pure, false);
  assert.equal(analyzeProgramReuse(declarations([{
    kind: 'Binary', op: '>', left: null, right: { kind: 'Number', value: 0 },
  }])).get('c').pure, false);

  const record = parse(`
    record R { x: int }
    space s { x: int in [0, 1] }
    constraint c { R { x: cfg.x }.x > 0 }
    eigenstate { space s subject to [c] mode all }
  `);
  assert.deepEqual(analyzeProgramReuse(record.decls).get('c'), {
    cfgReads: ['x'], profileReads: [], pure: true,
  });
});

test('constraint reuse: a cached rejection short-circuits later constraints', async () => {
  const search = (await interpret(REJECT)).eigenstates[0];
  assert.deepEqual(search.reuse.constraints, {
    cx: { hits: 4, misses: 2, evaluations: 2 },
    cy: { hits: 0, misses: 3, evaluations: 3 },
  });
  assert.deepEqual(search.eigenstates.map((entry) => entry.config), [
    { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 1, y: 2 },
  ]);
  assert.deepEqual(reused(search), [[false, false], [true, false], [true, false]]);
});

test('constraint reuse: pure reuse coexists with an effectful constraint', async () => {
  const ordinary = await interpretWithOutput(MIXED, { constraintReuse: false });
  const enabled = await interpretWithOutput(MIXED);
  assert.deepEqual(enabled.output, ordinary.output,
    'enabling reuse must not duplicate or reorder effectful predicate output');
  assert.deepEqual(enabled.output, ['0', '1', '2', '0', '1', '2', '1', '2', '1', '2']);
  assert.equal(enabled.report.eigenstates[0].reuse.constraints.pure.hits, 4);
  assert.deepEqual(enabled.report.eigenstates[0].reuse.constraints.loud,
    { hits: 0, misses: 0, evaluations: 0 });
  assert.deepEqual(enabled.report.eigenstates[0].eigenstates.map((entry) => (
    entry.evidence.constraint_results.map((result) => result.reused)
  )), [[true, false], [true, false], [true, false], [true, false]]);

  const shortOrdinary = await interpretWithOutput(SHORT_CIRCUIT, { constraintReuse: false });
  const shortEnabled = await interpretWithOutput(SHORT_CIRCUIT);
  assert.deepEqual(shortEnabled.output, shortOrdinary.output);
  assert.deepEqual(shortEnabled.output, ['1', '1']);
  assert.equal(shortEnabled.report.eigenstates[0].returned, 1);
});

test('constraint reuse: subsampling and profile searches retain independent caches', async () => {
  const sampled = (await interpret(SUBSAMPLE)).eigenstates[0];
  const ordinary = (await interpret(SUBSAMPLE, { constraintReuse: false })).eigenstates[0];
  assert.deepEqual(sampled.eigenstates.map((entry) => entry.config),
    ordinary.eigenstates.map((entry) => entry.config));
  assert.deepEqual(sampled.reuse.constraints, {
    cx: { hits: 2, misses: 2, evaluations: 2 },
    cy: { hits: 2, misses: 2, evaluations: 2 },
  });

  const profiles = await interpret(PROFILES);
  assert.deepEqual(profiles.eigenstates.map((search) => search.admissible), [2, 4]);
  for (const search of profiles.eigenstates) {
    assert.equal(search.reuse.enabled, true);
    assert.deepEqual(search.reuse.constraints.c, { hits: 2, misses: 2, evaluations: 2 });
  }
});

test('constraint reuse: helper calls with local value writes remain cacheable', async () => {
  const search = (await interpret(HELPER)).eigenstates[0];
  assert.deepEqual(search.reuse.constraints.c, { hits: 4, misses: 2, evaluations: 2 });
  if (!detectRustc()) return;
  const built = rustBinary(HELPER, 'helper-reuse');
  assertSearchParity(search, oneRecord(execFileSync(built.binary, { encoding: 'utf8' })));
});

test('constraint reuse: Rust preserves effectful constraints and their evidence', async () => {
  if (!detectRustc()) return;
  const ordinary = await interpretWithOutput(MIXED, { constraintReuse: false });
  const enabled = await interpretWithOutput(MIXED);
  const built = rustBinary(MIXED, 'reuse-rust-mixed-effectful');
  const stdout = execFileSync(built.binary, { encoding: 'utf8' });
  const printed = stdout.split('\n').map((line) => line.trim())
    .filter((line) => line && !line.startsWith('{'));
  assert.deepEqual(printed, ordinary.output);
  assert.deepEqual(printed, enabled.output);
  assertSearchParity(enabled.report.eigenstates[0], oneRecord(stdout));
});

test('constraint reuse: repeated declarations share a cache but retain occurrence evidence', async () => {
  const expected = (await interpret(DUPLICATE)).eigenstates[0];
  assert.deepEqual(expected.reuse.constraints.c, { hits: 6, misses: 2, evaluations: 2 });
  assert.deepEqual(reused(expected), [
    [false, true], [true, true], [false, true], [true, true],
  ]);

  const three = (await interpret(DUPLICATE_THREE)).eigenstates[0];
  assert.deepEqual(Object.keys(three.reuse.constraints), ['c', 'd']);
  assert.deepEqual(three.reuse.constraints.d, { hits: 2, misses: 2, evaluations: 2 });

  const mixedOrdinary = await interpretWithOutput(DUPLICATE_MIXED, { constraintReuse: false });
  const mixedEnabled = await interpretWithOutput(DUPLICATE_MIXED);
  assert.deepEqual(mixedEnabled.output, mixedOrdinary.output);
  const mixed = mixedEnabled.report.eigenstates[0];
  assert.deepEqual(mixed.reuse.constraints.pure, { hits: 6, misses: 2, evaluations: 2 });
  assert.deepEqual(mixed.reuse.constraints.loud, { hits: 0, misses: 0, evaluations: 0 });

  if (detectRustc()) {
    assertSearchParity(expected, oneRecord(execFileSync(rustBinary(DUPLICATE, 'reuse-rust-duplicate').binary, { encoding: 'utf8' })));
    assertSearchParity(three, oneRecord(execFileSync(rustBinary(DUPLICATE_THREE, 'reuse-rust-duplicate-three').binary, { encoding: 'utf8' })));
    assertSearchParity(mixed, oneRecord(execFileSync(rustBinary(DUPLICATE_MIXED, 'reuse-rust-duplicate-mixed').binary, { encoding: 'utf8' })));
  }
  if (detectCc()) {
    assertSearchParity(expected, oneRecord(execFileSync(cBinary(DUPLICATE, 'reuse-c-duplicate').binary, { encoding: 'utf8' })));
    assertSearchParity(three, oneRecord(execFileSync(cBinary(DUPLICATE_THREE, 'reuse-c-duplicate-three').binary, { encoding: 'utf8' })));
  }
});

test('constraint reuse: CLI flags reach interpreter and native emitters', () => {
  const file = join(workDir, 'cli-grid.es');
  writeFileSync(file, GRID);
  const cli = (args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };
  const cliJson = (args) => JSON.parse(cli(args));
  assert.match(cli(['--help']), /eigenstate measure[^\n]*--constraint-reuse\|--no-constraint-reuse/);

  const disabled = cliJson(['solve', file, '--resolution', '3', '--json', '--no-constraint-reuse']);
  const enabled = cliJson(['solve', file, '--resolution', '3', '--json', '--constraint-reuse']);
  assert.equal(disabled[0].reuse.enabled, false);
  assert.equal(enabled[0].reuse.enabled, true);
  assert.deepEqual(enabled[0].reuse.constraints.cx, { hits: 4, misses: 2, evaluations: 2 });
  const runDisabled = cliJson(['run', file, '--resolution', '3', '--json', '--no-constraint-reuse']);
  assert.equal(runDisabled.eigenstates[0].reuse.enabled, false);

  if (detectRustc()) {
    for (const [mode, flag] of [['on', '--constraint-reuse'], ['off', '--no-constraint-reuse']]) {
      const emitted = join(workDir, `cli-${mode}.rs`);
      cli(['compile', file, '--resolution', '3', flag, '--emit-rust', emitted,
        '--out', join(workDir, `cli-${mode}-rust`)]);
      const source = readFileSync(emitted, 'utf8');
      assert.equal(source.includes('EIG_REUSE_0'), mode === 'on');
    }
  }
  if (detectCc()) {
    for (const [mode, flag] of [['on', '--constraint-reuse'], ['off', '--no-constraint-reuse']]) {
      const emitted = join(workDir, `cli-${mode}.c`);
      cli(['compile', file, '--backend', 'c', '--resolution', '3', flag, '--emit-c', emitted,
        '--out', join(workDir, `cli-${mode}-c`)]);
      const source = readFileSync(emitted, 'utf8');
      assert.equal(source.includes('eig_cache_valid'), mode === 'on');
    }
  }

  // measure has its own compile path; forwarding must be tested there too,
  // not inferred from the compile command above.
  for (const [backend, available, marker] of [
    ['rust', detectRustc(), 'EIG_REUSE_0'],
    ['c', detectCc(), 'eig_cache_valid'],
  ]) {
    if (!available) continue;
    for (const [mode, flag] of [['on', '--constraint-reuse'], ['off', '--no-constraint-reuse']]) {
      const result = JSON.parse(cli([
        'measure', file, '--backend', backend, '--resolution', '3', '--runs', '1',
        '--json', flag, '--out', join(workDir, `measure-${backend}-${mode}`),
      ]));
      const source = readFileSync(result.build.source, 'utf8');
      assert.equal(source.includes(marker), mode === 'on', `${backend} measure ${mode}`);
    }
  }
});

test('constraint reuse: Rust and C preserve results, counters, and evidence', async () => {
  const grid = (await interpret(GRID)).eigenstates[0];
  const disabledGrid = (await interpret(GRID, { constraintReuse: false })).eigenstates[0];
  const one = (await interpret(ONE)).eigenstates[0];
  const sampled = (await interpret(SUBSAMPLE)).eigenstates[0];
  const feasibilitySource = readFileSync(new URL('../bench/workloads/damping_feasibility.es', import.meta.url), 'utf8');
  const feasibility = (await interpret(feasibilitySource, { resolution: 16 })).eigenstates[0];

  if (detectRustc()) {
    for (const [name, src, expected] of [
      ['grid', GRID, grid], ['subsample', SUBSAMPLE, sampled], ['one', ONE, one],
      ['feasibility', feasibilitySource, feasibility],
    ]) {
      const built = rustBinary(src, `reuse-rust-${name}`, name === 'feasibility' ? { resolution: 16 } : {});
      assertSearchParity(expected, oneRecord(execFileSync(built.binary, { encoding: 'utf8' })));
    }
    const disabledSource = compileRust(parse(GRID), { resolution: 3, constraintReuse: false });
    assert.ok(!disabledSource.includes('EIG_REUSE_0'));
    const disabled = rustBinary(GRID, 'reuse-rust-grid-disabled', { constraintReuse: false });
    assertSearchParity(disabledGrid, oneRecord(execFileSync(disabled.binary, { encoding: 'utf8' })));
  }

  if (detectCc()) {
    // C currently lowers grid searches, but deliberately refuses subsample.
    for (const [name, src, expected] of [
      ['grid', GRID, grid], ['one', ONE, one], ['feasibility', feasibilitySource, feasibility],
    ]) {
      const built = cBinary(src, `reuse-c-${name}`, name === 'feasibility' ? { resolution: 16 } : {});
      assertSearchParity(expected, oneRecord(execFileSync(built.binary, { encoding: 'utf8' })));
    }
    const disabledSource = emitC(parse(GRID), { resolution: 3, constraintReuse: false });
    assert.ok(!disabledSource.includes('eig_cache_valid'));
    const disabled = cBinary(GRID, 'reuse-c-grid-disabled', { constraintReuse: false });
    assertSearchParity(disabledGrid, oneRecord(execFileSync(disabled.binary, { encoding: 'utf8' })));
  }
});
