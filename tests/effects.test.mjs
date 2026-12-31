// F6 — effect totality.
//
// The IR derives an effect set per transform and folds it over the call graph
// (`src/esir.mjs`, `effectsClosure`). Derivation is a *claim*: a closure that
// misses an effect looks exactly like a complete one. This suite is what turns
// it into a measurement, in three parts:
//
//   1. **The classification is total over the grammar** (`src/effects.mjs`):
//      every statement and expression kind the grammar has is either effectful
//      or explicitly pure; a kind in neither, in both, or in a table the grammar
//      does not have is refused, and IR construction calls the check. Without
//      this, a new construct could be recorded as "pure" by omission.
//   2. **What the engine does is inside what the IR derived.** The interpreter
//      records every effect site it executes, attributed to the innermost region
//      whose body ran — `scope:<name>`, else a transform, else `(top level)`
//      (`report.effects`, opt-in via `traceEffects`) — and every such
//      observation must be in that region's closure. The corpus half of this is
//      `bench/effects_sweep.mjs`, run here out of process; the fixtures below
//      exercise every name in the vocabulary, which the corpus does not.
//   3. **The closure catches what a calm body hides**: a transform whose own
//      effects are empty but which calls a printing callee has `print` in its
//      closure, and the refusals (backends) are derived from the same table.
//
// What is deliberately not claimed: that the corpus exercises every effect. It
// does not (it exercises two of ten), and the sweep prints the list rather than
// asserting coverage it cannot see.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EFFECTS, PURE_EXPRESSIONS, PURE_STATEMENTS, EffectClassificationError,
  assertEffectTotality, effectOfExpression, effectOfStatement, effectTable,
} from '../src/effects.mjs';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR
import { evaluateProgram } from '../src/program.mjs';
import { GRAMMAR_KINDS, buildEsir, collectFacts } from '../src/esir.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('effects: the classification is total over the grammar', () => {
  const summary = assertEffectTotality(GRAMMAR_KINDS);
  assert.equal(summary.statements, GRAMMAR_KINDS.statements.length);
  assert.equal(summary.expressions, GRAMMAR_KINDS.expressions.length);
  assert.equal(summary.effects, Object.keys(EFFECTS).length);
  // Every effect has a sink and a sentence; a name with neither is a name nobody
  // can act on.
  for (const [name, meta] of Object.entries(EFFECTS)) {
    assert.equal(typeof meta.sink, 'string', `${name}.sink`);
    assert.ok(meta.describe.length > 20, `${name}.describe`);
  }
  // The two tables are disjoint by construction; assert it directly, because a
  // kind in both would mean "pure" and "effectful" at once.
  for (const kind of PURE_STATEMENTS) assert.equal(effectOfStatement(kind), null, kind);
  for (const kind of PURE_EXPRESSIONS) assert.equal(effectOfExpression(kind), null, kind);
  const table = effectTable();
  assert.equal(table.statementEffects.PrintStmt, 'print');
  assert.equal(table.expressionEffects.Replay, 'replay');
});

test('effects: the totality check fails on each way the classification can rot', () => {
  const doctored = (patch) => assertEffectTotality({ ...GRAMMAR_KINDS, ...patch });

  // A grammar kind nobody classified: the failure this whole module exists for.
  assert.throws(() => doctored({ statements: [...GRAMMAR_KINDS.statements, 'SpawnStmt'] }),
    (e) => e instanceof EffectClassificationError && /statement kind 'SpawnStmt' is in neither/.test(e.message));
  assert.throws(() => doctored({ expressions: [...GRAMMAR_KINDS.expressions, 'Await'] }),
    /expression kind 'Await' is in neither/);
  // (A kind in both tables is refused by the same check; the tables are module
  // private and asserted disjoint in the test above, so the reachable mutation
  // from outside is the one below — a table entry for a kind the grammar lacks.)
  // A table entry for a kind the grammar does not have.
  assert.throws(() => assertEffectTotality({ statements: ['PrintStmt'], expressions: [] }),
    /the grammar does not have it/);
  // An effect name that is not in the vocabulary.
  assert.throws(() => assertEffectTotality({
    statements: ['PrintStmt'], expressions: [], effects: ['stdout'],
  }), /is not in EFFECTS/);
  // The real grammar still passes: a doctored check must not have poisoned it.
  assertEffectTotality(GRAMMAR_KINDS);
});

test('effects: IR construction refuses an unclassified statement kind', () => {
  // This is the rule that replaces "the switch had a break and no effect": a
  // hand-built AST with a fabricated kind cannot reach the IR as pure.
  assert.throws(() => collectFacts([{ kind: 'MysteryStmt' }], new Set()),
    /unclassified statement kind 'MysteryStmt'/);
  assert.throws(() => collectFacts([{ kind: 'PrintStmt', expr: { kind: 'Teleport' } }], new Set()),
    /unclassified expression kind 'Teleport'/);
});

test('effects: a transform cannot hide an effect behind a calm-looking call graph', () => {
  const ast = parse(`
    fn inner { print 1.5 }
    fn helper -> real { admit y = 2 return y }
    fn main { inner() print helper() }
  `);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  const byName = new Map(ir.module.transforms.map((t) => [t.name, t]));
  assert.deepEqual(byName.get('main').effects, ['print'], 'the body’s own effect is the print it performs');
  assert.deepEqual(byName.get('main').effectsClosure, ['admit', 'print'],
    'the closure carries the admit that helper performs and main never mentions');
  assert.deepEqual(byName.get('helper').effectsClosure, ['admit']);
  assert.equal(ir.summary.transitiveEffectClosures, 1);
});

