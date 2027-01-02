// Eigenstate — ESIR (Eigenstate Semantic Intermediate Representation)
//
// The layer docs/ESIR v0.2.md specifies and that no previous version had.
// It is built from the *checked* AST and is what names what a program means
// in terms other than its syntax: typed transforms, the dependency edges
// between them, the effects each requires, the obligations each carries, and
// — crucially — the epistemic *status* of every declaration.
//
// Two rules from the spec are enforced here, not documented and forgotten:
//
//   S1. Every declaration carries a status from the lattice below, and the
//       status is printed by `eigenstate check`, so a reader can see which
//       kinds are enforced and which remain `registered`. The printed status
//       is the contract — do not restate a per-kind enumeration here; it moves
//       as kinds flip.
//   S2. Construction is total on declarations and statements: an unmapped
//       kind throws. A construct cannot be silently dropped on the way into
//       the IR (the failure mode that let `admit` reach the Rust backend as
//       a comment in an earlier version).
//
// This module does not lower anything. It is a read-only projection of the
// checked program: `test/esir.test.mjs` asserts totality over every example
// and fixture, and the Rust backend still consumes the AST (ESIR v0.2
// item 1 is only partly done — see docs/ESIR-v0.2.md).

import { unitToString } from './units.mjs';
import { typeToEsir, makeLowering } from './esir-expr.mjs';
import { describeExpr } from './exprtext.mjs';
import { provePostcondition, proveInvariant } from './discharge.mjs';
import { STORE_ENCODING } from './store.mjs';
import { allSearches } from './search-index.mjs';
import { buildLineage, closureBlock } from './lineage.mjs';
import { foldConstant } from './fold.mjs';
import { analyzeProgramReuse } from './constraint-reuse.mjs';
import { assertEffectTotality, effectOfExpression, effectOfStatement } from './effects.mjs';
import { encodeAstPredicate } from './hc4.mjs';

export const ESIR_VERSION = '0.2.0';

// ---------------------------------------------------------------------------
// Checked-program gate (ARCHITECTURE-v1 §5, violation 2)
// ---------------------------------------------------------------------------
//
// A backend must consume *checked* IR and must not import the checker module
// to find out whether a program was checked — that upward edge is what §5
// named. The IR therefore carries the marker (`ir.checked`, set by
// `buildEsir(ast, { checked: true })` from a caller that ran the checker),
// and backends validate the marker with `assertCheckedIr`.
//
// Compiling from a bare AST still needs the checker itself. To keep that
// dependency pointing *downward* (checker → IR, never IR → checker), the
// checker registers itself here when `src/check.mjs` is evaluated, and
// `assertCheckedAst` calls the registered function. The CLI and every test
// that compiles from an AST import `src/check.mjs` anyway; a caller that
// imports only a backend gets a refusal that names the missing registration
// instead of a silently unchecked compile. `tests/layering.test.mjs` pins
// both the static edge (no codegen → checker import) and this behaviour.

let registeredChecker = null;

/** Called once by `src/check.mjs` at module load. Not part of the CLI surface. */
export function registerChecker(checkProgramFn) {
  if (typeof checkProgramFn !== 'function') {
    throw new Error('registerChecker: expected the checkProgram function');
  }
  registeredChecker = checkProgramFn;
}

/**
 * Run the registered checker over `ast` and throw one error naming every
 * diagnostic, in the same shape `src/check.mjs`'s `assertChecked` has always
 * produced (tests and the CLI match on it).
 */
export function assertCheckedAst(ast) {
  if (!registeredChecker) {
    throw new Error(
      'eigenstate: no checker is registered with ESIR, so this AST cannot be '
      + 'compiled unchecked. Import src/check.mjs (which registers checkProgram) '
      + 'before compiling from an AST, or pass a checked IR (options.ir) built '
      + 'from a checked program.');
  }
  const { errors } = registeredChecker(ast);
  if (errors.length > 0) {
    throw new Error(`Eigenstate check failed (${errors.length} error(s)):\n` +
      errors.map((e) => `  - ${e}`).join('\n'));
  }
  return ast;
}

/** Validate the checked marker on an IR value a backend is about to consume. */
export function assertCheckedIr(ir) {
  if (!ir || typeof ir !== 'object' || ir.checked !== true) {
    throw new Error(
      'codegen: IR is not marked checked (ir.checked !== true). Build it from a '
      + 'checked program: checkProgram(ast) with no errors, then '
      + 'buildEsir(ast, { checked: true }). Refusing to lower unchecked IR.');
  }
  return ir;
}

// The status lattice from ESIR v0.2, weakest first.
export const STATUS = Object.freeze({
  REGISTERED: 'registered',
  UNCHECKED: 'unchecked',
  RUNTIME_CHECKED: 'runtime_checked',
  STATICALLY_CHECKED: 'statically_checked',
  FORMALLY_PROVEN: 'formally_proven',
  EMPIRICALLY_VALIDATED: 'empirically_validated',
});

const STATUS_RANK = new Map(Object.values(STATUS).map((s, i) => [s, i]));

export function statusRank(s) {
  return STATUS_RANK.has(s) ? STATUS_RANK.get(s) : -1;
}

// ---------------------------------------------------------------------------
// Type rendering
// ---------------------------------------------------------------------------

// `typeToEsir` lives in esir-expr.mjs now (the IR's type shape is what the
// expression lowering produces); it is re-exported here because it was part of
// this module's surface.
export { typeToEsir };

// ---------------------------------------------------------------------------
// Traversal: what a body calls, requires, and reads
// ---------------------------------------------------------------------------


export function collectFacts(body, userFns, services = new Set(), mode = 'stmts', self = null) {
  const calls = new Set();
  const effects = new Set();
  const cfgReads = new Set();
  const profileReads = new Set();
  const serviceCalls = new Set();

  // Statement kinds are enumerated so an unmapped one is a construction
  // error rather than a silent omission (rule S2).
  const visitStmt = (s) => {
    if (!s || typeof s !== 'object') return;
    // The disposition comes from the closed table in src/effects.mjs, and an
    // unclassified kind throws there — so a construct the grammar gains cannot
    // be recorded as "pure" by omission (F6 effect totality).
    const eff = effectOfStatement(s.kind);
    if (eff) effects.add(eff);
    switch (s.kind) {
      case 'Let': visitExpr(s.expr); break;
      case 'Assign': visitExpr(s.expr); break;
      case 'PathAssign':
        for (const step of s.steps) if (step.k === 'index') visitExpr(step.expr);
        visitExpr(s.expr);
        break;
      case 'ExprStmt': visitExpr(s.expr); break;
      case 'PrintStmt': visitExpr(s.expr); break;
      case 'Return': if (s.expr) visitExpr(s.expr); break;
      case 'If': visitExpr(s.test); (s.then || []).forEach(visitStmt); (s.else_ || []).forEach(visitStmt); break;
      case 'While': visitExpr(s.test); (s.body || []).forEach(visitStmt); break;
      case 'For': visitExpr(s.lo); visitExpr(s.hi); (s.body || []).forEach(visitStmt); break;
      case 'Admit': visitExpr(s.expr); break;
      case 'Refuse': visitExpr(s.expr); break;
      case 'Observe': (s.pairs || []).forEach((p) => visitExpr(p.expr || p.value || p)); break;
      case 'Fit': (s.inputs || []).forEach(visitExpr); break;
      case 'Replay': break;
      case 'Provide': break;
      case 'race': case 'par':
      case 'Race': case 'Par':
        // Concurrency branches are expressions (`parseConcurrency` pushes
        // `parseExpr` results). The lowercase spellings are what the parser
        // produces; the capitalized ones are checker tolerance. With only the
        // capitalized cases, every race/par program crashed construction here
        // (`ESIR: no mapping for statement kind 'race'`) instead of reaching
        // the backends' refusal-by-name — the crash `--support` and `compile`
        // both hit before this mapping existed.
        (s.branches || s.exprs || s.body || []).forEach((b) => (Array.isArray(b) ? b.forEach(visitStmt) : (b && b.body ? b.body.forEach(visitStmt) : visitExpr(b)))); break;
      case 'Scope': (s.body || []).forEach(visitStmt); break;
      case 'Space': case 'Constraint': case 'Contract': case 'Service':
        // declarations may appear inside a scope; their bodies are summarised
        break;
      case 'Eigenstate':
        // A search written inside a function body. Its objectives and
        // constraints can call user functions, so their expressions are
        // visited (the search itself is recorded at module level). The old case
        // here was spelled 'EigenstateStmt', a kind the parser never produces:
        // dead code, which is why `check` crashed on this construct instead of
        // reporting it.
        ((s.objectives || (s.objective ? [s.objective] : [])) || []).forEach((o) => visitExpr(o.expr));
        break;
      case 'Dim': break;
      default:
        throw new Error(`ESIR: no mapping for statement kind '${s.kind}'`);
    }
  };

  const visitExpr = (e) => {
    if (!e || typeof e !== 'object') return;
    const eff = effectOfExpression(e.kind);
    if (eff) effects.add(eff);
    switch (e.kind) {
      case 'Number': case 'String': case 'Bool': return;
      case 'Ident': return;
      case 'Cast': visitExpr(e.expr); return;
      // A unit conversion the checker inserted. It is an ordinary value
      // expression: no effect, no dependency, nothing to record beyond its
      // operand (the factor and the units travel with the node itself).
      case 'Convert': visitExpr(e.expr); return;
      case 'Unary': visitExpr(e.operand); return;
      case 'Binary': visitExpr(e.left); visitExpr(e.right); return;
      case 'Field': {
        if (e.object && e.object.kind === 'Ident') {
          if (e.object.name === 'cfg') cfgReads.add(e.field);
          else if (e.object.name === 'profile') profileReads.add(e.field);
        }
        visitExpr(e.object);
        return;
      }
      case 'RecordLit': (e.fields || []).forEach((f) => visitExpr(f.expr)); return;
      case 'ArrayLit': (e.elements || []).forEach(visitExpr); return;
      case 'Index': visitExpr(e.object); visitExpr(e.index); return;
      // `replay log` reads a store's chain: it calls no user function, but it
      // IS an effect on the log (F6 effect totality — an expression-position
      // replay must not vanish from the transform's effect set).
      case 'Replay': effects.add('replay'); return;
      case 'Call': {
        if (e.callee) {
          // A *sibling* method call: inside `db.a`'s body, a bare `b(x)` names
          // `db.b` when that method exists. `self` is the enclosing service, so
          // the fact is recorded as a service call and its effects fold — the
          // interpreter resolves a sibling first, and dropping the edge here is
          // how a `print` inside a method reached through a sibling would vanish
          // from the caller's closure (§1.38's rule, one resolution later).
          const sibling = self && self.methods.has(e.callee.name) ? `${self.service}.${e.callee.name}` : null;
          if (e.callee.kind === 'Ident' && sibling) serviceCalls.add(sibling);
          else if (e.callee.kind === 'Ident' && userFns.has(e.callee.name)) calls.add(e.callee.name);
          if (e.callee.kind === 'Field' && e.callee.object && e.callee.object.kind === 'Ident'
              && services.has(e.callee.object.name)) {
            serviceCalls.add(`${e.callee.object.name}.${e.callee.field}`);
          }
        }
        (e.args || []).forEach(visitExpr);
        return;
      }
      default:
        throw new Error(`ESIR: no mapping for expression kind '${e.kind}'`);
    }
  };
  if (mode === 'exprs') (body || []).forEach(visitExpr);
  else (body || []).forEach(visitStmt);
  return {
    calls: [...calls].sort(),
    effects: [...effects].sort(),
    cfgReads: [...cfgReads].sort(),
    profileReads: [...profileReads].sort(),
    serviceCalls: [...serviceCalls].sort(),
  };
}

