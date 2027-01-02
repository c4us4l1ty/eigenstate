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
//      `bench/effects_sweep.mjs`, run here out of process.
//   3. **The corpus exercises the whole vocabulary.** The converse of (2), and
//      not implied by it: a vocabulary entry no program performs is a derivation
//      tested by nothing, and a tracer that never fires for an effect is
//      indistinguishable from a tracer with nothing to do. Until
//      docs/ESIR-v0.2.md §1.37 the corpus exercised two of ten and the sweep
//      printed the gap; now the sweep *fails* on it, and both facts were used —
//      the gate is what surfaced `print replay log`, an effect the engine
//      performed and the trace did not record, which (2) cannot see because it
//      only asks about effects that were recorded.
//   4. **The closure catches what a calm body hides**: a transform whose own
//      effects are empty but which calls a printing callee has `print` in its
//      closure, and the refusals (backends) are derived from the same table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EFFECTS, PURE_EXPRESSIONS, PURE_STATEMENTS, EffectClassificationError,
  assertEffectTotality, effectManifest, effectOfExpression, effectOfStatement, effectTable,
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
  // The coverage half: every name in the vocabulary is performed by some program
  // the sweep ran, so every derivation in `src/effects.mjs` is exercised by
  // something that runs. The gap this closes, and what it found, are in
  // docs/ESIR-v0.2.md §1.37.
  assert.deepEqual(result.unexercised, [],
    'an effect in the vocabulary that no program performs is a derivation tested by nothing');
  assert.deepEqual(result.observed, Object.keys(EFFECTS).sort());
  assert.equal(result.coverage_gated, true, 'the default corpus gates coverage');
  for (const [effect, files] of Object.entries(result.coverage)) {
    assert.ok(files.length > 0, `no program performs '${effect}'`);
  }
});

