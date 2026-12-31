// `strategy subsample k` in every engine, and the space it must not build.
//
// A subsample search evaluates k drawn positions of the enumerated space. The
// *draw* is therefore semantics: if the C backend drew different positions from
// the interpreter, the two would report different winners on the same program
// and the strategy would mean two things. So the draw has to be the same
// algorithm (`src/codegen/sampling.mjs` owns the rule): Floyd's algorithm over
// the same splitmix64 stream, positions ascending.
//
// The second claim is about what is *not* allocated. A space of 17^8 =
// 6,975,757,441 configurations cannot be materialised by anyone; the strategy
// is only a strategy if a backend decodes the positions it drew instead of
// building the space. The Rust backend and the interpreter were fixed for that
// (tests/eigenstate.test.mjs pins the interpreter); this file pins the C
// backend, which used to refuse the strategy outright.
//
// What is compared: the whole returned set (mode all), not just the winner —
// a draw that merely happens to contain the same best point is not the same
// draw. Plus the record's `strategy`/`guarantee`/`sample` fields and, on a
// constrained program, the reuse counters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-subsample-'));
const CC = detectCc();
const SKIP = CC ? false : 'no C compiler found';

/** The interpreter's side: a checked AST, then the run of that same AST. */
async function interpreter(src, resolution = 16) {
  const ast = parse(src);
  const report = checkProgram(ast);
  assert.deepEqual(report.errors, [], JSON.stringify(report.diagnostics));
  const run = await evaluateProgram(ast, { resolution });
  assert.deepEqual(run.errors, [], src);
  return run.eigenstates[0];
}

/** The C side: emitted source, compiled, run, the search record parsed. */
function binary(src, name, resolution = 16) {
  const checked = parse(src);
  assert.deepEqual(checkProgram(checked).errors, []);
  const bin = buildC(emitC(parse(src), { resolution }), { out: join(work, name) }).binary;
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split('\n').find((l) => l.startsWith('{"space"'));
  assert.ok(line, `no search record in ${JSON.stringify(run.stdout)}`);
  return JSON.parse(line);
}

/** The parts of a search record two engines must agree on. */
function shape(search) {
  return {
    total: search.total,
    considered: search.considered,
    admissible: search.admissible,
    returned: search.returned,
    strategy: search.strategy,
    guarantee: search.guarantee,
    sample: search.sample,
    configs: search.eigenstates.map((e) => e.config),
    objectives: search.eigenstates.map((e) => e.objectives),
  };
}

const SPACES = {
  // 5 x 4 = 20 positions, small enough to enumerate.
  ints: 'space s { a: int in [0, 4]\n b: int in [0, 3] }',
  // 17 x 3 x 2 = 102 positions, mixing a real, an int and a bool.
  mixed: 'space s { a: real in [0, 1]\n b: int in [0, 2]\n c: bool }',
  // 2 positions: every k at or above 2 means "the whole space".
  tiny: 'space s { a: int in [0, 1] }',
};

test('subsample: the C draw is the interpreter draw, for every k it can mean', { skip: SKIP }, async () => {
  // k below the space, k at it, k above it, and k = 1: the first three are
  // different branches of the draw rule, and the last is the degenerate case a
  // sample count can actually take.
  const cases = [1, 2, 3, 5, 8, 17, 48, 1000];
  for (const [label, space] of Object.entries(SPACES)) {
    for (const k of cases) {
      const src = `${space}\neigenstate { space s strategy subsample ${k} minimize cfg.a as o mode all }\n`;
      const want = shape(await interpreter(src));
      const got = shape(binary(src, `${label}_${k}`));
      assert.deepEqual(got, want, `${label}, k=${k}: the two draws must be the same draw`);
      // The draw is a draw: `mode all` returns every drawn admissible point in
      // the order it was drawn, so the count is the smaller of k and the space.
      assert.equal(got.considered, Math.min(k, got.total), `${label}, k=${k}: considered`);
      assert.ok(got.returned > 0, `${label}, k=${k}: the draw returned nothing`);
    }
  }
});

test('subsample: a constrained subsample matches in reuse counters and evidence too', { skip: SKIP }, async () => {
  const src = `
space s { a: int in [0, 6]
          b: int in [0, 3]
          c: real in [0, 1] }
constraint cheap { cfg.a >= 2 }
constraint both { cfg.a + cfg.c >= 1.0 }
eigenstate { space s subject to [cheap, both] strategy subsample 12 minimize cfg.a as o mode all }
`;
  const want = await interpreter(src, 8);
  const got = binary(src, 'constrained', 8);
  assert.deepEqual(shape(got), shape(want));
  // Reuse is per evaluated configuration: the cache may only change how often
  // a predicate runs, never which points the draw contains.
  assert.deepEqual(got.reuse, want.reuse);
  // The binary carries `constraint_results` on the eigenstate; the interpreter
  // nests the same records under `evidence` (both are the record the CLI prints).
  const evidence = (s) => s.eigenstates.map((e) => (e.constraint_results ?? e.evidence?.constraint_results ?? [])
    .map((r) => [r.constraint, r.allSatisfied, r.reused]));
  assert.deepEqual(evidence(got), evidence(want));
});