// ---------------------------------------------------------------------------
// The canonical kind list of the front end: everything the parser produces,
// plus the `Cast`/`Convert` nodes the checker inserts. This is the closure the
// support matrix is generated over, and the completeness test
// (`tests/support_matrix.test.mjs`) asserts every kind here has a per-backend
// decision — so a construct the grammar gains cannot reach a backend
// unclassified. The IR's construction is total over the same list (rule S2:
// an unmapped kind throws), which is what keeps this table honest.
export const GRAMMAR_KINDS = Object.freeze({
  declarations: Object.freeze([
    'Fn', 'Task', 'Record', 'Space', 'Constraint', 'Law', 'Budget', 'Contract',
    'Quantity', 'Capability', 'Cost', 'Profile', 'Service', 'Scope', 'Store',
    'Eigenstate',
  ]),
  statements: Object.freeze([
    'Let', 'Assign', 'PathAssign', 'ExprStmt', 'PrintStmt', 'Return', 'If',
    'While', 'For', 'Admit', 'Refuse', 'Observe', 'Fit', 'Provide', 'Replay',
    // Concurrency: the parser produces the lowercase spellings
    // (`parseConcurrency` returns the keyword it ate); the checker tolerates
    // the capitalized ones as well, so both are mapped — a hand-built AST
    // cannot dodge the table by casing.
    'race', 'par', 'Race', 'Par',
    // Declarations may also appear as statements inside a `scope` block.
    'Scope', 'Space', 'Constraint', 'Contract', 'Service', 'Eigenstate',
  ]),
  expressions: Object.freeze([
    'Number', 'Bool', 'String', 'Ident', 'Unary', 'Binary', 'Field', 'Index',
    'ArrayLit', 'RecordLit', 'Range', 'Replay', 'Call', 'Cast', 'Convert',
  ]),
  structural: Object.freeze(['Program', 'Dim', 'pair', 'target']),
});

