// Lineage and incremental invalidation (src/lineage.mjs, src/cache.mjs).
//
// The feature is one rule with two consequences, and the tests are shaped that
// way:
//
//   1. *The key is the closure.* Every declaration a search reaches — through
//      the constraints to the functions they call, through the profile and the
//      cost model, and through the space — contributes to the digest its result
//      is stored under. A test that changes a leaf (`mu_earth`) and requires the
//      search's key to move is testing the "transitive" part; a test that
//      changes `main` and requires the key to stay is testing that the closure
//      is not simply "the whole file".
//   2. *Reuse is exact, and a miss says why.* Computed results are reused only
//      under an identical digest; when they are not, the report names the
//      declaration that changed rather than saying "stale".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import {
  buildLineage, searchKey, searchParts, canonical, digest, closureBlock, evidenceLineage, TOOL,
} from '../src/lineage.mjs';
import { buildEsir } from '../src/esir.mjs';
import { openCache, CacheError } from '../src/cache.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-lineage-test-'));
test.after(() => rmSync(workDir, { recursive: true, force: true }));

const pkgs = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** A small program with one search; `energy_bound` and `gain` are the knobs. */
const program = ({ energy_bound = '0.5', gain = '2.0', note = 'search' } = {}) => `
profile goal {
    energy_bound: real = ${energy_bound}
}

fn gain(x: real) -> real {
    return x * ${gain}
}

fn scorer(x: real) -> real {
    return gain(x)
}

constraint within {
    scorer(cfg.x) <= profile.energy_bound
}

space line {
    x: real in [0.0, 1.0]
}

eigenstate {
    space line
    profile goal
    subject to [within]
    minimize scorer(cfg.x) as score
    mode one
}

fn main {
    print "${note}"
}
`;

const lineageOf = (src) => buildLineage(parse(src));
const onlySearch = (lineage) => lineage.searches[0];
const keyOf = (src, opts) => searchKey(onlySearch(lineageOf(src)), opts);

const runCache = async (src, dir, opts = {}) => {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const orig = console.log;
  console.log = () => {};
  try {
    return await evaluateProgram(ast, { resolution: 16, source: opts.source ?? 'inline.es', cache: dir });
  } finally { console.log = orig; }
};

// ---------------------------------------------------------------------------
// 1. The digest is content, not text
// ---------------------------------------------------------------------------

test('lineage: formatting and comments do not change a digest', () => {
  const a = 'fn f(x: real) -> real { return x * 2.0 }';
  const b = `// a comment
  fn f(x: real) -> real {

      return x * 2.0   // trailing note
  }`;
  assert.equal(digest(canonical(parse(a).decls[0])), digest(canonical(parse(b).decls[0])));
  // ...but a changed literal, operator or type does.
  assert.notEqual(digest(canonical(parse(a).decls[0])), digest(canonical(parse(a.replace('2.0', '2.5')).decls[0])));
  assert.notEqual(digest(canonical(parse(a).decls[0])), digest(canonical(parse(a.replace('*', '+')).decls[0])));
  assert.notEqual(digest(canonical(parse(a).decls[0])), digest(canonical(parse(a.replace('real', 'int')).decls[0])));
});

test('lineage: canonical form is key order independent and refuses non-finite numbers', () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), canonical({ a: [{ c: 3, d: 2 }], b: 1 }));
  assert.throws(() => canonical({ a: NaN }), /non-finite/);
});

test('lineage: the tool version is pinned to package.json', () => {
  // A cache key that does not change when the compiler changes is a way to
  // reuse a result the new build would not have produced.
  assert.equal(TOOL.version, pkgs.version);
});

// ---------------------------------------------------------------------------
// 2. The key is the closure
// ---------------------------------------------------------------------------

test('lineage: a leaf change moves the search key, through two call levels', () => {
  const base = keyOf(program());
  // `within` → `scorer` → `gain`: three edges away from the search.
  assert.notEqual(keyOf(program({ gain: '3.0' })), base);
  // `within` → `profile.energy_bound`.
  assert.notEqual(keyOf(program({ energy_bound: '0.25' })), base);
});