test('subsample: a 6,975,757,441-configuration space is drawn, not built', { skip: SKIP }, async () => {
  // 8 real dimensions at resolution 16. Any engine that materialised the space
  // would need ~7e9 rows; this must finish by decoding three positions. (The
  // interpreter's side of this claim is pinned in tests/eigenstate.test.mjs.)
  const dims = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const src = `
space big {
  ${dims.map((d) => `${d}: real in [0, 1]`).join('\n  ')}
}
eigenstate {
  space big
  strategy subsample 3
  minimize cfg.a * 1.0 as spend
  mode one
  limit 1
  evidence full
}
`;
  const want = shape(await interpreter(src));
  const got = shape(binary(src, 'big'));
  assert.equal(got.total, 17 ** 8);
  assert.equal(got.considered, 3);
  assert.deepEqual(got, want, 'three decoded positions, the interpreter\'s three');
});

test('subsample: constraints on a huge space keep the draw O(k) too', { skip: SKIP }, async () => {
  // The other half of "does not materialise": with a cacheable constraint the
  // backend allocates a cache per projected key space and evidence per
  // *evaluated* configuration. If either were sized by the space, this program
  // (17^8 positions, 5 drawn, two constraints) could not run.
  const dims = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const src = `
space big {
  ${dims.map((d) => `${d}: real in [0, 1]`).join('\n  ')}
}
constraint cheap { cfg.a >= 0.0 }
constraint usesTwo { cfg.a + cfg.b >= 0.5 }
eigenstate {
  space big
  subject to [cheap, usesTwo]
  strategy subsample 5
  minimize cfg.a * 1.0 as spend
  mode one
  limit 1
}
`;
  const want = await interpreter(src);
  const got = binary(src, 'big-constrained');
  assert.equal(got.total, 17 ** 8);
  assert.equal(got.considered, 5);
  assert.deepEqual(shape(got), shape(want));
  assert.deepEqual(got.reuse, want.reuse);
});

test('subsample: k at or above the space is the whole space, in either engine', { skip: SKIP }, async () => {
  const src = `${SPACES.ints}\neigenstate { space s strategy subsample 500 minimize cfg.a as o mode all }\n`;
  const want = shape(await interpreter(src));
  const got = shape(binary(src, 'oversample'));
  assert.equal(got.considered, 20, 'the whole space, not the draw size');
  assert.deepEqual(got, want);
  // And a grid search of the same space sees the same configurations, because
  // "all positions" is what both mean.
  const grid = shape(await interpreter(`${SPACES.ints}\neigenstate { space s minimize cfg.a as o mode all }\n`));
  assert.deepEqual(got.configs, grid.configs);
});

test('subsample: the record names the strategy and the draw size', { skip: SKIP }, () => {
  const got = binary(`${SPACES.ints}\neigenstate { space s strategy subsample 7 minimize cfg.a as o mode one }\n`, 'record');
  assert.equal(got.strategy, 'subsample');
  assert.equal(got.guarantee, 'best_of_k_sampled_points');
  assert.deepEqual(got.sample, { k: 7 });
  // A grid search of the same space claims no sample.
  const grid = binary(`${SPACES.ints}\neigenstate { space s minimize cfg.a as o mode one }\n`, 'record-grid');
  assert.equal(grid.sample, null);
  assert.equal(grid.guarantee, 'optimal_over_sampled_points');
});

test('subsample: the budget counts the draw, not the space', { skip: SKIP }, async () => {
  // 20 positions sampled at 5, under a bound of 5: five evaluations fit
  // exactly. A counter that charged the space would cross here.
  const src = `budget b = 5\n${SPACES.ints}\neigenstate { space s strategy subsample 5 minimize cfg.a as o mode one }\n`;
  const bin = buildC(emitC(parse(src), { resolution: 16 }), { out: join(work, 'budget') }).binary;
  const run = spawnSync(bin, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const rec = JSON.parse(run.stdout.split('\n').find((l) => l.startsWith('{"space"')));
  assert.equal(rec.considered, 5);
  assert.equal(rec.error, undefined);
  // One fewer and the run stops on the last draw: the count is configurations
  // evaluated, which is the draw size.
  const tight = `budget b = 4\n${SPACES.ints}\neigenstate { space s strategy subsample 5 minimize cfg.a as o mode one }\n`;
  const tightBin = buildC(emitC(parse(tight), { resolution: 16 }), { out: join(work, 'budget-tight') }).binary;
  const crossed = spawnSync(tightBin, { encoding: 'utf8' });
  assert.equal(crossed.status, 1);
  assert.match(crossed.stdout, /configuration limit 4 reached \(the program would evaluate configuration 5\)/);
});

test('subsample: the example that needed the strategy now lowers to C', { skip: SKIP }, async () => {
  const file = join(ROOT, 'examples', 'budgeted_search.es');
  const source = readFileSync(file, 'utf8');
  const want = await interpreter(source);
  const got = binary(source, 'budgeted_search');
  assert.deepEqual(shape(got), shape(want));
  assert.equal(got.considered, 48, '48 drawn points of a 289-configuration space');
  assert.deepEqual(got.sample, { k: 48 });
});