// Backend contract, as data (ESIR v0.2)
// ---------------------------------------------------------------------------
//
// "A backend declares which entities it lowers and refuses the rest by name.
// That list is the model: a backend's supported subset is data, printed by
// `eigenstate compile`, not a prose promise."
//
// The records below are that data, and they are the *only* refusal source:
// `backendRefusals` decides every node kind against its backend's record, so
// the message and the documented subset cannot drift apart. Each record
// carries both directions:
//
//   lowersKinds     — node kinds this backend emits when reached
//   inertKinds      — declarations accepted with no codegen effect (declared
//                     intent whose `registered` status `eigenstate check`
//                     prints: `capability`, `cost`; `quantity` is checked as
//                     a declaration and is a literal by emission time)
//   unreachedKinds  — kinds that can only occur inside a construct this
//                     backend refuses, so the enclosing refusal names them
//   expressionKinds — expression kinds explicitly delegated to this backend's
//                     printer/lowering path (not inherited from GRAMMAR_KINDS)
//   structuralKinds — structural forms explicitly accepted by the walk
//   refusedKinds    — kind -> the exact refusal sentence, wherever the kind
//                     appears (keys are verified against GRAMMAR_KINDS by the
//                     support-matrix test, so a dead key cannot survive — the
//                     `Derive` row and the capitalized `Race`/`Par` rows were
//                     both dead once, and the test is what found them)
//   refusedBuiltins / refusedStrategies / refusedStatements — as named
//
// Expression and structural kinds have no blanket exemption. Each backend
// must list the forms it explicitly delegates to its printer/lowering path or
// accept as structural. A kind in none of those sets is refused with a default
// sentence (fail-closed) and fails the support-matrix test until classified.
// `docs/SUPPORT-MATRIX.md` is generated from GRAMMAR_KINDS and these records;
// CI asserts the committed file is current (M0 slice c).
export const BACKEND_SUPPORT = Object.freeze({
  c: Object.freeze({
    label: 'C',
    // `'full'` since §1.44 of docs/ESIR-v0.2.md: the emitted binary certifies
    // the native fragment exactly — algebraic, transcendental (§1.42) and
    // `subject to` (§1.43) — and, since §1.44, a profile read inside a certified
    // search, which is the last sentence this backend used to refuse. The two
    // walkers are the same list now (`certifyNativeBlockers`), so `certify` in C
    // is refused per reason by exactly the sentences the native backend uses.
    certifyOverIntervals: 'full',
    // `layout` joined on 2026-12-30 (docs/ESIR-v0.2.md §1.41): this backend
    // emits both decoders and the runtime witness, so a representation
    // dimension is now a representation choice in both binaries rather than an
    // enum only one of them could read.
    layoutGrid: true,
    lowersKinds: Object.freeze([
      // `Task` joined on 2026-12-30 (docs/ESIR-v0.2.md §1.30): a `task` in this
      // language carries no concurrency semantics — it is a function-shaped
      // declaration, and the interpreter runs it exactly as it runs a `fn` — so
      // refusing it here was a divergence, not a boundary. The emitter never
      // branched on the distinction to begin with (both kinds arrive in
      // `module.transforms`), which is why the row was the whole change.
      'Task', 'Fn', 'Contract', 'Record', 'Space', 'Constraint', 'Law', 'Eigenstate', 'Profile',
      // `Budget` joined on 2026-12-30: the C backend carries the same
      // program-wide counter the Rust backend does, in the same loop position,
      // with the sentence from src/budget.mjs (tests/budgets.test.mjs).
      'Budget',
      // Statement kinds the emitted C executes inside fn bodies (the same
      // nine the native backend lowers; anything else in a body is refused
      // by the walk's fail-closed default or the printer, by name).
      'Let', 'Assign', 'PathAssign', 'ExprStmt', 'PrintStmt', 'Return',
      'If', 'While', 'For',
      // `Replay` on its own line, and a `Store` declaration: the C backend now
      // carries the chain from src/store.mjs the way it carries the budget and
      // the contract — same encoding, same four sentences, same pre-main open
      // (tests/persistence.test.mjs runs all three engines).
      'Replay', 'Store',
      // `Admit` and `Refuse` joined on 2026-12-31 (docs/ESIR-v0.2.md §1.35):
      // the C backend emits the binding and the one-bit charge the interpreter
      // makes, at the same site names, so the erasure line agrees.
      'Admit', 'Refuse',
      // `race`/`par` joined with the concurrency slice (§1.36): the parser's
      // lowercase statement kinds, and the capitalized spellings the checker
      // tolerates, all reach the emitter as the same two nodes.
      'race', 'par', 'Race', 'Par',
      // `Service` joined on 2026-12-30 (docs/ESIR-v0.2.md §1.39). A service is
      // a named group of methods with a checker-enforced capability gate; the
      // declaration is not a runtime object here, so refusing it was a
      // divergence from an interpreter that merely ran the method bodies.
      'Service',
      // `Scope` joined on 2026-12-30 (docs/ESIR-v0.2.md §1.40). A scope is the
      // one executable top-level block: its grant is decided by the checker
      // (ES0502, naming the scope), so the emitted program needs the body and
      // nothing else.
      'Scope',
    ]),
    memoizedFns: true,
    inertKinds: Object.freeze(['Quantity', 'Capability', 'Cost']),
    unreachedKinds: Object.freeze([]),
    // These lists are deliberately explicit. Do not derive them from
    // GRAMMAR_KINDS: a newly added expression or structural kind must require
    // a backend decision instead of inheriting a blanket pass.
    expressionKinds: Object.freeze([
      'Number', 'Bool', 'String', 'Ident', 'Unary', 'Binary', 'Field',
      'Index', 'ArrayLit', 'RecordLit', 'Range', 'Call', 'Cast', 'Convert',
      // A service method call is an IR-only kind (`svcmethod`, §1.39) — the
      // grammar has no such node, so it has no row here: the AST the refusal
      // walk sees is a `Call` on a `Field`, and that call is lowered. Listing an
      // IR-only kind in this table would be a dead key, which the support-matrix
      // test refuses.
      // Replay has its own backend disposition below.
    ]),
    structuralKinds: Object.freeze(['Program', 'Dim', 'pair', 'target']),
    refusedKinds: Object.freeze({
      Observe: 'observe', Fit: 'fit',
      Provide: 'provide',
      // `race`/`par` left this row on 2026-12-31 (docs/ESIR-v0.2.md §1.36):
      // both are statements with no value, so lowering them is exactly the
      // question "which branches ran, and in what order" — and both backends now
      // answer it the way the interpreter does.
      // `Admit`/`Refuse` left this row on 2026-12-31 (docs/ESIR-v0.2.md
      // §1.35): both backends emitted neither statement and said so by name.
      // They now emit what the interpreter does — a binding for `admit`, an
      // evaluation for `refuse`, and one charged bit each at a site the
      // erasure line names (`tests/admission.test.mjs`).
      // `Store`/`Replay` left this row on 2026-12-31 with src/codegen/c_store.mjs:
      // the emitted C implements the same FNV-1a chain, the same log file and the
      // same four refusal sentences as the interpreter and the Rust binary.
      // `Budget` left this row on 2026-12-30, with the counter that made the
      // sentence true: the C backend increments before reading a configuration
      // and stops with `src/budget.mjs`'s wording, as the Rust backend does
      // (tests/budgets.test.mjs holds both to it).
      // `Contract` left this row on 2026-12-30: the C backend now emits the
      // same checking wrapper the Rust backend does, with the same sentence and
      // exit status (src/codegen/c.mjs, tests/c_backend_contracts.test.mjs).
      // `Task` left this row on 2026-12-30 (docs/ESIR-v0.2.md §1.30): the
      // sentence said the C backend "has no task scheduler", which was never the
      // reason — a `task` here is a function-shaped declaration with no
      // concurrency semantics, the interpreter runs it as a `fn`, and the Rust
      // backend has lowered it since the first native slice. Both kinds reach
      // the emitter as transforms, so the row was the divergence.
      // `Derive` had a row here once; it was dead — `@derive` is a property
      // of a declaration (`decl.derives`), never a node kind, and the only
      // derive with semantics (`Memo`) is checked by the walk as a property
      // (below), never as a kind. The support-matrix test forbids dead keys.
    }),
    // Prose summary the IR and `compile --support` print (kept verbatim from
    // the pre-matrix list; `array` names a type-level capability, not a kind).
    loweredSummary: Object.freeze(['space', 'constraint', 'law', 'eigenstate', 'profile', 'fn', 'task', 'record', 'array', 'contract', 'budget', 'store', 'admit', 'refuse', 'race', 'par', 'service', 'scope']),
    // Same inert kinds as the native record (above): capability, quantity
    // and cost are accepted with no codegen effect. `compile --support`
    // prints per-backend records of one shape ({lowered, inert, refused});
    // the C record omitting `inert` crashed that printer.
    inertSummary: Object.freeze(['capability', 'quantity', 'cost']),
    refusedBuiltins: Object.freeze({
      // `round` left this row on 2026-12-30 (docs/ESIR-v0.2.md §1.31): the C
      // backend emits the interpreter's rule — nearest integer, ties toward
      // +inf — rather than libm's, which ties away from zero, so it lowers now
      // and the sentence it used to print is gone with it.
      push: "builtin 'push'",
    }),
    refusedStrategies: Object.freeze({
      // `subsample` left this row on 2026-12-30: the C backend draws the same
      // k positions (Floyd over the same splitmix64 stream, from
      // src/codegen/sampling.mjs's rule) and decodes them, so the draw is
      // O(k) and the space is never materialised (tests/subsample.test.mjs).
      // `certify` left it on 2026-12-30 with `src/codegen/c_certify.mjs`: the
      // emitted C runs the reference's branch and bound — same enclosures, same
      // samples, same heap, same stopping rule — over the reference's whole
      // fragment:
      // algebraic, the transcendental enclosures since §1.42, and the constraint
      // narrowing since §1.43 (same HC4 node table, same bisection, same
      // counter-commit rule), so a constrained search walks the same boxes. A
      // and — since §1.44 — a profile read inside it, so the two backends now
      // refuse the same certified searches for the same reasons and nothing else
      // (tests/certify_c.test.mjs compares the records, counters included).
    }),
    refusedStatements: Object.freeze({
      Eigenstate: "'eigenstate' inside a function body (no engine runs a search statement)",
    }),
  }),
  native: Object.freeze({
    label: 'native (Rust)',
    certifyOverIntervals: 'full',
    layoutGrid: true,
    lowersKinds: Object.freeze([
      'Fn', 'Task', 'Record', 'Space', 'Constraint', 'Law', 'Budget',
      'Contract', 'Store', 'Eigenstate', 'Profile', 'Replay',
      // Statement kinds the emitted Rust executes inside fn/task bodies.
      'Let', 'Assign', 'PathAssign', 'ExprStmt', 'PrintStmt', 'Return',
      'If', 'While', 'For',
      // The journal primitives (docs/ESIR-v0.2.md §1.35): `admit` binds and
      // charges one bit, `refuse` evaluates and charges one bit, both at the
      // site names src/runtime.mjs uses.
      'Admit', 'Refuse',
      // `race`/`par` (§1.36): a scan and a sequence, in every engine.
      'race', 'par', 'Race', 'Par',
      // `Service` (§1.39): methods are emitted as mangled functions and calls
      // become direct calls — the capability gate is the checker's, and the
      // interpreter's registry decides reachability the same way.
      'Service',
      // `Scope` (§1.40): the body is emitted as a function called before the
      // user's `main`, in source order. Its grant narrowed what the body could
      // call at check time; the emitted program carries the calls it allowed.
      'Scope',
    ]),
    memoizedFns: true,
    inertKinds: Object.freeze(['Quantity', 'Capability', 'Cost']),
    unreachedKinds: Object.freeze([]),
    // Keep this list explicit as well: adding a grammar expression must not
    // silently grant the native printer a pass without a backend decision.
    expressionKinds: Object.freeze([
      'Number', 'Bool', 'String', 'Ident', 'Unary', 'Binary', 'Field',
      'Index', 'ArrayLit', 'RecordLit', 'Range', 'Call', 'Cast', 'Convert',
      // A service method call is the IR-only kind `svcmethod` (§1.39): the
      // grammar's node is `Call` on a `Field`, so there is nothing to classify
      // here (an IR-only key would be a dead key in the matrix).
      // Replay is lowered through lowersKinds above.
    ]),
    structuralKinds: Object.freeze(['Program', 'Dim', 'pair', 'target']),
    refusedKinds: Object.freeze({
      Observe: 'observe', Fit: 'fit',
      Provide: 'provide',
      // `race`/`par` left this row on 2026-12-31 (docs/ESIR-v0.2.md §1.36):
      // both are statements with no value, so lowering them is exactly the
      // question "which branches ran, and in what order" — and both backends now
      // answer it the way the interpreter does.
      // `Admit`/`Refuse` left this row on 2026-12-31 (docs/ESIR-v0.2.md
      // §1.35): both backends emitted neither statement and said so by name.
      // They now emit what the interpreter does — a binding for `admit`, an
      // evaluation for `refuse`, and one charged bit each at a site the
      // erasure line names (`tests/admission.test.mjs`).
      // `store` and `replay` left this table with the persistence slice
      // (docs/ESIR-v0.2.md §1.23): the emitted binary keeps the same chained
      // log, in the same file, with the same sentences.
      // Indexing is lowered now (fixed arrays). What is still refused is
      // value-typed elements, and the checker refuses those with a reason.
      // The concurrency keys were spelled `Race`/`Par` until the support
      // matrix caught them: the parser produces lowercase kinds, so both rows
      // were dead and a race/par program crashed IR construction instead of
      // being refused by name.
    }),
    loweredSummary: Object.freeze(['space', 'constraint', 'law', 'contract', 'eigenstate', 'fn', 'task', 'record', 'profile', 'array', 'budget', 'store', 'admit', 'refuse', 'race', 'par', 'service', 'scope']),
    inertSummary: Object.freeze(['capability', 'quantity', 'cost']),
    refusedBuiltins: Object.freeze({ push: "builtin 'push'" }),
    // Certified search is a whole algorithm (interval branch and bound), not a
    // knob on the sampler, so the backend opts in explicitly and then refuses
    // the subset it cannot enclose.
    // Search strategies the generated Rust does not implement at all.
    // `certify` is no longer refused as a strategy: the native backend emits
    // interval branch and bound. What it still refuses is the *subset* it cannot
    // enclose — a discrete dimension, a second objective, or an expression
    // outside the interval arithmetic — and it says so by name, per reason
    // (`certifyNativeBlockers` below).
    refusedStrategies: Object.freeze({}),
    // A search written inside a function body runs a solver when that function
    // runs; the generated program has no solver, and emitting a program that
    // quietly skipped it would be the failure this table exists to prevent.
    refusedStatements: Object.freeze({
      Eigenstate: "'eigenstate' inside a function body (no engine runs a search statement; declare it at top level)",
    }),
  }),
});

/**
 * The single per-backend kind decision used by both the refusal walk and the
 * generated support matrix. In particular, membership in GRAMMAR_KINDS is not
 * a disposition: a new expression or structural kind stays unclassified until
 * this backend explicitly lists it (or gives it another disposition).
 */
export function classifyBackendKind(spec, kind) {
  if (Object.hasOwn(spec.refusedKinds || {}, kind)) {
    return { disposition: 'refused', refusal: spec.refusedKinds[kind] };
  }
  if ((spec.lowersKinds || []).includes(kind)) return { disposition: 'lowers', refusal: null };
  if ((spec.inertKinds || []).includes(kind)) return { disposition: 'inert', refusal: null };
  if ((spec.unreachedKinds || []).includes(kind)) return { disposition: 'unreached', refusal: null };
  if ((spec.expressionKinds || []).includes(kind)) return { disposition: 'expression', refusal: null };
  if ((spec.structuralKinds || []).includes(kind)) return { disposition: 'structural', refusal: null };
  return {
    disposition: 'unclassified',
    refusal: `'${kind}' has no ${spec.label} backend decision (fail-closed refusal; classify it in BACKEND_SUPPORT, src/esir.mjs)`,
  };
}

// ---------------------------------------------------------------------------
// What the native backend can enclose
// ---------------------------------------------------------------------------
//
// A certified search proves a statement about a continuum. Doing that in the
// emitted binary needs interval arithmetic over every expression in the
// objective and the constraints, a box for every dimension, and a single
// objective to bound. The interpreter is free to be more general (it evaluates
// whatever the checker admits); the backend must not *pretend* to be. So each
// gap is a refusal with its own reason, reported before any Rust toolchain is
// involved, in the same list as every other refusal.
const CERTIFY_BIN_OPS = new Set(['+', '-', '*', '/', '<', '<=', '>', '>=', '==', '!=', '&&', '||']);
const CERTIFY_CALLS = new Set(['abs', 'min', 'max', 'sqrt', 'pow', 'exp', 'log', 'sin', 'cos']);