test('lineage: a change outside the closure does not move the key', () => {
  const base = keyOf(program());
  // `main` is not reachable from the search, so editing it must not invalidate.
  assert.equal(keyOf(program({ note: 'a completely different message' })), base);
  // Nor does adding a declaration nothing refers to.
  const extra = `${program()}\nfn unused(x: real) -> real { return x + 1.0 }\n`;
  assert.equal(keyOf(extra), base);
});

test('lineage: the resolution and the tool are part of the key', () => {
  assert.notEqual(keyOf(program(), { resolution: 8 }), keyOf(program(), { resolution: 16 }));
});

test('lineage: recursion terminates and still digests its dependencies', () => {
  const src = `
    fn fib(n: int) -> int { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }
    fn even(n: int) -> int { if n == 0 { return 1 } return odd(n - 1) }
    fn odd(n: int) -> int { if n == 0 { return 0 } return even(n - 1) }
    space s { n: int in [0, 10] }
    constraint small { fib(cfg.n) <= 100 }
    eigenstate { space s subject to [small] minimize fib(cfg.n) as w mode one }
    fn main { print even(4) }
  `;
  const lineage = lineageOf(src);
  const byName = new Map(lineage.nodes.map((n) => [n.name, n]));
  // Self-recursion and mutual recursion both produce a closure, not a hang.
  assert.match(byName.get('fib').closure, /^[0-9a-f]{64}$/);
  assert.match(byName.get('even').closure, /^[0-9a-f]{64}$/);
  // The mutual pair shares a component, so their closures are equal — the change
  // of either changes the other.
  assert.equal(byName.get('even').closure, byName.get('odd').closure);
  // And the search reaches `fib` through the constraint.
  const search = onlySearch(lineage);
  assert.ok(search.digests.has('Fn:fib'));
  const changed = src.replace('fib(cfg.n) <= 100', 'fib(cfg.n) <= 200');
  assert.notEqual(keyOf(changed), keyOf(src));
});

test('lineage: the graph records what a declaration reaches, not what it mentions', () => {
  const lineage = lineageOf(`
    fn used() -> real { return 1.0 }
    fn other() -> real { return 2.0 }
    fn caller() -> real { return used() + other() }
    fn talker() -> real { print "used" return 3.0 }
    fn main { print caller() }
  `);
  const byName = new Map(lineage.nodes.map((n) => [n.name, n]));
  assert.deepEqual(byName.get('caller').deps, ['Fn:other', 'Fn:used']);
  // A string literal that happens to spell a declared name is not a dependency.
  assert.deepEqual(byName.get('talker').deps, []);
});

test('lineage: checking a file does not change its digests', () => {
  // The checker annotates the tree and resolves defaults onto declarations
  // (`strategy`, `cost`). If either leaked into the digest, the same file would
  // key the cache one way when run through the CLI (which checks first) and
  // another way when solved directly — a cache that misses is merely slow, but a
  // digest that depends on how you got here is not a definition of anything.
  const src = program();
  const checked = parse(src);
  checkProgram(checked);
  const plain = parse(src);
  assert.equal(keyOf(src), keyOf(src)); // control
  assert.equal(
    searchKey(buildLineage(checked).searches[0], { resolution: 16 }),
    searchKey(buildLineage(plain).searches[0], { resolution: 16 }));
});