test('effects: the trace is off by default and changes no report', async () => {
  const ast = parse('fn main { print 1.5 }');
  const plain = await evaluateProgram(ast, { resolution: 4 });
  assert.equal(plain.effects, undefined, 'a normal run carries no effect trace');
  const traced = await evaluateProgram(ast, { resolution: 4, traceEffects: true });
  assert.deepEqual(traced.effects.observed, ['print']);
  assert.deepEqual(traced.effects.by_transform, { main: ['print'] });
  // Everything else about the run is identical: the trace observes, it does not
  // alter.
  const withoutTrace = { ...traced };
  delete withoutTrace.effects;
  assert.deepEqual(withoutTrace, plain);
});

// ---- one program per effect: the vocabulary exercised, observed vs derived ----

/**
 * A program that performs exactly one effect (plus the ones its own syntax
 * forces), so every name in `EFFECTS` is exercised by a shipped fixture rather
 * than by whatever the examples happen to contain.
 */
const EFFECT_PROGRAMS = {
  print: { expected: 'print', src: 'fn main { print 1.5 }' },
  admit: { expected: 'admit', src: 'fn main { admit y = 2 }' },
  refuse: { expected: 'refuse', src: 'fn main { refuse y = 2 }' },
  observe: { expected: 'observe', src: 'fn main { observe o: a = 1, b = 2 }' },
  fit: { expected: 'fit', src: 'fn main { fit model from a, b }' },
  provide: { expected: 'provide', src: 'fn main { provide svc }' },
  race: { expected: 'race', src: 'fn main { race { 1.0 2.0 } }' },
  par: { expected: 'par', src: 'fn main { par { 1.0 2.0 } }' },
  // A scope body is the one executable block that is not a transform; it gets
  // its own derived closure (`scope:<name>`), which a top-level scope did not
  // have before F6.
  scope: { expected: 'scope', src: 'capability io { }\nscope inner { capability io print 1.0 }' },
  replay: { expected: 'replay', src: 'store log { record r = 1 }\nfn main { replay log }' },
};

test('effects: every effect in the vocabulary is exercised, and each observation is inside the derived closure', async () => {
  assert.deepEqual(Object.keys(EFFECT_PROGRAMS).sort(), Object.keys(EFFECTS).sort(),
    'the fixture set and the vocabulary must be the same set: an effect nobody can exercise is an effect nobody can check');
  for (const [name, { expected, src }] of Object.entries(EFFECT_PROGRAMS)) {
    const ast = parse(src);
    assert.deepEqual(checkProgram(ast).errors, [], `${name}: the fixture must check`);
    const report = await evaluateProgram(parse(src), { resolution: 2, traceEffects: true });
    assert.deepEqual(report.errors, [], `${name}: the fixture must run`);
    assert.ok(report.effects.observed.includes(expected),
      `${name}: the run must observe '${expected}', observed [${report.effects.observed.join(', ')}]`);

    const ir = buildEsir(parse(src), { checked: true });
    const claimed = new Map();
    for (const tr of ir.module.transforms) claimed.set(tr.name, new Set(tr.effectsClosure));
    for (const sc of ir.module.scopes || []) claimed.set(`scope:${sc.name}`, new Set(sc.effectsClosure));
    const union = new Set([...claimed.values()].flatMap((set) => [...set]));
    for (const [owner, effects] of Object.entries(report.effects.by_transform)) {
      for (const effect of effects) {
        if (owner === '(top level)') {
          assert.ok(union.has(effect),
            `${name}: '${effect}' was performed at top level and is in no closure`);
          continue;
        }
        const closure = claimed.get(owner);
        assert.ok(closure, `${name}: '${effect}' was performed by '${owner}', which is not an IR region`);
        assert.ok(closure.has(effect),
          `${name}: '${owner}' performed '${effect}', derived [${[...closure].join(', ')}]`);
      }
    }
  }
});

test('effects: the classification is readable without a program (esir --effects)', () => {
  const out = execFileSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), 'esir', '--effects', '--json'],
    { cwd: ROOT, encoding: 'utf8' });
  const table = JSON.parse(out);
  assert.deepEqual(Object.keys(table.effects).sort(), Object.keys(EFFECTS).sort());
  assert.deepEqual(table.pureStatements, [...PURE_STATEMENTS]);
  assert.deepEqual(table.pureExpressions, [...PURE_EXPRESSIONS]);
  // The table the CLI prints is the table the IR classifies with, not a copy.
  assert.equal(table.statementEffects.PrintStmt, 'print');
  assert.equal(table.expressionEffects.Replay, 'replay');
});

test('effects: over the whole corpus, nothing the engines do is outside the derived closure', () => {
  // Out of process: the corpus runs real searches, and the test runner's async
  // instrumentation makes that ~9x more expensive than the same work in a plain
  // node process (bench/effects_sweep.mjs explains the arithmetic). The sweep is
  // the deliverable; this test asserts its verdict.
  const out = execFileSync(process.execPath, [join(ROOT, 'bench', 'effects_sweep.mjs'), '--json'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24 });
  const result = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(result.disagreements, [],
    'a performed effect outside the derived closure means the IR under-reports what the engine did');
  assert.ok(result.programs >= 20, `expected the corpus, compared ${result.programs}`);
  for (const effect of result.observed) {
    assert.ok(Object.hasOwn(EFFECTS, effect), `the corpus observed '${effect}', which is not in the vocabulary`);
  }
  assert.ok(result.observed.includes('print'), 'the corpus prints');
});