function certifyNativeBlockers(ast, node) {
  const decls = ast.decls || [];
  const space = decls.find((d) => d.kind === 'Space' && d.name === node.space);
  const dims = new Map(((space && space.dims) || []).map((dim) => [dim.name, dim]));
  const objectives = node.objectives || [];
  const found = [];
  const push = (reason) => {
    const message = `search strategy 'certify': ${reason}`;
    if (!found.includes(message)) found.push(message);
  };
  if (objectives.length > 1) {
    push(`${objectives.length} objectives (an enclosure bounds one objective; a second would need its own search)`);
  }
  for (const dim of dims.values()) {
    // The AST records an enum dimension as `{ enum: [...] }` and the scalar
    // kinds as strings; both spellings have to be caught here or the backend
    // would emit a `f64` coordinate for a variant set.
    const discrete = (typeof dim.type === 'object' && dim.type !== null && dim.type.layout) ? 'layout'
      : (typeof dim.type === 'object' && dim.type !== null && dim.type.enum) ? 'enum'
        : (dim.type === 'enum' || dim.type === 'bool') ? dim.type : null;
    if (discrete) {
      push(`dimension '${dim.name}' of space '${space.name}' is ${discrete} (the emitted enclosure carries real and integer coordinates only)`);
    }
  }
  if (node.profile && !decls.some((d) => d.kind === 'Profile' && d.name === node.profile)) {
    push(`profile '${node.profile}' is not declared`);
  }
  const bad = (where, why) => push(`${why} in ${where}`);
  const walk = (e, where) => {
    if (!e || typeof e !== 'object' || !e.kind) return;
    switch (e.kind) {
      case 'Number':
      case 'Bool':
        return;
      case 'Ident':
        if (e.name === 'PI') return;
        return bad(where, `'${e.name}' (a name has no interval form; the enclosure reads cfg and profile only)`);
      case 'Field': {
        const obj = e.obj || e.object;
        const field = e.name || e.field;
        if (!obj || obj.kind !== 'Ident') return bad(where, 'a nested field (the enclosure reads one level: cfg.<dim> or profile.<field>)');
        if (obj.name === 'cfg') {
          if (!dims.has(field)) return bad(where, `cfg.${field} (not a dimension of space '${node.space}')`);
          return;
        }
        if (obj.name === 'profile') {
          if (!node.profile) return bad(where, `profile.${field} (this search declares no profile)`);
          return;
        }
        return bad(where, `${obj.name}.${field}`);
      }
      case 'Unary':
        if (e.op !== '-' && e.op !== '!') return bad(where, `unary '${e.op}'`);
        return walk(e.operand, where);
      case 'Binary':
        if (!CERTIFY_BIN_OPS.has(e.op)) return bad(where, `operator '${e.op}'`);
        walk(e.left, where);
        return walk(e.right, where);
      case 'Cast':
        return walk(e.expr, where);
      case 'Convert':
        return walk(e.expr, where);
      case 'Call': {
        const callee = e.callee && e.callee.kind === 'Ident' ? e.callee.name : null;
        if (!callee || !CERTIFY_CALLS.has(callee)) return bad(where, `${callee || 'a call'}(...) (the enclosure covers abs, min, max, sqrt, pow, exp, log, sin and cos)`);
        if (callee === 'pow') {
          const ex = (e.args || [])[1];
          if (!ex || ex.kind !== 'Number' || !Number.isInteger(ex.value)) {
            return bad(where, 'pow with a non-literal exponent (the enclosure needs a constant integer power)');
          }
        }
        for (const a of e.args || []) walk(a, where);
        return;
      }
      default:
        return bad(where, `'${e.kind}'`);
    }
  };
  objectives.forEach((o, i) => walk(o.expr, objectives.length > 1 ? `objective ${i + 1}` : 'the objective'));
  for (const cname of node.subjectTo || []) {
    const c = decls.find((d) => d.kind === 'Constraint' && d.name === cname);
    if (!c) {
      push(`constraint '${cname}' is not declared`);
      continue;
    }
    for (const line of c.body || []) walk(line, `constraint '${cname}'`);
  }
  return found;
}

// The second backend's subset (`src/codegen/c.mjs`). C lowers spaces,
// constraints, laws, profiles, functions, records, memoized functions and
// `grid` searches; tasks and everything else is refused with its own name,
// in the same list, so `compile --support` answers for it exactly as it
// does for Rust.

export function backendRefusals(ast, backend = 'native', options = {}) {
  const spec = BACKEND_SUPPORT[backend];
  if (!spec) throw new Error(`ESIR: unknown backend '${backend}'`);
  return backendRefusalsForSpec(ast, spec, options);
}

// The pure form lets conformance tests evaluate a candidate backend record
// without mutating the frozen production registry.
export function backendRefusalsForSpec(ast, spec, options = {}) {
  const found = [];
  // The decision, for every node kind the walk can meet (this function is the
  // only refusal source — docs/SUPPORT-MATRIX.md is generated from these
  // records and CI asserts the committed file is current). The shared
  // classifier is deliberately the only place that interprets the records:
  //   1. `refusedKinds` names it        -> the recorded sentence
  //   2. an explicit positive set covers it -> pass
  //   3. anything else                  -> fail-closed default sentence: a
  //      kind the grammar gained without a backend decision cannot travel as
  //      a comment into generated code — the failure mode that put `admit`
  //      into a Rust string once. Expression/structural membership in
  //      GRAMMAR_KINDS is not itself a pass.
  const decide = (kind) => classifyBackendKind(spec, kind).refusal;
  // Checker-attached metadata (`_type`, `_proof`, `_value`, …) is not program
  // structure: a law's `_proof` record carries `kind: 'invariant'` and a
  // contract's carries `kind: 'postcondition'`, but those names are evidence
  // statuses, not constructs any backend could lower. The walk skips them so
  // the fail-closed default cannot fire on evidence.
  const childrenOf = (node) => Object.entries(node).filter(([key]) => !key.startsWith('_'))
    .map(([, v]) => v);
  // `for x in expr` ranges are lowered; a range value anywhere else is not.
  const rangeNodes = new Set();
  (function markRanges(node) {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'For' && node.iter) rangeNodes.add(node.iter);
    for (const v of childrenOf(node)) {
      if (Array.isArray(v)) v.forEach(markRanges);
      else if (v && typeof v === 'object') markRanges(v);
    }
  })(ast);
  // Support can also be asked from the lowered module, where the original AST
  // may have been deliberately emptied. Layout is a dimension property, so it
  // must be decided from that module as well as from the syntax walk.
  for (const space of options.spaces || []) {
    for (const dim of space.dimensions || []) {
      if ((dim.kind === 'layout' || dim.layout || dim.type?.layout) && !spec.layoutGrid) {
        found.push(`layout dimension '${dim.name}' of space '${space.name}' (the ${spec.label} backend has no AoS/SoA grid lowering)`);
      }
    }
  }
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.kind === 'string') {
      const verdict = decide(node.kind);
      if (verdict) found.push(verdict);
      if (node.kind === 'Space' && !spec.layoutGrid) {
        for (const dim of node.dims || []) {
          if (dim.type && dim.type.layout) {
            found.push(`layout dimension '${dim.name}' of space '${node.name}' (the ${spec.label} backend has no AoS/SoA grid lowering)`);
          }
        }
      }
      if (node.kind === 'Range' && !rangeNodes.has(node)) found.push('range value');
      if (node.kind === 'Call' && node.callee?.kind === 'Ident'
          && Object.hasOwn(spec.refusedBuiltins, node.callee.name)) {
        found.push(spec.refusedBuiltins[node.callee.name]);
      }
      // `@derive Memo` is a declaration property, not a kind, so it needs its
      // own walk check (the certify subset refusal below is the same shape):
      // a backend that lowers fn but not the memo cache refuses the property
      // by name rather than silently recomputing.
      if (node.kind === 'Fn' && spec.memoizedFns === false
          && Array.isArray(node.derives) && node.derives.includes('Memo')) {
        found.push('@derive Memo (memoized functions are not lowered by the C backend)');
      }
    }
    for (const v of childrenOf(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  })(ast);
  // Search strategies are a node-less property of an `eigenstate` declaration,
  // so they need their own walk rather than a `kind` check.
  (function walkSearches(node) {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'Eigenstate') {
      const name = node.strategy ? node.strategy.name : node.strategyName;
      if (name && Object.hasOwn(spec.refusedStrategies || {}, name)) {
        found.push(spec.refusedStrategies[name]);
      }
      if (name === 'certify' && spec.certifyOverIntervals === 'full') {
        found.push(...certifyNativeBlockers(ast, node));
      }
    }
    for (const v of childrenOf(node)) {
      if (Array.isArray(v)) v.forEach(walkSearches);
      else if (v && typeof v === 'object') walkSearches(v);
    }
  })(ast);
  // A statement search has the same node kind as a declaration, so it is found
  // by walking function bodies rather than by a `kind` test on the whole AST.
  (function walkBodies(stmts) {
    for (const s of stmts || []) {
      if (!s || typeof s !== 'object' || !s.kind) continue;
      if (Object.hasOwn(spec.refusedStatements || {}, s.kind)) {
        found.push(spec.refusedStatements[s.kind]);
      }
      for (const key of ['body', 'then', 'else', 'branches']) {
        const v = s[key];
        if (Array.isArray(v)) walkBodies(v);
        else if (v && typeof v === 'object' && v.kind) walkBodies([v]);
      }
    }
  })(ast.decls.filter((d) => d.kind === 'Fn' || d.kind === 'Task').flatMap((d) => d.body || []));
  // The probation rule, machine-checked (ARCHITECTURE-v1 §7: a declaration
  // kind is `registered` for at most one minor version, "after which it is
  // enforced with tests or refused at check time"): a backend does not emit a
  // declaration whose S1 status is `registered`, because a declaration nothing
  // enforces has no semantics to lower. Inert kinds are exempt — registering
  // intent is their declared role, and the support matrix says so. The status
  // index is `ir.status` (buildEsir computes it before the support block);
  // direct table probes without one skip the rule.
  if (options.status) {
    const statusKeyOf = {
      Fn: 'transform', Task: 'transform', Record: 'record', Space: 'space',
      Profile: 'profile', Constraint: 'constraint', Law: 'law',
      Budget: 'budget', Contract: 'contract', Store: 'store',
    };
    for (const d of ast.decls || []) {
      if (!(spec.lowersKinds || []).includes(d.kind)) continue;
      const prefix = statusKeyOf[d.kind];
      if (!prefix || !d.name) continue;
      if (options.status[`${prefix}:${d.name}`] === STATUS.REGISTERED) {
        found.push(`${d.kind.toLowerCase()} '${d.name}' is registered, not enforced — the ${spec.label} backend lowers only enforced declarations`);
      }
    }
  }
  // First use order, deduplicated: the message reads like the program does.
  return [...new Set(found)];
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/**
 * The record's `narrowing` list, computed from the program rather than the run
 * (`docs/ESIR-v0.2.md` §1.48, §1.50). A constraint is `inverse_rules` when at
 * least one of its predicates encodes with the profile's constants folded in;
 * otherwise it is `bisection_only`.
 */
