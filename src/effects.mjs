// Eigenstate — the effect vocabulary (F6, effect totality)
//
// F6 says every effect a program can perform must be *classified*, and no
// construct may be silently assumed pure. Before this module there were two
// problems with that, and they were the same problem twice:
//
//   * the statement→effect map lived inside `collectFacts` (`src/esir.mjs`),
//     next to a `switch` whose `default` threw — but a new statement kind could
//     be added to the switch with a `break` and no effect, and the IR would then
//     record "pure" for a construct nobody had decided was pure;
//   * nothing compared what the engine *did* with what the IR *derived*. A
//     closure that misses an effect reads exactly like a closure that is
//     complete, which is the failure mode this repository refuses elsewhere
//     (`unaccounted_erasures`, the support matrix's unclassified kinds).
//
// So the classification is data here, in one place, and it is **total over the
// grammar in both directions**: `assertEffectTotality` refuses a grammar kind
// that is in neither the effect table nor the pure table, a kind in both, and a
// kind in a table the grammar does not have. `collectFacts` asks this module for
// every statement and expression kind it visits, so an unclassified kind fails
// IR construction rather than becoming an unrecorded effect.
//
// What is *not* here: whether the effect is desirable, whether a capability
// authorizes it (that is the checker's `ES0502` rule at each hop), and what a
// callee reaches through its own calls (that is the transitive closure in
// `src/esir.mjs`, which folds these own-body sets over the call graph). This
// module answers exactly one question — what may a construct do — and the
// runtime trace in `src/runtime.mjs` answers the other: what did this run
// actually do. `tests/effects.test.mjs` holds the second to the first on the
// whole corpus, which is the only way "the derivation is complete" is a
// measurement instead of a claim.

/**
 * The closed effect vocabulary.
 *
 * `sink` is the channel the effect lands on, not a policy about it: two effects
 * can share a sink (a print and a program's own output both reach stdout) and
 * one sink can be the boundary of another (the promotion journal is a file the
 * promotion layer writes). Effects are named the way the IR names them, because
 * a second vocabulary is a second thing to drift.
 */
export const EFFECTS = Object.freeze({
  print: Object.freeze({ sink: 'stdout', describe: 'writes a value to stdout' }),
  admit: Object.freeze({ sink: 'journal', describe: 'records an admission: the value is bound and one bit is charged' }),
  refuse: Object.freeze({ sink: 'journal', describe: 'records a refusal: the value is evaluated, bound to nothing, and one bit is charged' }),
  observe: Object.freeze({
    sink: 'evidence',
    describe: 'records named values in the interpreter’s observation table',
    // `observe` fills `Runtime.observations`; no report carries the table yet, and
    // no compiled backend runs the statement. The describe text used to say the
    // observation was "attached to the run's evidence", which nothing does
    // (docs/ESIR-v0.2.md §1.37). A vocabulary that overstates its effects is the
    // same defect as one that omits them.
    recordOnly: true,
  }),
  fit: Object.freeze({
    sink: 'evidence',
    describe: 'reads the observation table for its declared inputs',
    // `Runtime.fit` is a placeholder: it returns the observations a fit *would*
    // consider and computes nothing. Recorded as an effect because it is an
    // interpreter statement with a sink, not because a fit exists.
    recordOnly: true,
  }),
  replay: Object.freeze({ sink: 'store', describe: 'reads or appends a store chain' }),
  provide: Object.freeze({
    sink: 'service',
    describe: 'records the intent to replace a service implementation',
    // Nothing is replaced: the statement is recorded and returns. Calling it
    // "replaces a service implementation" was a description of a feature no
    // engine has.
    recordOnly: true,
  }),
  race: Object.freeze({ sink: 'concurrency', describe: 'evaluates branches in source order until one succeeds (a scan, not threads)' }),
  par: Object.freeze({ sink: 'concurrency', describe: 'evaluates every branch in source order (a sequence, not threads)' }),
  scope: Object.freeze({ sink: 'capability', describe: 'narrows the authority its body runs under' }),
});

/**
 * Statement kinds that perform an effect, and the kinds that are pure.
 *
 * Both lists are explicit and together they must cover the grammar's statement
 * kinds exactly — that is what `assertEffectTotality` checks. A kind may appear
 * in neither table (unclassified: refused) but never in both.
 */
const STATEMENT_EFFECT = Object.freeze({
  PrintStmt: 'print',
  Admit: 'admit',
  Refuse: 'refuse',
  Observe: 'observe',
  Fit: 'fit',
  Replay: 'replay',
  Provide: 'provide',
  Scope: 'scope',
  // The parser produces the lowercase spellings (`parseConcurrency` returns the
  // keyword it ate); the checker tolerates the capitalized ones, so both are
  // listed — a hand-built AST cannot dodge the table by casing. This casing
  // drift was a real bug once: the capitalized-only map recorded no effect for
  // every race/par the parser actually produced.
  race: 'race', Race: 'race',
  par: 'par', Par: 'par',
});

/** Statement kinds with no effect of their own. */
export const PURE_STATEMENTS = Object.freeze([
  'Let', 'Assign', 'PathAssign', 'ExprStmt', 'Return', 'If', 'While', 'For',
  // Declarations may appear as statements inside a `scope` block. Declaring is
  // not an effect; the `Scope` statement around them is (`scope`).
  'Space', 'Constraint', 'Contract', 'Service', 'Eigenstate',
]);

/**
 * Expression kinds that perform an effect, and the kinds that are pure.
 *
 * `Call` is pure *at this level* by design: what a call reaches is the call
 * graph's business, and that is the closure's job in `src/esir.mjs`. Recording
 * an effect for every call would make every program effectful and the closure
 * worthless.
 */