test('effects: the coverage gate fails on a corpus that does not perform the vocabulary', () => {
  // The gate must be able to fail, or the claim above is a coincidence of the
  // corpus rather than a property it has to keep. One program, three effects
  // performed: the other seven must be reported, by name, and the exit code must
  // say the sweep failed.
  const dir = mkdtempSync(join(tmpdir(), 'es-effect-gap-'));
  try {
    // Two effects performed (print, replay — the expression form, whose tracing
    // §1.37 fixed); the other eight are the gaps the gate must name.
    writeFileSync(join(dir, 'one.es'), [
      'store log chained { record boot = 1 }',
      'fn main {',
      '  print replay log',
      '}',
      '',
    ].join('\n'));
    const run = (args) => {
      try {
        const out = execFileSync(process.execPath,
          [join(ROOT, 'bench', 'effects_sweep.mjs'), '--json', '--corpus', dir, ...args],
          { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24 });
        return { status: 0, result: JSON.parse(out.trim().split('\n').pop()) };
      } catch (e) {
        assert.equal(e.status, 1, `expected exit 1, got ${e.status}: ${e.stderr}`);
        return { status: 1, result: JSON.parse(String(e.stdout).trim().split('\n').pop()) };
      }
    };
    // A named corpus reports its gaps but does not gate them unless asked — the
    // caller asked about those programs.
    const plain = run([]);
    assert.equal(plain.status, 0);
    assert.equal(plain.result.coverage_gated, false);
    assert.deepEqual(plain.result.observed, ['print', 'replay']);
    assert.deepEqual(plain.result.unexercised,
      Object.keys(EFFECTS).filter((e) => !['print', 'replay'].includes(e)).sort());
    // --require-coverage turns the same run into a failure.
    const gated = run(['--require-coverage']);
    assert.equal(gated.status, 1, 'a corpus with gaps must fail when coverage is gated');
    assert.equal(gated.result.coverage_gated, true);
    assert.ok(gated.result.unexercised.includes('admit'));
    assert.deepEqual(gated.result.coverage.print.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('effects: expression-position replay performs the effect the statement does', async () => {
  // `replay log` is a statement and a value (docs/SYNTAX-v0.2.md §4.10). The IR
  // derives `replay` for both (`EXPRESSION_EFFECT.Replay`), and for a while only
  // the statement recorded it, so `print replay log` performed an effect the run
  // did not report. The sweep could not see it: it checks observed ⊆ derived.
  const source = [
    'store log chained { record boot = 1 }',
    'fn main {',
    '  print replay log',
    '}',
    '',
  ].join('\n');
  const ast = parse(source);
  const report = await evaluateProgram(ast, { resolution: 2, traceEffects: true, quiet: true });
  assert.deepEqual(report.errors, []);
  assert.deepEqual([...new Set(Object.values(report.effects.by_transform).flat())].sort(),
    ['print', 'replay'],
    'the expression form must be traced exactly like the statement form');
  assert.deepEqual(report.effects.by_transform.main.sort(), ['print', 'replay']);

  const stmt = parse([
    'store log chained { record boot = 1 }',
    'fn main {',
    '  replay log',
    '}',
    '',
  ].join('\n'));
  const stmtReport = await evaluateProgram(stmt, { resolution: 2, traceEffects: true, quiet: true });
  assert.deepEqual(stmtReport.errors, []);
  assert.deepEqual(stmtReport.effects.by_transform.main, ['replay']);
});

test('effects: observe does not read the next line as a unit suffix', () => {
  // Found the same way (a corpus program with two statements in a row):
  // `observe run: amp = 4` followed by `total = total + 1` parsed the *next*
  // statement's first identifier as a unit and failed at its `=` with ES0100.
  // `parseAdmit` had the same defect (docs/ESIR-v0.2.md §1.35); both now share
  // `unitSuffixAfter`: a *known* unit, on the same line as the statement.
  const twoStatements = [
    'fn main {',
    '  let a: real = 1.0',
    '  let b: real = 2.0',
    '  observe run: total = a + b, phase = a',
    '  a = 3.0',
    '  print a',
    '}',
    '',
  ].join('\n');
  const ast = parse(twoStatements);
  assert.deepEqual(checkProgram(ast).errors,
    [], 'the statement after `observe` must parse as a statement');
  const body = ast.decls.find((d) => d.kind === 'Fn' && d.name === 'main').body;
  assert.deepEqual(body.map((stmt) => stmt.kind), ['Let', 'Let', 'Observe', 'Assign', 'PrintStmt']);
  assert.equal(body[2].pairs[0].unit, null, 'an identifier on the next line is not a unit');
  // The suffix is still adopted when it is a known unit on the statement's line
  // (a bare-number value carries its unit in the literal instead — the lexer's
  // rule; this is the expression case `parseAdmit` was fixed on).
  const withUnit = [
    'fn main {',
    '  let a: real = 1.0',
    '  let b: real = 2.0',
    '  observe run: total = a + b m',
    '  print a',
    '}',
    '',
  ].join('\n');
  const unitAst = parse(withUnit);
  assert.deepEqual(checkProgram(unitAst).errors, []);
  const unitBody = unitAst.decls.find((d) => d.kind === 'Fn' && d.name === 'main').body;
  assert.equal(unitBody[2].pairs[0].unit, 'm');
  // And the same statement one line earlier than the next statement's identifier
  // still ends cleanly: `total = a + b` followed by `a = 3.0`.
  assert.equal(body[2].pairs[0].value.kind, 'Binary');
  assert.equal(body[2].pairs[1].unit, null);
});

test('effects: the manifest is counts, and an unclassified kind is an error not a number', () => {
  // §1.60: `esir --effects` prints tables, which is inspectable but not an
  // answer. The manifest is the answer, recomputed from the grammar each call.
  const m = effectManifest(GRAMMAR_KINDS);
  assert.deepEqual(m.grammar, {
    statements: GRAMMAR_KINDS.statements.length,
    expressions: GRAMMAR_KINDS.expressions.length,
  });
  assert.equal(m.classified.statements, m.grammar.statements);
  assert.equal(m.classified.expressions, m.grammar.expressions);
  assert.deepEqual([...m.unclassified], []);
  // Every effect in the vocabulary is reachable from at least one kind, and
  // every kind lands on a sink. An effect with no kind would be a name nobody
  // performs; a sink nobody writes to would be a category with no data.
  assert.equal(m.effects.length, Object.keys(EFFECTS).length);
  for (const e of m.effects) {
    assert.ok(e.kinds.length > 0, `effect '${e.name}' has no kind`);
    assert.ok(m.sinks.includes(e.sink), `effect '${e.name}' writes to unknown sink '${e.sink}'`);
  }
  assert.ok(m.sinks.length > 0);
  // Fail-closed: a grammar the tables do not cover throws, and the manifest has
  // no way to report it as a count — a manifest that could print
  // `unclassified: 1` would be a manifest that let the program through.
  assert.throws(() => effectManifest({ ...GRAMMAR_KINDS, statements: [...GRAMMAR_KINDS.statements, 'SpawnStmt'] }),
    (e) => e instanceof EffectClassificationError && /SpawnStmt/.test(e.message));
  // The CLI prints it, both modes (the JSON half is what a tool reads).
  const json = JSON.parse(execFileSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'esir', '--effects', '--json'], { encoding: 'utf8' }));
  assert.deepEqual(json.manifest.classified, m.classified);
  assert.deepEqual(json.manifest.unclassified, []);
  const text = execFileSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'esir', '--effects'], { encoding: 'utf8' });
  assert.match(text, /manifest: 25 of 25 statement kind\(s\) and 15 of 15 expression kind\(s\) classified/);
  assert.match(text, /0 unclassified/);
});