function certifyNarrowing(d, ast) {
  const space = ast.decls.find((x) => x.kind === 'Space' && x.name === d.space);
  const dims = space && space.dims ? space.dims : [];
  const profileDecl = d.profile ? ast.decls.find((x) => x.kind === 'Profile' && x.name === d.profile) : null;
  // The AST's profile fields carry the literal as `expr` (the IR carries the
  // folded `value` after the checker); a field whose expression is not a plain
  // number simply does not participate in the fold.
  const profileValues = profileDecl && profileDecl.fields
    ? new Map(profileDecl.fields
      .filter((f) => f.expr && f.expr.kind === 'Number')
      .map((f) => [f.name, f.expr.value]))
    : null;
  return [...(d.subjectTo || [])].map((name) => {
    const c = ast.decls.find((x) => x.kind === 'Constraint' && x.name === name);
    const encodable = (c?.body || []).some((line) => encodeAstPredicate(line, dims, profileValues));
    return { constraint: name, method: encodable ? 'inverse_rules' : 'bisection_only' };
  });
}

export function buildEsir(ast, options = {}) {
  const source = options.source ?? null;
  const checked = options.checked !== false;
  // F6 effect totality: the classification in src/effects.mjs must cover the
  // grammar's kinds exactly, or this program gets no IR. It is a table check, so
  // it is cheap; doing it here means a grammar change that forgets an effect
  // fails on the first program rather than in a test nobody ran.
  assertEffectTotality(GRAMMAR_KINDS);

  const records = ast.decls.filter((d) => d.kind === 'Record');
  const spaces = ast.decls.filter((d) => d.kind === 'Space');
  const profiles = ast.decls.filter((d) => d.kind === 'Profile');
  const fns = ast.decls.filter((d) => d.kind === 'Fn' || d.kind === 'Task');
  const constraintDecls = ast.decls.filter((d) => d.kind === 'Constraint');
  // A law with an invariant is a *named predicate*, so it enters the IR where a
  // predicate goes: `module.constraints`, tagged with its origin. One shape for
  // both means a backend needs no second path for laws, and `module.laws`
  // carries what is specific to them (the proof record src/discharge.mjs fills).
  const laws = ast.decls.filter((d) => d.kind === 'Law' && (d.body || []).length > 0);
  const constraints = [...constraintDecls, ...laws];
  const originOf = new Map([
    ...constraintDecls.map((d) => [d.name, 'constraint']),
    ...laws.map((d) => [d.name, 'law']),
  ]);
  // Declarations *and* statements (src/search-index.mjs): a search inside a
  // function body is still a search, and the IR records it as one, tagged with
  // the function that runs it.
  const searchEntries = allSearches(ast);
  const searches = searchEntries.map((e) => e.node);
  // Declaration lineage (ESIR-v0.2 §1.15). It is a property of the source, so
  // the IR carries it once and both engines emit it into the search's evidence
  // record: the interpreter computes it here too, and a backend that has only
  // the IR (the stripped-AST test) still emits the identical bytes. The
  // resolution is added by whoever produces the record — it is a flag of the
  // run, not of the program.
  const lineageGraph = searchEntries.length > 0 ? buildLineage(ast) : null;
  const services = new Set(ast.decls.filter((d) => d.kind === 'Service').map((d) => d.name));
  const userFns = new Set(fns.map((d) => d.name));

  const lower = makeLowering();
  const transforms = fns.map((d) => {
    const facts = collectFacts(d.body, userFns, services);
    const memoized = (d.derives || []).includes('Memo');
    const sig = d._sig || {};
    return {
      name: d.name,
      kind: d.kind === 'Task' ? 'task' : 'transform',
      parameters: (sig.params || []).map((p) => ({ name: p.name, type: typeToEsir(p.type) })),
      returns: typeToEsir(sig.ret),
      memoized,
      // The body, as IR statements. Until this existed, a backend had to walk
      // the annotated AST for everything a transform actually *does*; leaving
      // it out was the one thing that made "consume ESIR" untrue (ESIR-v0.2 §1.9).
      body: lower.block(d.body),
      // `contract C for f { requires .., ensures .. }` (I1): the clauses are
      // typed by the checker, attached to this transform, and carried here as
      // IR expressions so the native backend enforces the same predicate the
      // interpreter does. `*Text` is what error messages quote, fixed once.
      contract: d.contract ? {
        name: d.contract.name,
        requires: d.contract.decl.requires ? lower.expr(d.contract.decl.requires) : null,
        ensures: d.contract.decl.ensures ? lower.expr(d.contract.decl.ensures) : null,
        requiresText: d.contract.requires,
        ensuresText: d.contract.ensures,
      } : null,
      calls: facts.calls,
      effects: facts.effects,
      serviceCalls: facts.serviceCalls,
      // `fn f(x: int) -> int ! {print}` — the author's declared effect set, or
      // null when the body's set is inferred (docs/ESIR-v0.2.md §1.38). The
      // checker has already held the body to it, so it travels as the claim
      // callers were checked against, not as a second derivation.
      declaredEffects: d.effects || null,
      status: checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
    };
  });

  const transformOf = new Map(transforms.map((t) => [t.name, t]));

  // Dependency edges: caller -> callee, restricted to transforms.
  const dependencies = [];
  for (const t of transforms) {
    for (const callee of t.calls) {
      if (transformOf.has(callee)) dependencies.push({ from: t.name, to: callee });
    }
  }

  // F6 effect totality: per-transform effect and service-call sets are
  // own-body facts; the *closure* folds in callees transitively so a caller
  // cannot hide an effect behind a calm-looking call graph (a transform that
  // only calls a printing callee still reaches `print`). Computed by
  // fixpoint over the dependency edges; recursion cycles terminate because
  // sets only grow. The checker separately enforces that gated calls are
  // covered by held capabilities at every hop (ES0502); this closure is the
  // IR-level, derived record of what each transform can actually reach.
  // Service methods are nodes of this fold as well, keyed `service.method`
  // (the spelling `serviceCalls` uses). Until they were, a body that called a
  // service method whose body printed folded in *nothing*: the caller's closure
  // said `[]` while the interpreter ran the method and reported `print` under
  // the caller's name. No corpus program made a service method effect
  // anything, so the sweep could not see it — the same shape as §1.37's
  // untraced expression `replay`, found the same way (by asking what a
  // derivation with no observation would look like).
  const serviceMethodFacts = new Map();
  for (const decl of ast.decls.filter((d) => d.kind === 'Service')) {
    for (const method of decl.methods || []) {
      serviceMethodFacts.set(`${decl.name}.${method.name}`, collectFacts(method.body, userFns, services, 'stmts', {
        service: decl.name,
        methods: new Set((decl.methods || []).map((m) => m.name)),
      }));
    }
  }
  const nodes = new Map(); // key -> { own, calls, serviceCalls, declared }
  for (const tr of transforms) {
    nodes.set(tr.name, {
      own: new Set(tr.effects),
      calls: tr.calls,
      serviceCalls: new Set(tr.serviceCalls),
      declared: tr.declaredEffects ? new Set(tr.declaredEffects) : null,
    });
  }
  for (const [key, facts] of serviceMethodFacts) {
    nodes.set(key, {
      own: new Set(facts.effects),
      calls: facts.calls,
      serviceCalls: new Set(facts.serviceCalls),
      declared: null,
    });
  }
  // `closure` is what a body actually performs, directly or through its calls;
  // `assume` is what a *caller* folds in for it — the declaration when the
  // author wrote one, the closure when the set is inferred (§1.38). Folding the
  // declaration rather than the body is the point of declaring: a caller's
  // effects are checked against the promise, so a function whose body becomes
  // quieter does not silently loosen its callers' obligations.
  const closureOf = new Map();
  const assumeOf = new Map();
  for (const [key, node] of nodes) {
    closureOf.set(key, { effects: new Set(node.own), serviceCalls: new Set(node.serviceCalls) });
    assumeOf.set(key, {
      effects: new Set(node.declared || node.own),
      serviceCalls: new Set(node.serviceCalls),
    });
  }
  let closureChanged = true;
  while (closureChanged) {
    closureChanged = false;
    for (const [key, node] of nodes) {
      const mine = closureOf.get(key);
      const nextEffects = new Set(node.own);
      const nextCalls = new Set(node.serviceCalls);
      // A method's own `serviceCalls` name other services; its `calls` name
      // transforms. Both are edges into the same node set.
      for (const callee of [...node.calls, ...node.serviceCalls]) {
        const theirs = assumeOf.get(callee);
        if (!theirs) continue;
        for (const e of theirs.effects) nextEffects.add(e);
        for (const s of theirs.serviceCalls) nextCalls.add(s);
      }
      const grew = nextEffects.size !== mine.effects.size
        || [...nextEffects].some((e) => !mine.effects.has(e))
        || nextCalls.size !== mine.serviceCalls.size
        || [...nextCalls].some((x) => !mine.serviceCalls.has(x));
      if (!grew) continue;
      mine.effects = nextEffects;
      mine.serviceCalls = nextCalls;
      closureChanged = true;
      if (node.declared === null) {
        // An inferred unit's callers fold its closure, so growth propagates.
        assumeOf.set(key, { effects: new Set(nextEffects), serviceCalls: new Set(nextCalls) });
      }
    }
  }
  for (const tr of transforms) {
    tr.effectsClosure = [...closureOf.get(tr.name).effects].sort();
    tr.serviceCallsClosure = [...closureOf.get(tr.name).serviceCalls].sort();
  }

  // Scope bodies: the one executable block that is not a transform.
  //
  // `scope s { capability io print 1.0 }` runs, but until F6 the IR gave it no
  // effect set at all — `{ name, capabilities, statements, status }` — so a
  // scope could print, admit or observe and *nothing derived said so*. The
  // observation half of F6 is what made that visible: the interpreter reported
  // `print` with no claim to compare it against. Own effects come from the same
  // closed table as a transform body; the closure folds in the callees the body
  // names, one hop over already-transitive transform closures.
  const EMPTY_FACTS = { effects: [], calls: [], serviceCalls: [], cfgReads: [], profileReads: [] };
  const scopeFacts = new Map(ast.decls
    .filter((d) => d.kind === 'Scope')
    .map((d) => [d.name, collectFacts(d.body || [], userFns, services)]));
  const scopeClosure = (facts) => {
    // Entering the scope is itself an effect (`scope`, table-driven like any
    // other): the interpreter records it, so the IR must claim it.
    const effects = new Set(['scope', ...facts.effects]);
    const serviceCalls = new Set(facts.serviceCalls);
    for (const callee of facts.calls) {
      const theirs = closureOf.get(callee);
      if (!theirs) continue;
      for (const e of theirs.effects) effects.add(e);
      for (const c of theirs.serviceCalls) serviceCalls.add(c);
    }
    return { effects: [...effects].sort(), serviceCalls: [...serviceCalls].sort() };
  };

  const reuseAnalysis = analyzeProgramReuse(ast.decls);
  const constraintNodes = constraints.map((d) => {
    // A constraint body is a list of *expressions*, not statements.
    const facts = collectFacts(d.body, userFns, services, 'exprs');
    const reuse = reuseAnalysis.get(d.name) || { cfgReads: [], profileReads: [], pure: false };
    return {
      name: d.name,
      origin: originOf.get(d.name) || 'constraint',
      checks: (d.body || []).length,
      // One predicate per check, as IR expressions (a constraint body is a list
      // of boolean expressions, not a statement block).
      predicates: lower.exprs(d.body).map((p, i) => ({
        ...p,
        // Evidence names each check by the text the author wrote (the same text
        // the interpreter prints), so the IR carries it rather than making the
        // backend re-render an expression it can only see in lowered form.
        text: describeExpr(d.body[i]),
      })),
      cfgReads: facts.cfgReads,
      profileReads: facts.profileReads,
      // I2 slice 1 carries the transitive, purity-checked read-set separately
      // from the direct syntactic facts above. Native backends consume only
      // this IR record, never the original AST.
      reuse: {
        cfgReads: reuse.cfgReads,
        profileReads: reuse.profileReads,
        pure: reuse.pure,
      },
      effects: facts.effects,
      // A constraint is a predicate over a sampled configuration. Its
      // results exist only for configurations the search actually visited.
      status: STATUS.RUNTIME_CHECKED,
    };
  });

  const namedBy = new Map();
  for (const d of searches) {
    for (const n of d.subjectTo || []) {
      if (!namedBy.has(n)) namedBy.set(n, []);
      namedBy.get(n).push(d.space);
    }
  }
  const contractNodes = transforms
    .filter((t) => t.contract)
    .map((t) => {
      // The checker already ran the analysis (src/check.mjs stashes it on the
      // declaration); reuse it so the warning and the IR record cannot disagree.
      const contractDecl = ast.decls.find((k) => k.kind === 'Contract' && k.name === t.contract.name);
      return {
      name: t.contract.name,
      function: t.name,
      requires: t.contract.requiresText,
      ensures: t.contract.ensuresText,
      status: STATUS.RUNTIME_CHECKED,
      // What the static analysis could settle, and — when it could not — the
      // reason in the author's terms (src/discharge.mjs). The runtime check is
      // recorded above regardless: a proof never removes a check.
      proof: contractDecl._proof ?? provePostcondition(
        fns.find((f) => f.name === t.name),
        contractDecl,
      ),
      };
    });

  const lawNodes = laws.map((d) => {
    const names = [...new Set(namedBy.get(d.name) || [])];
    return {
      name: d.name,
      origin: 'law',
      // The predicate as the author wrote it, and as the IR evaluates it (it is
      // also present in `module.constraints` under the same name).
      invariant: describeExpr(d.invariant),
      namedBy: names,
      status: STATUS.RUNTIME_CHECKED,
      // A law's domain is the declared box of the space it is checked in, so
      // this is a statement about *every* configuration in that box once the
      // analysis settles it — not about the sampled ones.
      proof: d._proof ?? proveInvariant(d, names.map((n) => spaces.find((sp) => sp.name === n)).filter(Boolean)),
    };
  });

  const searchNodes = searches.map((d, si) => {
    const objectives = (d.objectives || (d.objective ? [d.objective] : [])).map((o, i) => ({
      name: o.name || (i === 0 ? 'objective' : `objective_${i + 1}`),
      direction: o.dir,
      // Cost-model typing (ESIR v0.2 C-3): an objective is a *declared
      // model*, not a measurement. `unit` is what the model counts and
      // `calibration` says whether it has been tied to measured time or
      // energy. Both default to "uncalibrated" so a program cannot
      // accidentally imply a measurement it never made.
      unit: d.cost ? d.cost.unit : 'uncalibrated',
      calibration: d.cost ? d.cost.calibration : 'none',
      costModel: d.cost ? d.cost.name : null,
      // I5 measurement provenance, present exactly when the model claims a
      // calibration (the checker refuses a measured claim without it). An
      // uncalibrated objective's IR is unchanged.
      ...(d.cost && d.cost.calibration !== 'none' ? {
        measuredOn: d.cost.measuredOn,
        method: d.cost.method,
        samples: d.cost.samples,
        uncertainty: d.cost.uncertainty,
      } : {}),
      expr: lower.expr(o.expr),
    }));
    return {
      space: d.space,
      profile: d.profile || null,
      constraints: [...(d.subjectTo || [])],
      objectives,
      mode: d.mode,
      limit: d.limit ? foldLimit(d.limit) : null,
      evidenceGranularity: d.evidence,
      // S-1 from ESIR v0.2: the guarantee is derived from the strategy, not
      // asserted by the program. `grid` sees every enumerated point; `subsample`
      // sees k of them and says so.
      strategy: strategyName(d),
      // `certify` is the one strategy whose guarantee is not "over the points I
      // evaluated": it bounds the whole space by interval enclosures, and the
      // IR can only describe the *intent* — what was actually proven is a
      // property of the run and lives in the report (src/certify.mjs).
      guarantee: strategyName(d) === 'subsample' ? 'best_of_k_sampled_points'
        : strategyName(d) === 'certify' ? 'certified_within_tolerance'
        : 'optimal_over_sampled_points',
      sampleBudget: strategyName(d) === 'subsample' ? foldLimit(d.strategyCount) : null,
      // The tolerance is the promise the search makes; carrying it as data is
      // what lets a backend refuse a guarantee it cannot deliver (it does:
      // `certify` is in the native refusal table).
      tolerance: strategyName(d) === 'certify'
        ? (d.strategy ? d.strategy.tolerance : foldLimit(d.strategyCount))
        : null,
      boxBudget: strategyName(d) === 'certify'
        ? (d.strategy ? d.strategy.budget : (d.strategyBudget ? foldLimit(d.strategyBudget) : null))
        : null,
      // Which pass each constraint is eligible for (docs/ESIR-v0.2.md §1.48,
      // §1.50). It is a property of the predicate and of the profile's constants,
      // both of which the IR has, so the answer does not need a toolchain: a
      // reader of `eigenstate esir` sees the same list the certificate will carry.
      // The reference encoder is the source here; the two backend emitters derive
      // it from their own encoder, and `tests/esir.test.mjs` holds all three to
      // each other.
      narrowing: strategyName(d) === 'certify' ? certifyNarrowing(d, ast) : null,
      status: STATUS.RUNTIME_CHECKED,
      // Null for a declaration; the enclosing function for a statement search,
      // which is where it runs and why its status key is namespaced below.
      in: searchEntries[si].in,
      // The declaration lineage keys off an index into `ast.decls`; carrying it
      // here is what lets a backend that has only the IR reproduce the same
      // digest the interpreter reports (ESIR-v0.2 §1.15).
      declIndex: ast.decls.indexOf(searchEntries[si].decl),
      lineage: lineageGraph
        ? closureBlock(lineageGraph, {
          declIndex: ast.decls.indexOf(searchEntries[si].decl),
          in: searchEntries[si].in,
        })
        : null,
    };
  });

  const costModels = ast.decls.filter((d) => d.kind === 'Cost').map((d) => ({
    name: d.name, unit: d.unit, calibration: d.calibration,
    ...(d.calibration !== 'none' ? {
      measuredOn: d.measuredOn,
      method: d.method,
      samples: d.samples,
      uncertainty: d.uncertainty,
    } : {}),
  }));

  const serviceNodes = ast.decls.filter((d) => d.kind === 'Service').map((d) => ({
    name: d.name,
    // Capabilities a caller must hold before any method of this service is
    // callable (ESIR-v0.2 §1.10). Empty means ungated, and the evidence says so.
    capabilities: [...(d.capabilities || [])],
    methods: (d.methods || []).map((m) => {
      // The checker annotates a method with `_sig` (service methods are not
      // ordinary functions and never get `_type` on their parameters).
      const sig = m._sig || {};
      const facts = serviceMethodFacts.get(`${d.name}.${m.name}`);
      const closure = closureOf.get(`${d.name}.${m.name}`);
      return {
        name: m.name,
        parameters: (sig.params || []).map((p) => ({ name: p.name, type: typeToEsir(p.type) })),
        returns: typeToEsir(sig.ret),
        statements: (m.body || []).length,
        // The method's own service scope: a bare sibling call (`b(x)` inside
        // `a`'s body) resolves to `svc.b`, which is where the interpreter looks
        // first. Parameters shadow a method name, so the lowering needs them.
        body: lower.block(m.body, {
          service: d.name,
          methods: (d.methods || []).map((x) => x.name),
          params: (sig.params || []).map((p) => p.name),
        }),
        // What the method itself does, and what it reaches through the calls
        // in its body (§1.38). A caller's `effectsClosure` folds these, so a
        // calm-looking `db.get()` cannot hide the `print` inside it.
        effects: facts.effects,
        effectsClosure: closure ? [...closure.effects].sort() : facts.effects,
      };
    }),
    // The interpreter calls service methods; the native backend refuses the
    // declaration by name. A caller must hold every listed capability: the
    // checker refuses a gated call from a body that does not (a `fn requires`
    // list or a `scope` grant), and the runtime registry only exposes a service
    // to a scope whose grant covers it.
    status: STATUS.RUNTIME_CHECKED,
  }));

  // A scope is a body that runs with the authority its grant names
  // (docs/ESIR-v0.2.md §3). The checker type-checks the body with `held`
  // narrowed to the grant, so the body is *statically checked* — not merely
  // registered — and the interpreter builds the body's service registry from the
  // same grant. The IR records the grant (what the body may call) and the body's
  // size; authority narrows, never widens, so a scope grants nothing the program
  // does not already declare.
  const scopeNodes = ast.decls.filter((d) => d.kind === 'Scope').map((d) => {
    const facts = scopeFacts.get(d.name) || EMPTY_FACTS;
    const closure = scopeClosure(facts);
    return {
      name: d.name,
      capabilities: [...(d.capabilities || [])],
      statements: (d.body || []).length,
      // The body itself. Until §1.40 a scope was a *described* declaration —
      // grant, size and effects — which is all the interpreter's report and the
      // effect sweep needed; a backend needs the statements, and emitting them
      // from anywhere but the IR is what §1.9 forbids.
      body: lower.block(d.body || []),
      // What the body performs, and what it can reach through the transforms it
      // names (F6: `effectsClosure`, the same fold every transform gets).
      effects: [...new Set(['scope', ...facts.effects])].sort(),
      effectsClosure: closure.effects,
      serviceCalls: [...new Set(facts.serviceCalls)].sort(),
      serviceCallsClosure: closure.serviceCalls,
      status: checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
    };
  });

  // A store is no longer inert: both engines keep the same chained log
  // (src/store.mjs owns the rule) and `replay` verifies it. What stays
  // registered is what a store cannot do — see docs/ESIR-v0.2.md §1.23.
  const stores = ast.decls.filter((d) => d.kind === 'Store').map((d) => ({
    name: d.name,
    chained: d.chained,
    encoding: STORE_ENCODING,
    records: (d.records || []).map((rec) => ({
      name: rec.name,
      // The tag the chain encodes, taken from the type the checker resolved:
      // int, bool or str (a real is refused before it gets here, because its
      // text form differs between JavaScript and Rust).
      type: rec.expr && rec.expr._type && rec.expr._type.base === 'string' ? 'str'
        : rec.expr && rec.expr._type && rec.expr._type.base === 'bool' ? 'bool' : 'int',
      value: lower.expr(rec.expr),
    })),
    status: checked ? STATUS.RUNTIME_CHECKED : STATUS.UNCHECKED,
  }));

  const inert = ast.decls
    .filter((d) => ['Capability'].includes(d.kind))
    .map((d) => ({
      kind: d.kind.toLowerCase(),
      name: d.name || null,
      status: STATUS.REGISTERED,
      // A capability's *name* is now load-bearing: it is the authority that a
      // gated service requires and that `fn requires [..]` narrows. Its
      // `grants` list is still recorded and never enforced, so the declaration
      // stays registered rather than statically_checked.
      note: d.kind === 'Capability'
        ? 'the capability name gates service calls; its grants are recorded, not enforced'
        : undefined,
    }));

  const spaceNodes = spaces.map((d) => ({
    name: d.name,
    dimensions: (d.dims || []).map((dim) => {
      const t = dim._type || {};
      if (t.base === 'enum') {
        return {
          name: dim.name,
          kind: t.layout ? 'layout' : 'enum',
          variants: [...(t.variants || [])],
          type: typeToEsir(t),
          ...(t.layout ? { layout: true } : {}),
        };
      }
      if (t.base === 'bool') return { name: dim.name, kind: 'bool', values: [false, true], type: typeToEsir(t) };
      return {
        name: dim.name,
        kind: t.base === 'real' ? 'real' : 'int',
        bounds: dim.bounds ? [foldLimit(dim.bounds.lo), foldLimit(dim.bounds.hi)] : null,
        type: typeToEsir(t),
      };
    }),
  }));

  // A budget is enforced at run time by both engines (a counter in the search
  // loop, src/budget.mjs owns the rule and the sentence). The IR records the
  // declared limits and which one binds, so `compile --support` and `esir`
  // answer "what bounds this program" without running it.
  const budgetNodes = ast.decls.filter((d) => d.kind === 'Budget').map((d) => ({
    name: d.name,
    limit: foldLimit(d.limit),
    status: checked ? STATUS.RUNTIME_CHECKED : STATUS.UNCHECKED,
  }));

  // A quantity is a type alias plus constants, so the IR carries the
  // dimension it names (already validated by the checker) and the values that
  // became literals. A backend needs nothing else: the constants are numbers by
  // the time a body is lowered.
  const quantityNodes = ast.decls.filter((d) => d.kind === 'Quantity').map((d) => {
    const dim = d.dims && d.dims[0];
    const t = dim && dim._type;
    return {
      name: d.name,
      dimension: dim ? dim.name : null,
      unit: dim ? dim.unit : null,
      type: t ? typeToEsir(t) : null,
      facts: (d.facts || []).map((f) => ({
        name: f.name,
        value: f._value ?? null,
        unit: f.unit || (f.expr && f.expr.unit) || null,
        type: f._type ? typeToEsir(f._type) : null,
      })),
      status: checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
    };
  });

  const recordNodes = records.map((d) => ({
    name: d.name,
    fields: (d.fields || []).map((f) => ({ name: f.name, type: typeToEsir(f._type) })),
  }));

  const profileNodes = profiles.map((d) => ({
    name: d.name,
    fields: (d.fields || []).map((f) => ({ name: f.name, type: typeToEsir(f._type), value: f._value ?? null })),
  }));

  const obligations = buildObligations({
    transforms, constraintNodes, searchNodes, inert, laws: lawNodes, contracts: contractNodes,
    stores, services: serviceNodes, quantities: quantityNodes, budgets: budgetNodes, checked,
  });

  // Declaration status index (rule S1): one entry per named declaration.
  const status = {};
  for (const r of recordNodes) status[`record:${r.name}`] = checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED;
  for (const s of spaceNodes) status[`space:${s.name}`] = checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED;
  for (const p of profileNodes) status[`profile:${p.name}`] = checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED;
  for (const t of transforms) status[`transform:${t.name}`] = t.status;
  for (const c of constraintNodes) status[`${c.origin === 'law' ? 'law' : 'constraint'}:${c.name}`] = c.status;
  for (const s of searchNodes) {
    status[`search:${s.space}:${s.mode}${s.in ? `@${s.in}` : ''}`] = s.status;
  }
  for (const s of serviceNodes) status[`service:${s.name}`] = s.status;
  for (const i of inert) status[`${i.kind}:${i.name ?? '?'}`] = i.status;
  for (const c of costModels) status[`cost:${c.name}`] = STATUS.REGISTERED;
  for (const q of ast.decls.filter((d) => d.kind === 'Quantity')) {
    status[`quantity:${q.name}`] = checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED;
  }
  for (const b of budgetNodes) status[`budget:${b.name}`] = b.status;
  for (const c of contractNodes) status[`contract:${c.name}`] = c.status;
  for (const st of stores) status[`store:${st.name}`] = st.status;
  for (const sc of scopeNodes) status[`scope:${sc.name}`] = sc.status;

  const ir = {
    esir: ESIR_VERSION,
    source,
    checked,
    module: {
      records: recordNodes,
      quantities: quantityNodes,
      budgets: budgetNodes,
      spaces: spaceNodes,
      profiles: profileNodes,
      transforms,
      services: serviceNodes,
      constraints: constraintNodes,
      laws: lawNodes,
      contracts: contractNodes,
      stores,
      scopes: scopeNodes,
      searches: searchNodes,
      costModels,
      inert,
      // Counted once, for the report and for an agent that wants a one-line
      // answer to "did anything get proved here". The per-clause records are in
      // module.contracts[].proof and module.laws[].proof.
      proofs: summarizeProofs([...contractNodes.map((c) => c.proof), ...lawNodes.map((l) => l.proof)]),
    },
    // What each backend does with this program, decided from the records in
    // `BACKEND_SUPPORT` rather than by the backend's own walk (ESIR v0.2
    // §10.3). The status index goes with the call so the probation rule can
    // veto a `registered` declaration; `lowered`/`inert` are the records' own
    // prose summaries, so the IR and the support matrix have one source.
    support: {
      c: {
        refused: backendRefusals(ast, 'c', { status, spaces: spaceNodes }),
        lowered: BACKEND_SUPPORT.c.loweredSummary,
        inert: BACKEND_SUPPORT.c.inertSummary,
      },
      native: {
        refused: backendRefusals(ast, 'native', { status, spaces: spaceNodes }),
        lowered: BACKEND_SUPPORT.native.loweredSummary,
        // `quantity` is inert for *codegen* (a fact is a literal by the time a
        // body is emitted) but statically checked as a declaration; the status
        // record says which.
        inert: BACKEND_SUPPORT.native.inertSummary,
      },
    },
    dependencies: dependencies.sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1)),
    obligations,
    status: Object.fromEntries(Object.entries(status).sort(([a], [b]) => (a < b ? -1 : 1))),
    summary: {
      declarations: ast.decls.length,
      transforms: transforms.length,
      memoizedTransforms: transforms.filter((t) => t.memoized).length,
      transformsWithEffects: transforms.filter((t) => t.effects.length > 0).length,
      transitiveEffectClosures: transforms.filter((t) => t.effectsClosure.length > t.effects.length).length,
      spaces: spaceNodes.length,
      services: serviceNodes.length,
      searches: searchNodes.length,
      obligations: obligations.length,
      unenforcedDeclarations: inert.length,
    },
  };
  return ir;
}