const EXPRESSION_EFFECT = Object.freeze({
  // `replay log` in expression position reads a store chain: an effect, found
  // once by noticing that a value position could hide a store read.
  Replay: 'replay',
});

export const PURE_EXPRESSIONS = Object.freeze([
  'Number', 'Bool', 'String', 'Ident', 'Unary', 'Binary', 'Field', 'Index',
  'ArrayLit', 'RecordLit', 'Range', 'Call', 'Cast', 'Convert',
  // A unit conversion the checker inserts: an ordinary value expression.
]);

export class EffectClassificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EffectClassificationError';
  }
}

/** The effect a statement kind performs, or `null` when it is classified pure. */
export function effectOfStatement(kind) {
  if (Object.hasOwn(STATEMENT_EFFECT, kind)) return STATEMENT_EFFECT[kind];
  if (PURE_STATEMENTS.includes(kind)) return null;
  throw new EffectClassificationError(
    `effects: unclassified statement kind '${kind}' — every kind the grammar has must be in the effect table or in PURE_STATEMENTS (src/effects.mjs); a construct with no effect disposition is a construct whose effects are unknown`);
}

/** The effect an expression kind performs, or `null` when it is classified pure. */
export function effectOfExpression(kind) {
  if (Object.hasOwn(EXPRESSION_EFFECT, kind)) return EXPRESSION_EFFECT[kind];
  if (PURE_EXPRESSIONS.includes(kind)) return null;
  throw new EffectClassificationError(
    `effects: unclassified expression kind '${kind}' — every kind the grammar has must be in the effect table or in PURE_EXPRESSIONS (src/effects.mjs)`);
}

/**
 * The totality check: every grammar kind is classified, exactly once.
 *
 * Called with the grammar's own lists (`GRAMMAR_KINDS` from `src/esir.mjs`, which
 * imports this module — not the other way round, so there is no cycle). It is
 * also what a test can call with a doctored list to show the check failing, which
 * is the only way "no construct escapes classification" is verified rather than
 * asserted.
 */
export function assertEffectTotality({
  statements = [], expressions = [], effects = Object.keys(EFFECTS),
} = {}) {
  const problems = [];
  const check = (label, kinds, table, pure) => {
    const effectful = Object.keys(table);
    const seen = new Map();
    for (const kind of [...effectful, ...pure]) {
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
    }
    for (const kind of new Set(kinds)) {
      const count = seen.get(kind) ?? 0;
      if (count === 0) problems.push(`${label} '${kind}' is in neither the effect table nor the pure list`);
      if (count > 1) problems.push(`${label} '${kind}' is classified twice (effect table and pure list, or twice in one)`);
    }
    for (const kind of seen.keys()) {
      if (!kinds.includes(kind)) problems.push(`${label} '${kind}' is classified but the grammar does not have it`);
    }
    for (const [kind, effect] of Object.entries(table)) {
      if (!effects.includes(effect)) problems.push(`${label} '${kind}' maps to effect '${effect}', which is not in EFFECTS`);
    }
  };
  check('statement kind', statements, STATEMENT_EFFECT, PURE_STATEMENTS);
  check('expression kind', expressions, EXPRESSION_EFFECT, PURE_EXPRESSIONS);
  if (problems.length > 0) {
    throw new EffectClassificationError(`effects: the classification is not total:\n  ${problems.join('\n  ')}`);
  }
  return { statements: statements.length, expressions: expressions.length, effects: effects.length };
}

/**
 * The classification as *numbers* (docs/ESIR-v0.2.md §1.60).
 *
 * `effectTable()` hands out the two tables, which a reader can inspect and a test
 * can diff, but a table is not an answer to "is anything unclassified?". This
 * function states the answer with counts that are recomputed from the grammar on
 * every call: how many kinds the grammar has, how many are classified, and — the
 * only list that matters — the ones that are neither. The totality check runs
 * first, so an unclassified kind throws here rather than being reported as a
 * number: a manifest that could print `unclassified: 1` would be a manifest that
 * lets the program through.
 */
export function effectManifest(grammar = {}) {
  const totals = assertEffectTotality(grammar);
  const sinks = [...new Set(Object.values(EFFECTS).map((e) => e.sink))].sort();
  const kindsByEffect = new Map(Object.keys(EFFECTS).map((name) => [name, []]));
  for (const [kind, effect] of Object.entries(STATEMENT_EFFECT)) kindsByEffect.get(effect).push(kind);
  for (const [kind, effect] of Object.entries(EXPRESSION_EFFECT)) kindsByEffect.get(effect).push(`${kind} (expression)`);
  return Object.freeze({
    grammar: { statements: grammar.statements?.length ?? 0, expressions: grammar.expressions?.length ?? 0 },
    classified: {
      statements: Object.keys(STATEMENT_EFFECT).length + PURE_STATEMENTS.length,
      expressions: Object.keys(EXPRESSION_EFFECT).length + PURE_EXPRESSIONS.length,
      effects: Object.keys(EFFECTS).length,
      ...totals,
    },
    unclassified: Object.freeze([]),
    sinks: Object.freeze(sinks),
    effects: Object.freeze(Object.keys(EFFECTS).map((name) => Object.freeze({
      name,
      sink: EFFECTS[name].sink,
      kinds: Object.freeze(kindsByEffect.get(name)),
    }))),
  });
}

/** The classification as data — what `eigenstate esir --effects` prints. */
export function effectTable() {
  return Object.freeze({
    effects: EFFECTS,
    statementEffects: Object.freeze({ ...STATEMENT_EFFECT }),
    pureStatements: PURE_STATEMENTS,
    expressionEffects: Object.freeze({ ...EXPRESSION_EFFECT }),
    pureExpressions: PURE_EXPRESSIONS,
  });
}
