// Eigenstate — offline guide
//
// The reason this exists: an AI coding agent (or a person with no network)
// should not have to grep three normative documents to find out what the
// language accepts, what the backend refuses, and what it may never claim.
// Every topic here is short, points at the normative document for detail, and
// is printed by `eigenstate guide <topic>`.
//
// Honesty rule for this file: a topic may summarise a guarantee, but it may
// not add one. When a statement here disagrees with SYNTAX-v0.2.md or
// ESIR-v0.2.md, those documents win and this file is a bug.

const TOPICS = {
  start: {
    title: 'Start here',
    body: `# Start here

Eigenstate is a language whose program is a *declared design space*. You write
what must be true (constraints), what may vary (a space), and what to optimise;
the engine searches the space and returns admissible configurations with
evidence.

The \`.es\` extension has exactly one grammar in this checkout: the general
language (v0.2) — this CLI (run/check/solve/compile/esir/lineage). The
line-oriented v0.1 orbit-lab dialect was removed in the 2026-12-30 cleanup
(git history); this CLI refuses v0.1 files by name.

The loop you will live in:

  node bin/eigenstate.mjs check examples/orbital_design.es --json
  node bin/eigenstate.mjs solve examples/orbital_design.es
  node bin/eigenstate.mjs compile examples/orbital_design.es --out /tmp/app && /tmp/app

Before you change the compiler, run the fast suite:

  npm run test:fast     # checker, units, lineage, IR, certified search (~2 s)
  npm test              # everything, including native parity (~45 s)

Topics: syntax · types · units · space · strategies · capabilities · memo ·
native · diagnostics · workflow · claims`,
  },

  workflow: {
    title: 'The agent loop',
    body: `# The agent loop

1. Read the signature of what you are touching before editing.
2. \`node bin/eigenstate.mjs check <file> --json\` — parse, type, dimension and
   capability errors come back as records with a stable \`code\`, a \`line\`, and
   a \`fix\` when the message already contains one.
3. \`node bin/eigenstate.mjs esir <file>\` — what the program means: transforms,
   dependency edges, effects, obligations, declaration statuses.
4. \`node bin/eigenstate.mjs compile <file> --support\` — would the native backend
   lower this? Answered from the IR, no Rust toolchain needed.
5. \`npm run test:fast\` while iterating; \`npm test\` before you claim anything.

Rules that save you a wasted turn:

  * A construct the checker accepts may still be refused by the native backend.
    \`check --json\` reports \`native.lowers\` and the refused names.
  * \`registered\` is not \`checked\`. A \`capability\` declaration is parsed and
    recorded (its *name* still gates calls; its grants are not enforced). The
    exceptions have all left that row: \`quantity\` is checked as a type alias, a
    \`budget\` is counted by both engines with one sentence when crossed, a
    \`law\`'s invariant is evaluated per configuration by both engines, a
    \`contract\`'s requires/ensures are checked at every call and return, a
    \`store\` keeps one chain both engines write, and a \`scope\` runs its body
    with the grant it names as its authority (the checker refuses a gated call
    the grant does not cover). Neither a law nor a contract is *proved*, and the
    IR keeps a \`proof\` obligation open to say so.
  * Do not add syntax to satisfy an example. Add a test that fails without the
    change, then make it pass, then update the normative document that owns the
    behaviour.
  * Native parity is the invariant: the same program must produce the same
    numbers and the same evidence JSON in the interpreter and the compiled
    binary. If it does not, that is the bug, not a tolerance to widen.`,
  },

  syntax: {
    title: 'Surface syntax (v0.2)',
    body: `# Surface syntax (v0.2 summary)

Declarations: space · constraint · eigenstate · record · profile · cost ·
fn / task · service · capability · quantity (a checked dimension alias) ·
store (a chained log both engines keep, in the same file) · budget (a program-wide bound on
configurations both engines count) · law (a named predicate both engines
evaluate for every configuration a search visits) · and contract (requires/
ensures on one named function, checked at every call and return).

\`@derive Memo\` prefixes a function.

A contract postcondition and a law invariant also get a static attempt: over
branched arithmetic bodies and declared boxes (loops and calls stay
\`open\` by name), \`check\` says \`proved\` (for every
input, in the arithmetic the binary runs) or \`refuted\` (for every input, so the
clause can never hold) or \`open\` with the reason. Proved clauses keep their
runtime check; nothing here is machine-checked.

A search is a declaration, not a statement: \`fn go() { eigenstate { ... } }\` is
refused (no engine runs a search statement, and it has no value an expression
could read), so the search goes at top level.

Statements: let (optionally annotated) · assignment · path assignment —
\`x = e\`, \`a[i] = e\`, \`r.f = e\`, \`cs[i].f = e\`, \`m[i][j] = e\` (every
index is evaluated before the value, and a write into a copy stays in the copy) ·
if/else · while · for x in lo..hi (inclusive) · return · print · expression
statements, plus admit/refuse (lowered in every engine: an admission binds and
charges one bit, a refusal evaluates and binds nothing), replay (lowered),
race/par (lowered: a par runs every branch in source order, a race stops between
branches at the first that cannot fail — a scan, not threads), and the
record-only observe/fit/provide (the interpreter executes and records them, both
compiled backends refuse them by name, and nothing carries the record out of the
run). A fn/task signature may declare the effects its body may perform —
\`fn f(x: int) -> int ! {print}\` — checked against the body's derived set
through the call graph (an omitted effect is refused), folded into callers as an
interface, and erased by both backends.

Expressions: literals, identifiers, field access, record literals, array
literals (\`[a, b, c]\`), index reads (\`xs[i]\`), calls, unary -/!,
binary || && == != < > <= >= + - * / %. PI is a builtin constant.

Fixed arrays: type \`[T; N]\` with a literal length, elements int/real/bool/
enum/string/record/array. Read them: \`print xs\` renders \`[a, b, c]\` and
\`print p\` renders \`{ f: v, g: w }\` — the same recursion, fields in declaration
order, every leaf through the scalar printer (docs/ESIR-v0.2.md §1.27);
\`len(xs)\` is the length in the type,
folded to a constant, and \`len(s)\` counts UTF-8 bytes; \`for x in xs\` binds a
copy of one element per iteration over a snapshot of the array. Length mismatch, an empty literal, a constant out-of-range index and a
non-int index are all refused at check time; a computed out-of-range index is
the same error sentence in both engines. An array is a value: assignment,
argument passing and return copy it, deeply — a record inside an array inside a
parameter is still a copy. \`push\` and jagged arrays do not exist — the
refusals name the alternative.

Builtins: abs min max floor ceil round sqrt pow sin cos exp log print
(checker + native); len push (interpreter only).

Normative: docs/SYNTAX-v0.2.md. This summary is not a spec.`,
  },

  types: {
    title: 'Types and values',
    body: `# Types and values

int · real · bool · string · enum dimensions · record types · fixed arrays
\`[T; N]\` (int/real/bool/enum elements, literal length, value semantics) ·
named quantities (\`real<q>\` where a \`quantity\` declares one dimension and
its checked constants).
There are **no generics, no modules, no dynamic or jagged arrays** — a program
that needs them is outside the language, not a syntax problem to work around.

int -> real promotion is implicit at a real position and becomes an explicit
Cast node, so both engines agree. A literal that cannot fit i64 is refused.

Void rules are enforced: no printing a call that returns nothing, no \`let x = f()\`
where f returns nothing, and a non-void function that can complete without
returning is refused. (Printing a record is no longer a void rule — a record has
an agreed text form; printing a void call is the one thing \`print\` refuses.)

Records are cloned at call sites in the native backend; there is no aliasing
model yet, so do not rely on reference identity anywhere.`,
  },

  units: {
    title: 'Units and dimensions',
    body: `# Units and dimensions

A dimension says what a number *is*; a unit says what it is written in.
\`real<km>\` and \`real<m>\` are both dimension L and are never silently
interchanged.

Where a type declares a unit — a let annotation, an argument, a return, a
record field, a space bound, either side of a comparison — the checker inserts
exactly one multiplication by a compile-time constant (an explicit Convert
node). Both engines and the certified search's intervals execute that same
constant.

Where no type declares it — \`+\` and \`-\` — the program is refused:

  cannot combine real<km> and real<m> — same dimension, different units;
  convert one of them first, e.g. 'let b_in_km: real<km> = b'

A unit whose factor is unknown is refused rather than treated as 1. A
conversion into an int target is refused because it would truncate. Offset
units (degC) do not exist. There is no conversion *function* to call: a
conversion exists only where a type declares one.

Normative: docs/SYNTAX-v0.2.md §3, docs/ESIR-v0.2.md §1.14.`,
  },

  space: {
    title: 'Design spaces and searches',
    body: `# Design spaces and searches

space name {
    kind: enum { a, b }
    steps: int in [100, 4000]
    x: real in [0.5, 4.0]
    flag: bool
}

Bounds must be compile-time constants and finite; an empty range is refused.
A continuous dimension is sampled on the declared resolution grid
(default 16, i.e. 17 points inclusive), identically in both engines.

constraint name { <predicate over cfg.<field> and profile.<field>> }

eigenstate {
    space orbital
    profile workstation
    subject to [c1, c2]
    cost work_model
    minimize f(cfg.solver, cfg.steps) as work
    mode one            // all | one | pareto
    limit 1
    evidence full
}

A search names its algorithm with \`strategy grid\` (default),
\`strategy subsample 64\`, or \`strategy certify <tolerance> [budget]\`, and the
guarantee follows from the name. \`mode one\` with two objectives is a checker
error; \`mode pareto\` is how you keep a trade-off instead of collapsing it.
Objectives must be finite: a NaN or infinite objective is refused.

Two reuse mechanisms are on by default, and both report counters rather than
claiming a speedup. Constraint reuse (\`reuse\` in the record) skips a whole
predicate whose configuration reads are unchanged. Node-level memoization
(\`nodeReuse\`) reuses a pure scalar *subexpression*: one whose configuration
reads are a subset of the space's, or the same expression named twice in one
search. The measured result matters for what to expect: across seventeen
workloads the median reduction is 1.00x, because a real cost model reads every
design variable, so its subterms differ in every configuration. The reuse that
shows up in real programs is mostly *within* one configuration — the Pareto
example's two objectives share a term and drop 183,967 nodes to 107,519.
\`--no-node-memo\` turns it off; \`compile\` refuses that flag, because a
compiled search evaluates each node once by construction.`,
  },

  strategies: {
    title: 'Strategies and what they guarantee',
    body: `# Strategies and what they guarantee

  grid                  evaluates every enumerated point
                        guarantee: optimal_over_sampled_points
  subsample k           evaluates k seeded points, without materialising the
                        space (positions are decoded)
                        guarantee: best_of_k_sampled_points
  budget work = 64      a program-wide cap on configurations evaluated (both
                        engines count; crossing it stops the run with one
                        sentence). Refused beside certify, which counts boxes.

  contract positive for step {
    requires x >= 0.0
    ensures result >= x
  }
                        requires/ensures on the function named by 'for';
                        both engines check the clause at every call and on
                        every returned value. Never proved.

  law margin { invariant { cfg.x <= 2.0 * cfg.y } }
                        a named predicate: a search that lists it in
                        subject to [margin] only returns configurations where
                        it holds, in both engines. Never proved.

  certify <tol> [budget] interval branch and bound over the whole space
                        guarantee: certified_optimal_within_tolerance, or an
                        honest certified_gap when the budget runs out.
                        The gap bounds every point in the space, not only the
                        boxes the search kept (docs/ESIR-v0.2.md \u00a71.55)

Total, considered and admissible are reported separately, so "how big is the
space" and "how much did we look at" are never the same number.

The native backend emits all three strategies, \`certify\` included: the emitted
binary runs the same best-first box search over the same outward-rounded
enclosures, and reports the same gap, box counts and claim sentence
(\`tests/certified_parity.test.mjs\` compares the two certificates field by
field). What it still refuses — by name, with the reason, from the IR and before
any toolchain — is the part of a proof it cannot carry: a discrete dimension
(there is no variant set in the emitted enclosure), a second objective, a user
function inside the objective, and a builtin outside the enclosure set.

Constraints narrow a box before anything is sampled in it. A separate HC4-style
pass first revises arithmetic comparison predicates over numeric configuration
variables, constants, unary minus, +, -, *, /, and squares; unsupported boolean,
profile, and builtin forms stay on the forward path. A forward box-consistency
pass then bisects each dimension and drops a half whose constraints are
definitely false (up to six halvings per dimension). The report counts bisection
halvings as \`narrowed\` and inverse coordinate tightenings as \`revised\`,
separately from \`pruned_infeasible\`. Both passes run in the interpreter and the
emitted Rust backend with the same round order, and the record's \`narrowing\` list
names the pass each constraint gets (\`inverse_rules\` or \`bisection_only\`). The
human report prints that list too, so a constraint that narrows only by bisection
is visible without reading JSON.

The C backend certifies the same fragment: the same enclosures, the same fdlibm
endpoints, the same \`exp\`/\`log\`/\`sin\`/\`cos\` rules (docs/ESIR-v0.2.md
\§1.42, compared interval by interval against \`src/interval.mjs\`), and since
\§1.43 the same constraint narrowing — the HC4 inverse pass over the node table
both compiled backends share, then the bisection, so a constrained search visits
the same boxes in the same order. A profile read inside a certified search
encloses a point in every engine, because a profile is a compile-time constant
record (\§1.44) — so the C backend refuses nothing about \`certify\` that the
native backend does not.

The enclosures cover + - * / sqrt pow exp log sin cos; floor and ceil are step
functions with no interval image that is not the whole line, so a certified
search refuses a program that needs them.`,
  },

  capabilities: {
    title: 'Authority: capability and requires',
    body: `# Authority: capability and requires

  capability net { connect(url) }
  service db requires [net] { fn get(k: int) -> int { return k } }
  fn audited(k: int) requires [net] -> int { return k * 2 }

The program's authority is the set of capabilities it declares. A \`requires\`
list on a function *narrows* what its body holds and states what a caller must
already have; \`requires []\` holds nothing, so authority cannot be manufactured
by a call.

A gated call from a body that does not hold the capability is refused, with
the fix in the message. Declared grants inside a \`capability\` block are
recorded, never enforced. A \`store\` is enforced by both engines — the same chain
rule, the same file, the same sentences (\`docs/SYNTAX-v0.2.md\` §4.10) — with
\`--store <dir>\` for durability. A
\`scope\` block runs, and its grant is the authority its body has. The
interpreter executes the body with a service registry narrowed to the grant,
and the checker refuses a gated call from inside the body that the grant does
not cover — the body is statically checked, not merely registered. Authority
narrows, never widens: a scope cannot grant what the program does not declare,
and a scope with no \`capability\` clause holds *nothing* (a \`fn\` with no
\`requires\` inherits its caller's authority; a scope does not).
Delegation by value and revocation are not implemented, and are named as absent
in \`docs/ESIR-v0.2.md\` §3. Every engine runs a scope body: the interpreter in
source order before \`main\`, both compiled backends as one emitted function per
scope called in that order (\`docs/ESIR-v0.2.md\` §1.40), and a runtime failure
inside a body is exit 1 with nothing after it.`,
  },

  memo: {
    title: '@derive Memo',
    body: `# @derive Memo

\`@derive Memo\` memoizes a *pure* function. The checker refuses it on a function
that prints, calls an impure function, or otherwise depends on more than its
arguments.

Hits and misses are printed as evidence by both engines, and the counts must
agree (tests/differential.test.mjs asserts that). On the orbital example the
search performs 18 propagator executions instead of 120, with identical
results.

Memoization reuses pure results; it does not change what is computed. If a
memoized result ever differed from the unmemoized one, that is a bug in the
pure-function analysis, not a numerical tolerance.`,
  },

  native: {
    title: 'The native backend',
    body: `# The native backend

\`compile\` lowers a checked program to Rust and compiles it with rustc (system
rustc, or the @rustbin toolchain installed by npm). The backend reads the IR,
not the AST.

Lowers: fn/task (int, real, bool, string, enum, record), let/assign/if/while/
for ranges, arithmetic with checker-inserted promotions, unit conversions,
records and field access, print, \`admit\`/\`refuse\` (the same one-bit charge,
reported in the same erasure document), @derive Memo, \`store\` with \`replay\`
(the same chained log, and the same sentences, as the interpreter), and the
whole design-space core (space structs, samplers, constraint predicates,
objective, mode reduction, JSON evidence).

Every search record carries \`lineage\`: the digest the result is keyed under and
every declaration that digest folds in. The compiler bakes it in, because it is a
property of the source — so the binary answers "what is this number a function
of" without a digest implementation of its own, and the block matches the
interpreter's byte for byte.

Refused by name, never silently dropped: observe, fit, provide, len, push,
non-range for iterables, and the certified-search subset above (a discrete
dimension, a second objective, an unenclosable expression).

A \`service\` lowers: each method is emitted once under a mangled name and a call
is a direct call, so nothing about it is a runtime object. The capability gate is
the checker's, decided at the call site before either engine runs
(\`docs/ESIR-v0.2.md\` §1.39).

A \`scope\` lowers too: one emitted function per body, called before the user's
\`main\` in source order, so a body's bindings stay its own (§1.40).
Fixed arrays (\`[T; N]\`, \`xs[i]\`, \`xs[i] = v\`) do lower, with any element
type both engines store: int, real, bool, string, an enum variant, a record, or
another array. Copying a record, a string or an array is a value copy in all
three engines.

Ask before you write: \`compile <file> --support\` (add --json) answers "would
this lower, and what would be refused" from the IR, with no Rust toolchain. Pass
\`--backend c\` to ask the second backend instead.

Two backends exist. Rust lowers the most (spaces, constraints, profiles, records,
functions, tasks, services, arrays, budgets, contracts, stores and all three
strategies). C lowers the grid path — spaces, constraints, laws, profiles,
services, \`grid\` with \`all\`/\`one\`/\`pareto\` and a limit — and refuses the rest
by name; it exists to
test the claim that ESIR is sufficient, and \`tests/backend_conformance.test.mjs\`
runs one table of obligations against both.`,
  },

  diagnostics: {
    title: 'Diagnostics and exit codes',
    body: `# Diagnostics and exit codes

\`check --json\` returns:

  { tool, version, esir, file, ok, exit,
    diagnostics: [{ severity, code, category, message, fix, line, declaration }],
    declarations: [{ kind, name, status, line }],
    obligations: { <status>: count },
    proofs: { summary: { proved, refuted, open, total },
              records: [{ kind, name, subject, status, method, domain, rule, reason }] },
    native: { backend, lowers, refused: [...], inert: [...] } | null,
    summary: { declarations, transforms, dependencies } }

Codes (docs/DIAGNOSTICS.md is normative):

  ES0100  parse failure                    ES0201  unbound identifier
  ES0202  unknown declaration              ES0203  declaration used as a value
  ES0204  wrong argument count             ES0205  duplicate/missing name or field
  ES0301  type error                       ES0302  dimension mismatch
  ES0303  same dimension, different units   ES0304  unknown unit factor
  ES0305  conversion into an int truncates ES0306  array length/type/index
  ES0307  quantity declaration             ES0401  design-space constant invalid
  ES0402  strategy or mode unusable        ES0403  budget invalid or nothing to bound
  ES0404  law has nothing to check         ES0405  contract names no function
  ES0406  clause false for the whole domain (warning, not an error)
  ES0407  store record holds a real (only int, bool, string encode)
  ES0501  @derive Memo on an impure fn     ES0502  capability required, not held
  ES0601  no engine executes it            ES0701  reserved eig_ prefix
  ES0900  other

Example: real<km> + real<m> is ES0303 with the fix
'let b_in_km: real<km> = b'; real<km> + real<s> is ES0302, because no unit
conversion can repair it.

\`line\` is the enclosing declaration or statement: the AST carries those lines,
not per-expression spans. \`fix\` is present only when the message already names
an action; it is never invented.

Exit codes: 0 success · 1 any error (parse, check, runtime refusal, non-finite
objective, cache that will not parse).`,
  },

  claims: {
    title: 'What may never be claimed',
    body: `# What may never be claimed

This repository's value is that its claims are indexed by evidence. Do not
write, in a README, comment, commit message or report:

  * a speedup that was not measured on named hardware with a recorded method;
  * "optimal" for a sampled search (say which strategy and which guarantee);
  * a calibrated cost model where nothing was measured — every cost model
    carries \`calibration\`, and "none" is a claim of honesty;
  * an energy figure the counter did not produce. Joules come from a measured
    counter delta minus a measured idle baseline (\`measure --energy\`); a
    delta of zero is \`below_counter_resolution\` and prints no joules, a
    \`hwmon\` power sensor is not an energy counter, and no readable counter is
    a refusal listing the paths probed — never an estimate. \`minimize
    energy\` stays refused (\`ES0409\`): energy is measured per run, and a
    search has no counter reading for the configurations it never executed;
  * a runtime observation as a proof (constraint outcomes are
    \`constraint_results\`, not \`proofs\`);
  * a \`budget\` described as a timeout, a deadline or a partial answer — it is a
    bound the author states on configurations evaluated, and crossing it is an
    error in both engines, never a truncated result;
  * a \`contract\` or a \`law\` called proved. A contract's clauses are checked
    at run time on the arguments and results that occur — an assertion layer,
    not a prover — and a law's invariant is evaluated per configuration, so a
    true result says nothing about configurations the search never visited.
    Both keep a \`proof\` obligation open in the IR. Do not describe
    \`contract\` as static verification, and note that \`fit\` (a search over law
    forms) does not exist;
  * a discovery that was inside the candidate generator the author wrote;
  * "two engines agree" as "the answer is right". Agreement is a claim about the
    engines, and it holds exactly as well when both are wrong: three backends
    carried the same pruning bug until §1.55, and every parity assertion in
    \`tests/certified_parity.test.mjs\` and \`tests/certify_c.test.mjs\` passed on
    it. Rightness needs an answer computed some other way — a closed form, a
    vertex enumeration, a dense grid — which is what \`tests/known_optima.test.mjs\`
    and the \`certify_truth\` fuzz shape are for. Say which of the two a test is;
  * open-endedness from a finite run;
  * binary-size superiority across unequal functionality or linkage;
  * "orders of magnitude better than Rust/Rattle/Blood" without a Crucible
    result covering execution, footprint, compilation, correctness and effort.

When you fix a bug found by a differential test, add the seed or the shape to
the generator so it cannot come back.`,
  },
};

export const GUIDE_TOPICS = Object.freeze(Object.keys(TOPICS));

export function guideIndex() {
  return GUIDE_TOPICS.map((name) => ({ name, title: TOPICS[name].title }));
}

export function guide(name) {
  const topic = TOPICS[name];
  if (!topic) return null;
  return { name, ...topic };
}

export function guideNames() {
  return [...GUIDE_TOPICS];
}