function strategyName(decl) {
  return decl.strategy ? decl.strategy.name : (decl.strategyName || 'grid');
}

function foldLimit(node) {
  // Bounds, limits and sample counts are compile-time constants by the
  // checker's rule. Folding them *here* is what lets the IR carry numbers
  // instead of expressions: a backend reading `bounds: [-1.0, 4.0]` never has
  // to fold `-1.0` itself, and a negative bound is where the first attempt at
  // this went wrong (it only accepted bare literals).
  return foldConstant(node);
}

/**
 * The sentence a `proof` obligation carries.
 *
 * The fallback matters: when the analysis is silent the note must still say
 * what is true — that the only thing enforcing the clause is the runtime check.
 */
function proofNote(proof, fallback) {
  if (!proof) return fallback;
  if (proof.status === 'proved') {
    const margin = typeof proof.margin === 'number' ? `, with a margin of ${proof.margin}` : '';
    const because = proof.because ? `, because ${proof.because}` : '';
    return `'${proof.subject}' is proved for every input in the analysed domain (${proof.domain})${margin}${because}; `
      + 'the runtime check stays in both engines, because only the analysed fragment is covered';
  }
  if (proof.status === 'refuted') {
    return `'${proof.subject}' is false for every input in the analysed domain (${proof.domain}); the clause can never hold, `
      + 'and the runtime check refuses every call that reaches it';
  }
  return `not proved: ${proof.reason}; the runtime check in both engines is what enforces it`;
}