test('lineage: the CLI prints the graph and the search key', () => {
  const out = execFileSync(process.execPath,
    [new URL('../bin/eigenstate.mjs', import.meta.url).pathname, 'lineage',
      new URL('../examples/units_and_conversion.es', import.meta.url).pathname],
    { encoding: 'utf8' });
  assert.match(out, /\d+ declaration\(s\), \d+ dependency edge\(s\)/);
  assert.match(out, /Space\s+cruise/);
  assert.match(out, /search cruise#0: key [0-9a-f]{12}/);
  // The search reaches both constraints, which is the point of a closure.
  assert.match(out, /Constraint:fast_enough/);
  assert.match(out, /Constraint:long_enough/);
});

test('§1.73 lineage --json carries the key and the per-declaration digests', () => {
  // The text report printed `search cruise#0: key a579671fa0e1…`, and the JSON
  // record — the one a caller automates against — printed neither the key nor
  // the digests: `digests` was a Map, which JSON.stringify writes as `{}`, and
  // `key` was never added. `npm run hunt` (hunt/surface_parity_hunt.mjs) caught
  // it by comparing the key `lineage` prints with the key the cache stores under.
  const file = new URL('../examples/units_and_conversion.es', import.meta.url);
  const json = JSON.parse(execFileSync(process.execPath,
    [new URL('../bin/eigenstate.mjs', import.meta.url).pathname, 'lineage', file.pathname,
      '--json', '--resolution', '16'],
    { encoding: 'utf8' }));
  const search = json.searches[0];
  assert.match(search.key, /^[0-9a-f]{64}$/);
  // Node ids are positional, so the eigenstate's own id is whatever position it
  // sits at; the closure is those four declarations and nothing else.
  assert.deepEqual(Object.keys(search.digests).sort(),
    ['Constraint:fast_enough', 'Constraint:long_enough', 'Eigenstate:#5', 'Space:cruise']);

  // The same key the cache stores the result under, and the one the text report
  // prints: three surfaces, one number.
  const text = execFileSync(process.execPath,
    [new URL('../bin/eigenstate.mjs', import.meta.url).pathname, 'lineage', file.pathname,
      '--resolution', '16'],
    { encoding: 'utf8' });
  assert.match(text, new RegExp(`search cruise#0: key ${search.key.slice(0, 12)}`));

  const dir = join(workDir, 'key-parity');
  const cached = execFileSync(process.execPath,
    [new URL('../bin/eigenstate.mjs', import.meta.url).pathname, 'run', file.pathname,
      '--json', '--resolution', '16', '--cache', dir],
    { encoding: 'utf8' });
  const run = JSON.parse(cached.slice(cached.indexOf('{')));
  assert.equal(run.eigenstates[0].cache.key, search.key);
});

// ---------------------------------------------------------------------------
// 3. The cache: exact reuse, explained misses
// ---------------------------------------------------------------------------

test('cache: the second run reuses, and the reused result is the computed one', async () => {
  const dir = join(workDir, 'hit');
  const first = await runCache(program(), dir);
  assert.equal(first.cache.computed, 1);
  assert.equal(first.cache.reused, 0);
  assert.equal(first.eigenstates[0].cache.status, 'computed');
  assert.match(first.eigenstates[0].cache.reason, /no stored result/);

  const second = await runCache(program(), dir);
  assert.equal(second.cache.reused, 1);
  assert.equal(second.cache.computed, 0);
  assert.equal(second.eigenstates[0].cache.status, 'reused');

  // Byte-identical apart from the cache block and the (relabelled) source.
  const strip = (es) => {
    const { cache, ...rest } = es;
    return JSON.stringify({ ...rest, provenance: { ...rest.provenance, source: 'x' } });
  };
  assert.equal(strip(second.eigenstates[0]), strip(first.eigenstates[0]));
});

test('cache: a changed profile invalidates and says which profile', async () => {
  const dir = join(workDir, 'profile');
  await runCache(program(), dir);
  const report = await runCache(program({ energy_bound: '0.75' }), dir);
  assert.equal(report.cache.computed, 1);
  assert.equal(report.cache.reused, 0);
  assert.match(report.cache.invalidated[0].reason, /profile goal changed/);
});

test('cache: a changed leaf function invalidates and names it', async () => {
  const dir = join(workDir, 'leaf');
  await runCache(program(), dir);
  const report = await runCache(program({ gain: '2.5' }), dir);
  assert.match(report.cache.invalidated[0].reason, /fn gain changed/);
});

test('cache: a changed resolution invalidates and says both values', async () => {
  const dir = join(workDir, 'resolution');
  await runCache(program(), dir);
  const ast = parse(program());
  checkProgram(ast);
  const orig = console.log;
  console.log = () => {};
  let report;
  try {
    report = await evaluateProgram(ast, { resolution: 8, source: 'inline.es', cache: dir });
  } finally { console.log = orig; }
  assert.equal(report.cache.computed, 1);
  assert.match(report.cache.invalidated[0].reason, /resolution changed \(16 → 8\)/);
  // Both entries survive: going back to resolution 16 reuses the first one.
  console.log = () => {};
  try {
    report = await evaluateProgram(parse(program()), { resolution: 16, source: 'inline.es', cache: dir });
  } finally { console.log = orig; }
  assert.equal(report.cache.reused, 1);
});

test('cache: an edit outside the closure still reuses', async () => {
  const dir = join(workDir, 'outside');
  await runCache(program(), dir);
  const report = await runCache(program({ note: 'different' }), dir);
  assert.equal(report.cache.reused, 1);
  assert.equal(report.cache.computed, 0);
});

test('cache: identical content at another path is the same program', async () => {
  const dir = join(workDir, 'path');
  await runCache(program(), dir, { source: 'a.es' });
  const report = await runCache(program(), dir, { source: 'b.es' });
  assert.equal(report.cache.reused, 1);
  // The stored result is reused, but it is labelled with the file being run.
  assert.equal(report.eigenstates[0].provenance.source, 'b.es');
});

test('cache: a corrupt entry is an error, not a silent recompute', async () => {
  const dir = join(workDir, 'corrupt');
  await runCache(program(), dir);
  const [name] = readdirSync(dir).filter((n) => n.endsWith('.json'));
  assert.ok(name, 'expected a stored entry');
  writeFileSync(join(dir, name), '{ not json');
  await assert.rejects(() => runCache(program(), dir), (e) => e instanceof CacheError && /not valid JSON/.test(e.message));
});

test('cache: an entry whose contents disagree with its name is refused', async () => {
  const dir = join(workDir, 'tampered');
  await runCache(program(), dir);
  const [name] = readdirSync(dir).filter((n) => n.endsWith('.json'));
  const entry = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  entry.parts.decl = '0'.repeat(64);
  writeFileSync(join(dir, name), JSON.stringify(entry, null, 1));
  await assert.rejects(() => runCache(program(), dir),
    (e) => e instanceof CacheError && /stored for a different program/.test(e.message));
});

test('cache: two searches in one file are cached independently', async () => {
  const dir = join(workDir, 'two');
  const src = `
    profile p { cap: real = 0.5 }
    space a { x: real in [0.0, 1.0] }
    space b { y: real in [0.0, 1.0] }
    constraint ka { cfg.x <= profile.cap }
    constraint kb { cfg.y <= 0.25 }
    eigenstate { space a profile p subject to [ka] minimize cfg.x as cost_a mode one }
    eigenstate { space b subject to [kb] minimize cfg.y as cost_b mode one }
    fn main { print "two" }
  `;
  const first = await runCache(src, dir);
  assert.equal(first.cache.computed, 2);
  // Editing only the profile of the first search invalidates only that one.
  const second = await runCache(src.replace('cap: real = 0.5', 'cap: real = 0.75'), dir);
  assert.equal(second.cache.computed, 1);
  assert.equal(second.cache.reused, 1);
  assert.equal(second.cache.invalidated.length, 1);
  assert.match(second.cache.invalidated[0].search, /^a#/);
  assert.match(second.cache.invalidated[0].reason, /profile p changed/);
});

test('cache: the stored entry carries the closure it was computed from', async () => {
  const dir = join(workDir, 'parts');
  const src = program();
  await runCache(src, dir);
  const entries = openCache(dir).entries();
  assert.equal(entries.length, 1);
  const [entry] = entries;
  const search = onlySearch(lineageOf(src));
  assert.equal(entry.parts.decl, search.closure);
  assert.deepEqual(entry.parts.digests, Object.fromEntries(search.digests));
  assert.equal(entry.parts.tool.version, pkgs.version);
  assert.equal(entry.search, search.id);
  // The key is a function of the parts, not of the file name or the clock.
  assert.equal(entry.key, searchKey(search, { resolution: 16 }));
  assert.deepEqual(entry.parts, searchParts(search, { resolution: 16 }));
});

// ---------------------------------------------------------------------------
// 4. The evidence record: a result says what it is a function of
//
// Declaration lineage used to live only behind `eigenstate lineage` and inside
// the cache key. A run's own record now carries it, so the question "what is
// this number a function of?" is answered by the report (ESIR-v0.2 §1.15).
// ---------------------------------------------------------------------------

const runQuiet = async (src, opts = {}) => {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const orig = console.log;
  console.log = () => {};
  try {
    return await evaluateProgram(ast, { resolution: 16, source: 'inline.es', ...opts });
  } finally { console.log = orig; }
};

test('lineage: a search record carries its closure and the cache key', async () => {
  const src = program();
  const report = await runQuiet(src);
  const block = report.eigenstates[0].lineage;
  assert.ok(block, 'the evidence record must carry a lineage block');
  const search = onlySearch(lineageOf(src));
  // The key is *the* key: the digest `solve --cache` stores the result under.
  assert.equal(block.key, searchKey(search, { resolution: 16 }));
  assert.equal(block.self, search.declId);
  assert.equal(block.decl, search.closure);
  assert.equal(block.resolution, 16);
  assert.equal(block.tool.version, pkgs.version);
  // Every declaration in the closure is named with its own digest, sorted, and
  // the search itself is among them.
  const names = block.closure.map((c) => c.decl);
  assert.deepEqual(names, [...names].sort());
  for (const wanted of ['Eigenstate:#5', 'Constraint:within', 'Profile:goal', 'Space:line', 'Fn:scorer', 'Fn:gain']) {
    assert.ok(names.includes(wanted), `closure does not name ${wanted}: ${names.join(', ')}`);
  }
  for (const c of block.closure) assert.match(c.digest, /^[0-9a-f]{64}$/);
  // Transitive: a leaf three edges away moves the recorded key; a declaration
  // the search does not reach does not.
  const moved = await runQuiet(program({ gain: '3.0' }));
  assert.notEqual(moved.eigenstates[0].lineage.key, block.key);
  const elsewhere = await runQuiet(program({ note: 'a different message' }));
  assert.equal(elsewhere.eigenstates[0].lineage.key, block.key);
});

test('lineage: a reused result carries the same block as the computed one', async () => {
  const dir = join(workDir, 'evidence');
  const first = await runCache(program(), dir);
  const second = await runCache(program(), dir);
  assert.equal(second.cache.reused, 1);
  // Recomputed on reuse, not trusted from the entry: the key matched, so it is
  // the same closure, and an entry written before the field existed must not
  // produce a record that quietly lacks it.
  assert.deepEqual(second.eigenstates[0].lineage, first.eigenstates[0].lineage);
});

test('lineage: the IR carries the block, the record adds only the resolution', async () => {
  // The split is what lets the native backend emit the block from the IR alone
  // (`tests/esir_expr.test.mjs` compiles with the AST stripped): everything
  // that depends on the source is in the IR, and the resolution — a flag of the
  // run, not of the program — is the only thing added afterwards.
  const src = program();
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  const sourceBlock = ir.module.searches[0].lineage;
  assert.ok(sourceBlock, 'the IR must carry the lineage block');
  assert.equal(sourceBlock.key, undefined);
  assert.equal(sourceBlock.resolution, undefined);
  assert.match(sourceBlock.decl, /^[0-9a-f]{64}$/);
  const report = await runQuiet(src);
  assert.deepEqual(evidenceLineage(sourceBlock, { resolution: 16 }), report.eigenstates[0].lineage);
  assert.notEqual(evidenceLineage(sourceBlock, { resolution: 8 }).key,
    report.eigenstates[0].lineage.key);
});

test('lineage: a search statement is refused, so no block is invented for it', () => {
  // `eigenstate { .. }` inside a body has no declaration of its own. The checker
  // refuses it rather than letting a search exist with nothing describing it —
  // and `closureBlock` refuses to invent a closure for one (src/lineage.mjs).
  const ast = parse(`
    space s { x: real in [0.0, 1.0] }
    fn go() -> real {
      eigenstate { space s minimize x as w mode one }
      return 1.0
    }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /no engine runs a search statement/.test(e)), errors.join('\n'));
  assert.equal(closureBlock(buildLineage(ast), { declIndex: 1, in: 'go' }), null);
});

// ---------------------------------------------------------------------------
// 5. Everything that can change the result is in the key
//
// Two holes found by hunting, both the same species: a declaration that changes
// what a search *does* without being named by it. A budget is program-wide
// (src/budget.mjs) and a store can be read by a constraint through `replay`;
// neither appeared in the closure, so a warm cache reused a result that the run
// it was being reused for would have refused to compute.
// ---------------------------------------------------------------------------

test('lineage: a program-wide budget is in every search\'s closure', () => {
  const src = `
    budget work = 64
    space a { x: real in [0.0, 1.0] }
    space b { y: real in [0.0, 1.0] }
    constraint small { cfg.x <= 1.0 }
    eigenstate { space a subject to [small] minimize cfg.x as w mode one }
    eigenstate { space b minimize cfg.y as w mode one }
  `;
  const graph = lineageOf(src);
  // A later search is hit by the same counter, so it depends on the budget too.
  for (const s of graph.searches) assert.ok(s.digests.has('Budget:work'), `${s.id} does not reach Budget:work`);
  assert.notEqual(keyOf(src.replace('budget work = 64', 'budget work = 32')), keyOf(src));
});

test('cache: a lowered budget does not reuse a result it would refuse to compute', async () => {
  // The bug: run once under `budget work = 64`, lower it to 8, and the cached
  // winner came back as a success — a number computed by a run of a program that
  // is now refused as a budget crossing.
  const body = (limit) => `
    budget work = ${limit}
    space s { x: real in [0.0, 1.0] }
    constraint c { cfg.x <= 1.0 }
    eigenstate { space s subject to [c] minimize cfg.x as w mode one strategy subsample 32 }
  `;
  const dir = join(workDir, 'budget');
  const first = await runCache(body(64), dir);
  assert.equal(first.eigenstates.length, 1);
  assert.equal(first.cache.computed, 1);

  const lowered = await runCache(body(8), dir);
  assert.equal(lowered.cache.reused, 0, 'a lowered budget must not reuse the old result');
  assert.equal(lowered.eigenstates.length, 0);
  assert.match(lowered.errors.join('\n'), /budget 'work': configuration limit 8 reached/);
});

test('lineage: a store a constraint reads is in the closure', () => {
  const src = `
    store log chained { record n = 1 }
    space s { x: real in [0.0, 1.0] }
    constraint head_ok { replay log >= 0 }
    eigenstate { space s subject to [head_ok] minimize cfg.x as w mode one }
  `;
  const graph = lineageOf(src);
  // `replay log` names a store without an Ident node, so it needed its own case:
  // a constraint that reads a head is a function of the store's declaration.
  assert.ok(graph.searches[0].digests.has('Store:log'), [...graph.searches[0].digests.keys()].join(', '));
  const changed = src.replace('record n = 1', 'record n = 2');
  assert.notEqual(keyOf(changed), keyOf(src));
});