function buildObligations({ transforms, constraintNodes, searchNodes, inert, services, quantities = [], budgets = [], laws = [], contracts = [], stores = [], checked }) {
  const out = [];
  let n = 0;
  const add = (kind, subject, status, discharger, note) => {
    out.push({ id: `ob${++n}`, kind, subject, status, discharger, note });
  };

  for (const t of transforms) {
    add('types', t.name, checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
      'type_checker', 'names, arity, records and promotion are resolved by src/check.mjs');
    add('dimensions', t.name, checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
      'dimension_checker', 'dimension vectors are enforced across parameters, returns and arithmetic');
    if (t.memoized) {
      add('purity', t.name, checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
        'purity_analysis', 'no print/mutation/admit/observe/service call in the transitive call graph');
    }
    if (t.effectsClosure.length > 0) {
      add('effects', t.name, STATUS.RUNTIME_CHECKED, 'interpreter',
        `effects: ${t.effectsClosure.join(', ')}; the native backend refuses them by name`);
    }
  }
  for (const b of budgets) {
    add('resource_bound', b.name, b.status, 'both_engines',
      `at most ${b.limit} configurations may be evaluated across this program's searches; the interpreter counts and each emitted binary (C and Rust) counts, with the same typed error when the bound is crossed`);
  }
  for (const q of quantities) {
    add('quantity', q.name, q.status, 'type_checker',
      `names dimension ${q.dimension} in ${q.unit}; every use of real<${q.name}> is the same dimension and unit, and its ${q.facts.length} fact(s) are checked constants`);
  }
  for (const c of constraintNodes) {
    // A law-derived predicate is discharged by the engines (both evaluate it),
    // not by the search alone. Its second obligation — the proof — is filled in
    // from the law's own record below.
    if (c.origin === 'law') continue;
    add('constraint_predicate', c.name, STATUS.RUNTIME_CHECKED, 'search',
      'evaluated per sampled configuration; a true result is evidence for that run, not a proof');
  }
  for (const c of contracts) {
    // Two records, because the two clauses are two different claims: a
    // precondition guards the body, a postcondition describes what it produced.
    if (c.requires) {
      add('precondition', c.name, c.status, 'both_engines',
        `'${c.requires}' is checked at every call to '${c.function}' by the interpreter and by the emitted binary; a false clause stops the run`);
    }
    if (c.ensures) {
      add('postcondition', c.name, c.status, 'both_engines',
        `'${c.ensures}' is checked on every value '${c.function}' returns, by the interpreter and by the emitted binary`);
    }
    // The discharge record (src/discharge.mjs) decides this one. `registered`
    // is what it says when the analysis could not settle the clause, and the
    // note then carries the analysis's own reason.
    add('proof', c.name,
      c.proof && c.proof.status !== 'open' ? STATUS.STATICALLY_CHECKED : STATUS.REGISTERED,
      c.proof && c.proof.status !== 'open' ? 'interval_arithmetic' : 'none',
      proofNote(c.proof, 'the clauses are checked at run time on the arguments and results that occur; nothing proves them for all inputs'));
  }
  for (const l of laws) {
    add('law_invariant', l.name, l.status, 'both_engines',
      `'${l.invariant}' is evaluated for every configuration each search over [${l.namedBy.join(', ')}] visits, `
      + 'in the interpreter and in the emitted binary; a true result covers those configurations and no others');
    add('proof', l.name,
      l.proof && l.proof.status !== 'open' ? STATUS.STATICALLY_CHECKED : STATUS.REGISTERED,
      l.proof && l.proof.status !== 'open' ? 'interval_arithmetic' : 'none',
      proofNote(l.proof, 'no engine proves the invariant: it is checked per evaluated configuration, so it is evidence, not a universal statement'));
  }
  for (const s of searchNodes) {
    add('finite_objective', `${s.space}/${s.mode}`, STATUS.RUNTIME_CHECKED, 'search',
      'a non-finite objective refuses the search in both engines');
    add('optimality_scope', `${s.space}/${s.mode}`, STATUS.RUNTIME_CHECKED, 'search',
      s.strategy === 'subsample'
        ? `best of ${s.sampleBudget} seeded points; no claim about points not sampled`
        : s.strategy === 'certify'
          ? `certified within ${s.tolerance} over the whole space by interval branch and bound; the proven gap is reported per run`
          : 'optimal over the sampled grid only; no claim about unsampled points');
  }
  for (const st of stores) {
    add('persistence', st.name, st.status, 'both_engines',
      `the ${st.records.length} record(s) of '${st.name}' are chained with ${st.encoding} and appended to the `
      + 'same log file by the interpreter and by the emitted binary; `replay` re-derives the chain from the file '
      + 'and refuses an edit or a deletion with one sentence (durability needs --store <dir>; without it the log '
      + 'lives for the length of the run)');
  }
  for (const svc of services) {
    add('effects', svc.name, STATUS.RUNTIME_CHECKED, 'interpreter',
      `service method calls execute in the interpreter; the native backend refuses 'service' by name`);
    if (svc.capabilities.length > 0) {
      // The obligation is discharged by the checker, not by hope: every call
      // site is refused unless the enclosing body holds the capability, and
      // the interpreter repeats the refusal if the checker was skipped.
      add('capability_gating', svc.name, checked ? STATUS.STATICALLY_CHECKED : STATUS.UNCHECKED,
        'checker',
        `callers must hold [${svc.capabilities.join(', ')}]; every call site is checked and the runtime refuses a bypass`);
    } else {
      add('capability_gating', svc.name, STATUS.REGISTERED, 'none',
        'declares no required capabilities: calls are ungated, and this record says so');
    }
  }
  for (const d of inert) {
    add('declared_semantics', `${d.kind}:${d.name ?? '?'}`, STATUS.REGISTERED, 'none',
      'parsed and registered but not enforced by either engine (ESIR v0.2 S2)');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Count the discharge records by verdict. */
function summarizeProofs(records) {
  const out = { proved: 0, refuted: 0, open: 0, total: 0 };
  for (const r of records) {
    if (!r) continue;
    out.total += 1;
    if (Object.hasOwn(out, r.status)) out[r.status] += 1;
  }
  return out;
}

export function serializeEsir(ir) {
  return JSON.stringify(ir, null, 2);
}

/** Human-readable summary for `eigenstate esir` / `eigenstate check`. */
export function describeEsir(ir) {
  const lines = [];
  const m = ir.module;
  lines.push(`ESIR v${ir.esir} session${ir.source ? ` — ${ir.source}` : ''}${ir.checked ? '' : ' (unchecked)'}`);
  lines.push(`  module: ${m.records.length} record(s), ${m.spaces.length} space(s), ` +
    `${m.profiles.length} profile(s), ${m.transforms.length} transform(s), ` +
    `${m.services.length} service(s), ${m.constraints.length} constraint(s), ` +
    `${m.searches.length} search(es)` +
    (m.quantities.length ? `, ${m.quantities.length} quantit${m.quantities.length === 1 ? 'y' : 'ies'}` : '') +
    (m.laws.length ? `, ${m.laws.length} law(s)` : '') +
    (m.contracts.length ? `, ${m.contracts.length} contract(s)` : ''));
  const withEffects = m.transforms.filter((t) => (t.effectsClosure || t.effects).length > 0);
  if (withEffects.length) {
    lines.push('  effects: ' + withEffects.map((t) => `${t.name}(${(t.effectsClosure || t.effects).join(',')})`).join(', '));
  }
  // Declared effect sets (§1.38). Printed only when a program declares one, so
  // no existing program's summary changes.
  const declared = m.transforms.filter((t) => t.declaredEffects);
  if (declared.length) {
    lines.push('  declared: ' + declared.map((t) => `${t.name} ! {${t.declaredEffects.join(',')}}`).join(', '));
  }
  const loudMethods = [];
  for (const svc of m.services) {
    for (const method of svc.methods || []) {
      if ((method.effects || []).length) loudMethods.push(`${svc.name}.${method.name}(${method.effects.join(',')})`);
    }
  }
  if (loudMethods.length) lines.push(`  service effects: ${loudMethods.join(', ')}`);
  const memo = m.transforms.filter((t) => t.memoized).map((t) => t.name);
  if (memo.length) lines.push(`  memoized (purity checked): ${memo.join(', ')}`);
  if (ir.dependencies.length) {
    lines.push(`  dependencies: ${ir.dependencies.map((d) => `${d.from}→${d.to}`).join(', ')}`);
  }
  for (const s of m.searches) {
    lines.push(`  search '${s.space}' [${s.mode}]: constraints [${s.constraints.join(', ')}] ` +
      `objectives [${s.objectives.map((o) => `${o.direction} ${o.name} (${o.unit}, calibration ${o.calibration}${o.measuredOn ? `, measured_on "${o.measuredOn}", samples ${o.samples}, uncertainty ${o.uncertainty}` : ''})`).join('; ')}]`);
    const budget = s.strategy === 'subsample' ? ` (${s.sampleBudget} points)`
      : s.strategy === 'certify' ? ` (tolerance ${s.tolerance})` : '';
    lines.push(`    guarantee: ${s.guarantee} via ${s.strategy}${budget}`);
    // Which pass each constraint gets, answered from the program rather than
    // from a run (docs/ESIR-v0.2.md §1.48, §1.50). Printed only when a certified
    // search has constraints, so no other program's summary gains a line.
    if (s.strategy === 'certify' && s.narrowing && s.narrowing.length > 0) {
      lines.push(`    narrowing: ${s.narrowing.map((n) => `${n.constraint}(${n.method})`).join(', ')}`);
    }
  }
  const byStatus = new Map();
  for (const o of ir.obligations) byStatus.set(o.status, (byStatus.get(o.status) || 0) + 1);
  lines.push('  obligations: ' + [...byStatus.entries()].map(([k, v]) => `${v} ${k}`).join(', '));
  if (m.proofs && m.proofs.total > 0) {
    const parts = [];
    if (m.proofs.proved) parts.push(`${m.proofs.proved} proved`);
    if (m.proofs.refuted) parts.push(`${m.proofs.refuted} refuted`);
    if (m.proofs.open) parts.push(`${m.proofs.open} open`);
    lines.push(`  proofs: ${parts.join(', ')} (src/discharge.mjs; the runtime check stays)`);
  }
  const refused = ir.support.native.refused;
  lines.push(refused.length
    ? `  native backend: refuses by name — ${refused.join(', ')}`
    : '  native backend: lowers this program entirely');
  if (m.inert.length) {
    lines.push('  registered but unenforced: ' + m.inert.map((i) => `${i.kind} ${i.name ?? ''}`.trim()).join(', '));
  }
  return lines.join('\n');
}
