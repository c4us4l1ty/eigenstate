# Eigenstate Architecture v1 — specification

**Status:** proposal · **Date:** 2026-12-29 · **Scope:** the direction of the
general-language track (v0.2 and forward). This document changes no v0.2
semantics; it decides what v1 *is*, what is kept, what is replaced, what is
introduced, and what is deferred. Where it disagrees with an earlier brief,
the disagreement is named in §2 rather than silently dropped.

**How to read the verdicts:**

| Verdict | Meaning |
|---|---|
| **Retain** | Exists, is tested, is load-bearing. Do not redesign; extend only under its own gate. |
| **Replace** | Exists but is the wrong shape for v1. The replacement is specified here. |
| **Introduce** | Does not exist. Ordered, each with the pass that consumes it and the test that proves it. |
| **Defer** | Wanted, but gated behind a named trigger. Deferring is a decision, not an oversight. |

---

## 0. Thesis, sharpened

> **EIGENSTATE — Computation without fixed representations.**
> *A computational substrate in which meaning, laws, resources, evidence and
> execution are unified. Programs are not merely instructions to be executed;
> they are computational structures that can be analyzed, realized, measured,
> transformed and improved. The objective is not simply to make existing
> computation faster — it is to expand the boundary of what can be practically
> computed.* (the brief's central thesis, verbatim)

> **Eigenstate is a computational substrate in which a program is a checked
> semantics plus a search over the realizations that preserve it, and every
> result carries the lineage and the guarantee under which it was produced.**
> (that thesis, sharpened into two testable clauses)

Two clauses do the work, and they are what distinguish this from "a language
with an optimizer":

1. **Checked semantics is the invariant; realizations are the variable.**
   A search may vary algorithms, layouts, precision, sampling, and scheduling
   only inside a space the author declared, and nothing in that space may
   change the semantics digest. Crossing a semantics boundary (a *different
   representation*) is a different operation and requires a witness (§8 I4).
2. **Every claim is indexed by its evidence class.** A sampled optimum is not
   an optimum; a runtime observation is not a proof; an uncalibrated count is
   not a measurement; a `registered` declaration is not an enforced one.

## 1. What exists today (verified, not paraphrased)

Measured on this checkout (re-run 2026-12-29): `npm test` → **500/500
pass** (274 before the budget, law and contract suites and their examples; 317
when this specification was first written — the count moves with the suites, and
README.md is kept in step);
`node bench/crucible_orbital.mjs` → **PASS** with memo parity; native compile +
run of `examples/orbital_design.es` produces evidence identical to the
interpreter's.

| Mechanism | Where | Evidence |
|---|---|---|
| Dimensional types + one `Convert` node per declared conversion | `src/units.mjs`, `src/check.mjs`, `tests/units.test.mjs` | sum of `km`+`m` refused with the fix; converted value bit-identical in both engines |
| ESIR: structure, effects, obligations, support contract, expressions/statements | `src/esir.mjs`, `src/esir-expr.mjs` | compile-from-IR with the AST emptied yields byte-identical Rust |
| Fixed arrays `[T; N]` in the IR and both engines | `src/check.mjs`, `src/esir-expr.mjs`, `src/codegen/rust.mjs`, `tests/arrays.test.mjs` | literal length and element type checked; constant out-of-range index refused; dynamic out-of-range panic and interpreter error share one sentence; value semantics identical (copy on bind, call, return), including elements that are records, strings or nested arrays (slice 2, 2026-12-31: an element type is any value type both engines store) |
| `quantity` as a checked dimension alias + checked constants | `src/check.mjs`, `src/esir.mjs`, `tests/quantities.test.mjs` | unknown/dimensionless unit, a fact of the wrong dimension or without a unit refused (`ES0304`/`ES0307`/`ES0302`); `real<q>` converts like `real<unit>`; `check --json` reports `statically_checked`; the constant is a literal in the generated Rust |
| `budget` as a bound both engines count | `src/budget.mjs`, `src/solver.mjs`, `src/codegen/rust.mjs`, `tests/budgets.test.mjs` | limit == work passes; one past it stops the run with the same sentence in the interpreter and the binary; the count is program-wide across searches; `certify` beside a budget is refused |
| `contract` as requires/ensures checked at the function | `src/contract.mjs`, `src/runtime.mjs`, `src/codegen/rust.mjs`, `tests/contracts.test.mjs` | a false `requires` stops the run before the body runs and a false `ensures` stops it after, with the same sentence in the interpreter and the binary; the check follows the callee, not the call site; clauses are typed against the function's parameters (`ES0201`/`ES0302`); `check --json` reports `runtime_checked` with `precondition`/`postcondition` obligations discharged by `both_engines` and a `proof` obligation that stays `registered` |
| `law` as a named predicate both engines evaluate | `src/parser.mjs`, `src/check.mjs`, `src/esir.mjs`, `tests/laws.test.mjs` | the invariant decides which configurations can be returned (17→9 admissible); both engines agree on the configuration and the `constraint_results` record; `check --json` reports `runtime_checked` with a `law_invariant` obligation discharged by `both_engines` and a `proof` obligation that stays `registered`; an unnamed law, an equation form and a two-state invariant are refused (`ES0404`) |
| Status lattice per declaration | `src/check.mjs`, ESIR status map | `statically_checked` / `runtime_checked` / `registered` printed by `check` |
| Design-space search: `grid`, `subsample k`, `certify tol` | `src/solver.mjs`, `src/certify.mjs`, `src/interval.mjs` | guarantee derived from strategy; `certify` reports a proven or honest gap |
| Pareto, profiles, cost models with `calibration` | `src/solver.mjs`, `examples/pareto_thermal.es` | 17-point front; `calibration: "none"` emitted |
| Content digests + exact-equality cache | `src/lineage.mjs`, `src/cache.mjs` | miss names what changed ("resolution changed (16 → 8)") |
| `@derive Memo`, purity-checked, both engines | `src/check.mjs`, `src/codegen/rust.mjs` | 117 → 18 propagator executions in the recorded Crucible run; hit/miss parity |
| Capability gating that is checked | `src/check.mjs`, `tests/checker.test.mjs` | gated call without the capability refused; `scope` narrows authority and runs |
| Differential + fuzz harness | `tests/generator.mjs`, `tests/differential.test.mjs` | 14 program shapes (arrays included), 200 seeds, 0 divergences |
| Native backend via rustc 1.88 (`@rustbin`) | `src/codegen/rust.mjs`, `src/codegen/native.mjs` | 3,816,872-byte default binary in the recorded Crucible run; `opt-level=2`, `debuginfo=0`, no strip, no LTO |

What does **not** exist, and must not be described as existing: an independent
machine-code backend; printing of arrays, `for`-over-array, `len`/`push`,
dynamic or jagged arrays, generics, modules, or a standard library;
threads (there is none: `race`/`par` are a deterministic scan and a sequence in
every engine, §1.36 below and docs/ESIR-v0.2.md §1.36, and they are statements,
not a scheduler); capability grants, delegation
by value or revocation (`scope` narrows what a body may call and the interpreter
runs it, but a grant is not a value and cannot be handed on); candidate
promotion or rollback; branch-and-bound outside the interpreter; calibrated
energy or time cost models; proof discharge. `quantity`, `budget`, `law`,
`contract` and `store` are enforced — a checked type alias, a counted
configuration bound, an invariant both engines evaluate, requires/ensures checked
at the function, and a chained log both engines keep.

---

## 2. Corrections to the brief

**Accepted as correct and adopted:**

- **Binary size is not computational efficiency.** Representation and
  deployment overhead ≠ physical work. §12 defines four sizes and forbids
  comparing across definitions.
- **Landauer is an erasure bound**, not a universal bound on computation.
  Reversibility can avoid that erasure cost while paying other costs. The
  language contribution is *accounting and a trade-off dimension*, not a
  speedup claim (already the posture of `docs/RESEARCH-LANDAUER.md`, `src/thermo.mjs`).
- **Three ambitions are not one ambition** — performance, expressiveness,
  emergence. They get three evidence regimes (§3) and may never borrow each
  other's evidence.
- **Pay for intelligence at construction time**, not per execution. This is
  already how the design is shaped (search at build/solve time, specialised
  code in the binary) and is strengthened in §10.
- **`C = f(T, M, E, B, I, V, P)` as a Pareto frontier**, never a collapsed
  score. `src/thermo.mjs` and the Crucible already report axes separately.
- **No universal efficient solver; no perfect simulator.** Reframed in §3 and
  §16 as *structure discovery and explicit fidelity*, which is defensible.
- **Keep the semantic work; do not restart the syntax.** Agreed, and §6 lists
  exactly what is retained.

**Amended (adopted with a sharper form):**

- *"Semantic State Graph"* → **an artifact, never a runtime interpreter.** The
  graph is built at check time, serialised, digested, and consumed by passes.
  It is not traversed to execute a program (§10). A persistent graph in the
  hot path is how a substrate becomes a slow interpreter with extra steps.
- *"Five edge kinds (data, causal, proof, resource, temporal)"* → **an edge
  kind may only be added when a pass consumes it and a test fails without
  it.** Today `data` has a consumer (lineage, backend). `causal` gets one with
  I2, `proof` with I1/I3, `resource` with I5. `temporal` has no consumer and
  is deferred (§9); adding it now would be a drawing.
- *"Epistemic types"* → **adopted only with a propagation rule and a
  decision rule** (§8 I6). A nominal `Knowledge<T>` enum with no arithmetic
  semantics is decoration, and comparing two uncertain values without a
  declared decision procedure is a way to launder uncertainty into a boolean.
- *"Equality saturation"* → **adopted restricted by a declared numeric
  contract** (§8 I3). This is the brief's most serious technical gap: under
  IEEE-754 binary64, `a*(b+c) ≠ a*b+a*c` in general, so an e-graph that
  reassociates silently breaks the parity property the repo currently
  guarantees bit-for-bit. Rewrites are admissible only under a declared
  contract: `exact` (bit-identical; integer identities and float identities
  that are provably safe) or `tolerance ε` (approximation whose error is
  enclosed by interval arithmetic over the declared domain).
- *"Representation Evolution (`R` as a search variable)"* → **split into two
  operations with different obligations.** Inside a space, varying the
  algorithm is *realization search* and cannot change semantics. Changing the
  representation crosses a semantics boundary and requires an **equivalence
  or refinement witness** (§8 I4). The brief's `Semantics(R,A) ⊨ P` is right in
  spirit and too weak as stated: a witness must be recorded, not asserted.
- *"Turn v1 into eleven modules"* → **one package, five layers, enforced
  import direction** (§5). Eleven repositories now is how the project stalls.

**Rejected:**

- *A KiB binary as a general-purpose target.* It is a target for declared
  workload classes. §12 sets a measured budget per class and forbids trading
  execution time for bytes.
- *An independent machine-code backend as a first pillar.* It is the largest
  single capital cost in the project and it does not change what is
  expressible. The ordering is: semantics + support matrix → footprint
  measurement → backend interface → independent backend (§15).
- *Adding surface before enforcement.* The brief's own rule — do not grow
  syntax past enforcement — becomes a policy with teeth: `registered` is a
  **one-version probation status**, not a resting place (§7).

---

## 3. Three ambitions, three evidence regimes

| Regime | Claim shape | Evidence that counts | Evidence that does not |
|---|---|---|---|
| **A. Performance** | "on workload W, target H, build B, Eigenstate is G_T / G_M / G_E / G_B relative to baseline" | Crucible run: machine, versions, median of N, identical semantics and data | microbenchmarks, operation counts presented as time, unstripped binary sizes |
| **B. Expressiveness** | "construct C makes class K expressible; programs P1..Pn use it; here is what they could not do before" | working programs, checker guarantees, differential/parity tests | syntactic novelty, feature counts, lines of language |
| **C. Emergence** | "system S produced structure X that was not in the declared generator; here is the lineage and the admission record" | promotion record, novelty measure, fixed resource and evaluation rules | finite runs described as open-ended, fitness curves without a novelty measure |

**Separation rule (hard):** a claim in regime B or C may not cite regime A
evidence, and vice versa. The sentence "it is faster, therefore it enables
new kinds of programs" is banned in this repository's documentation.

Targets, restated so they are testable and honestly bounded:

- **Universal practical solver** → *the set of problem classes for which the
  system finds an admissible realization grows, and every result states its
  guarantee.* No claim of arbitrary efficient solution (no-free-lunch,
  undecidability).
- **Perfect reality simulator** → *a simulation is a tuple (laws, initial and
  boundary conditions, approximation, ε) and the language makes each part
  explicit.* No claim of simulating nature.
- **Open-ended evolution** → *the substrate provides heredity (digests),
  variation (declared or generated operators), selection (admission), and
  isolation (capabilities) with fixed resource accounting.* No claim that
  open-endedness emerges.

---

## 4. The semantic foundation

### 4.1 The artifact

`ESIR v1` is a **canonical, versioned, serialisable graph** produced from the
checked AST and consumed by every pass and backend. It is the only
inter-package contract. It carries, per node: kind, name, type (with dimension
and unit), effects, capability requirements, obligations, status, and a
content digest.

Two properties are non-negotiable, and both already have partial enforcement:

- **Totality (S2):** every construct either lowers to an IR node or is
  refused by name. No silent drops. Today: `backendRefusals()` from
  `BACKEND_SUPPORT.refusedKinds`; extend it so that the refusal list is
  *derived from node statuses* rather than a private table.
- **Determinism:** the same checked program yields byte-identical serialised
  IR. Today: codegen snapshots pin the Rust; pin the serialised IR too.

### 4.2 Edge kinds and their consumers

| Edge | Meaning | Consumer (must exist) | Status |
|---|---|---|---|
| `data` | value required | lineage closure, backend scheduling | **exists** |
| `causal` | changing u can invalidate v | I2 incremental search, cache invalidation | introduce (§8 I2) |
| `proof` | validity of a claim rests on another | I1 obligation discharge, I3 rewrite admission | introduce (§8 I1) |
| `resource` | a computation is bounded by a declared resource | I5 cost model typing | introduce (§8 I5) |
| `temporal` | ordering / temporal validity | *none* | **defer** (§9) |

A proposed edge without a consumer is refused at review. This rule is what
keeps the graph a semantics rather than a diagram.

---

## 5. Layering inside the repository

Target dependency direction (downward only):

```
bin/                      CLI: composes, never owns semantics
  └── tools/              esir print, lineage, cache, crucible driver
backends/                 rust (bootstrap), future: cranelift / direct
  └── passes/             search, certify, incremental, saturation, promotion
core/                     checker, types, units, fold, diagnostics
  └── ir/                 esir, esir-expr, schema + digest + serializer
```

Three violations existed when this section was written; all three are
resolved (2026-12-30) and enforced by `tests/layering.test.mjs`. They are
kept here, named, so the shape of the mistake stays recognisable:

1. **Checker depends on the search engine.** `src/check.mjs` imports
   `foldConstant` from `src/solver.mjs` — which merely re-exports it from
   `src/fold.mjs`, so the checker reaches into the search engine for a
   constant folder it could import directly — and
   `certifyBlocker`/`DEFAULT_CERTIFY_BUDGET` from `src/certify.mjs`. Fix:
   extract bounds/strategy validation into `space.mjs` (below both) and let
   both the checker and the solver read it.
2. **Backend depends on the checker.** `src/codegen/rust.mjs` imports
   `assertChecked` from `src/check.mjs`. Fix: a checked-IR marker
   (`ir.checked`, digest) so the backend validates the IR, not the checker's
   module.
3. **A re-export is mistaken for ownership.** `src/solver.mjs` re-exports
   `foldConstant`, which makes the search engine look like the home of a
   utility the IR owns. Fix: delete the re-export; import `fold.mjs` directly
   everywhere.

Enforcement: a test that reads the import graph and fails on any upward edge.
**Status (2026-12-30):** enforced by `tests/layering.test.mjs` — `src/space.mjs`
owns declared-space validation below checker and solver, `src/fold.mjs` is the
sole home of `foldConstant` (the solver re-export is deleted), and the backends
validate the checked-IR marker through ESIR (`registerChecker` / `assertCheckedIr`)
instead of importing the checker.
Physical directory moves are deferred until the layers are stable; the rules
apply now, in place.

**L4 is a leaf (2026-12-31).** The ontology interface (`src/ontology.mjs`, spec in
`docs/ONTOLOGY-v0.1.md`) is imported by the CLI and by nothing else; it imports
the digest helper from `src/promotion.mjs` and nothing else, exactly as the L3
gate does. The layering test asserts both ends of that sentence, which is how "an
ontology cannot change the objective, the admissible set, the fitness ordering or
the seeds" stays a structural fact about the checkout instead of a promise: there
is no edge from any engine to the interface, so there is no path from an ontology
to a decision.

---

## 6. Retain (do not redesign)

| Kept | Why it is load-bearing for v1 |
|---|---|
| Dimensional types and one `Convert` node per declared conversion | physics workloads (odderon, spacetime) are where units errors are lethal; the single-node design is what makes parity *provable* rather than hoped |
| ESIR as the sole backend input | precondition for multiple backends, re-solving under a new profile, and eventually self-hosting |
| Status lattice + printed statuses | the epistemic honesty that makes autonomous evaluation safe; regime C is impossible without it |
| Search strategies with guarantee derived from the strategy | the honest core: `certify` is the only path to a claim about unsampled points |
| Interval arithmetic with outward rounding | reusable by I3 (approximation envelopes), I4 (witness bounds), I6 (uncertainty) |
| Content digests, closure keys, exact-equality cache | heredity for regime C; reproducibility for A; invalidation substrate for I2 |
| Capability gating that is checked at call sites | the isolation mechanism any self-improving system needs before it is permissible |
| Purity-checked memoization with hit/miss parity | the first real instance of work elimination; the model for I2 |
| Differential + fuzz + snapshot + parity tests | the only reason a v1 rewrite can be trusted |
| "what is not claimed" sections in `README`, `ESIR-v0.2`, `SYNTAX-v0.2` | the project's most valuable asset |

## 7. Replace

| Replace | With | Why |
|---|---|---|
| Two dialects both called `.es` | `.es` = canonical v1 grammar; the v0.1 orbit-lab dialect and its frozen crate were removed in the 2026-12-30 cleanup (preserved in git history at `32ccbc3` and earlier) | ambiguous extensions make tooling and claims ambiguous |
| `rustc` as "the" backend | `backend = rust` as the *reference bootstrap backend* behind a `Backend` interface | the host language must not be mistaken for the execution capability (**interface extracted 2026-12-30:** `src/codegen/backend.mjs` descriptors `{name, supportKey, emit, build, detect, profiles}` consumed by the CLI and `tests/backend_conformance.test.mjs`; the §9 trigger's interface clause is met, its footprint clause is not) |
| `registered` as a stable status | **probation policy:** a declaration kind is `registered` for at most one minor version, after which it is enforced with tests or refused at check time | the brief's rule, made machine-checkable |
| Support matrix in prose | support matrix **generated from IR** (`compile --support --json`), CI asserts the docs table equals the code table | prevents documentation drift from becoming capability drift |
| Refusals as a private kind table | refusals derived from node status + backend capability record | one source of truth |
| `backendRefusals`-style string tables as contract | typed refusal records (`kind`, `name`, `reason`, `fix`, `specRef`) | diagnostics become data the CLI and tests share |

## 8. Introduce (ordered; each has a consumer and an exit test)

### I1 — Enforced declarations, one kind at a time

**Order: `quantity` → `budget` → `law` → `contract` → `store` → `scope`.**
Rationale: `quantity` and `budget` have cheap, complete, checkable semantics;
`law` follows once `quantity` exists; `contract` needs a prover and therefore
comes after I3; `store`/`scope` need the persistence and isolation layers.

- `quantity q: <dim>` must (a) validate against the unit table
  (`src/units.mjs`), (b) become a type constructor `real<q>` usable in
  signatures, and (c) refuse use with an unknown unit factor (already the
  unit rule).
- `budget name = N` is enforced in **every** engine: the interpreter, the
  generated Rust and (2026-12-30) the generated C count the configurations the
  program evaluates, from the same helper (`src/budget.mjs`) and at the same
  point in the loop, so exceeding it is a typed error with one sentence in
  all three — not a crash, and not a truncated answer. (Shipped as a
  configuration bound rather than an allocation bound: it is the quantity a
  search actually controls, and it is checkable in `check --json` before the
  program runs.) The C port was the last refusal with "carries no counter" in
  it: the counter is one file-scope `static` because the bound is program-wide,
  the crossing prints the Rust backend's record byte for byte and exits 1, and
  `evidence: none` still stops the run while saying nothing. Nothing about the
  *strategy* is refused any more: `subsample` joined on 2026-12-30 and `certify`
  on 2026-12-31 (§12), so `examples/degraded_modes.es` (three profile rungs, 1071
  configurations under one 1200 bound) and `examples/budgeted_search.es` (48
  drawn points of 289) lower to C, and the C backend now refuses only
  *constructs inside* a certified search (constraints, profile reads, the
  transcendentals) rather than a strategy.
- `contract C for f { requires <bool>, ensures <bool> }` is enforced at the
  function: both engines check `requires` at every call and `ensures` on every
  returned value, quoting one shared sentence, with a `proof` obligation
  recorded and not discharged. Static discharge — the prover this kind
  eventually needs — remains I3; what ships here is an honest runtime check
  rather than an annotation nothing reads.
- `law` gets a minimal enforceable form: `law L { quantity q; invariant over
  (s: T, s2: T) { <predicate> } }` which (a) is dimension-checked, (b)
  generates a `constraint` for any search that names it, and (c) generates a
  `proof` obligation for every function declared as a stepper `T -> T`.
  This is the "laws as constraints, not post-hoc checks" idea, with the
  obligation recorded rather than discharged (§16).

**Exit test:** a program exists per kind whose violation is refused by the
checker, and whose acceptance is provable from ESIR status. No kind remains
`registered` for more than one minor version.

**State:** `quantity`, `budget`, `law` and `contract` are done — `tests/quantities.test.mjs`
(`ES0307`, `statically_checked`, `module.quantities[]`), `tests/budgets.test.mjs`
(`ES0403`, `runtime_checked`, `module.budgets[]`, one sentence in both engines,
`src/budget.mjs` owns the rule), and `tests/laws.test.mjs`
(`ES0404`, `runtime_checked`, predicate in `module.constraints[]` with
`origin: "law"`, `law_invariant` discharged by both engines and `proof`
recorded as undischarged), and `tests/contracts.test.mjs`
(`ES0405`, `runtime_checked`, `module.contracts[]`, clauses on
`module.transforms[].contract`, `precondition`/`postcondition` discharged by
both engines and `proof` recorded as undischarged). The contract slice enforces
what a *runtime* check can enforce; the static discharge that needs a prover is
still I3, and §8's ordering note is what that costs: `contract` is enforced at
run time today, not proved.

### I3, in the fragment that carries a proof

I3 is "a prover". What shipped is `src/discharge.mjs`, and the honest way to
describe it is by what it decides and what it refuses
(`docs/ESIR-v0.2.md` §1.22):

- **Decided:** a contract postcondition over a branched body (straight-line
  code plus nested `if`/`else`, analysed path by path) and a law invariant
  over a declared box, when the clause is arithmetic (`+ - *`, division by a
  nonzero constant, `abs`, `min`, `max`) over parameters bounded by
  `requires` and `cfg` fields bounded by their space. A postcondition is
  `proved` only when every path proves it and `refuted` only when every path
  refutes it; a mixture stays `open`.
- **How:** round-to-nearest interval arithmetic that widens a result only when
  the operation actually rounds (`twoSum`, Dekker's `twoProd`), so the enclosure
  is of the floats the binary evaluates and an exact boundary is decided; plus a
  monotone-rounding rule for one-sided domains, where no magnitude is bounded.
  Branch edges refine the subject variable's interval by the guard (including
  `&&`/`||`/`!` over comparisons against constants), infeasible and decided
  edges are pruned, branch environments join by interval hull at the merge,
  and defining expressions are re-evaluated under each path's environment.
- **Refused by name:** loops, calls to user functions, arrays, records,
  truncating casts, every other builtin, unbounded parameters and unsatisfiable
  preconditions. `open` carries the reason; the runtime check stays.
- **Refuted, and reported:** a clause or invariant false for the whole analysed
  domain is `ES0406`, because "this can never hold" is the most useful thing a
  proof attempt produces.

The obligations move from `registered`/`none` to `statically_checked`/
`interval_arithmetic` — **not** to `formally_proven`. The lattice entry stays
unused: the argument is a trusted kernel, not a machine-checked derivation, and
this project does not spend a status it has not earned.

What remains of I3 is the part that needs more than arithmetic: path-sensitive
reasoning (so a branched body can be proved), a call graph (so a proved callee
can discharge a caller), and a machine-checked kernel (so `formally_proven`
could be claimed). Each of those is a project, not a slice.

### I2, for `store`

The blocker recorded above was exact: "the native backend refuses it by name, so
its status cannot honestly become `runtime_checked` until the persistence layer
(I2) gives the binary the same log." That layer shipped, and `store` is now
`runtime_checked` in both engines:

- `src/store.mjs` owns the encoding, the chain and the sentences: FNV-1a over
  `prev|name|type|payload`, tags and exact payloads (int, bool, string — a real
  is refused with a reason), one record per line in `<dir>/<store>.log`.
- Every engine writes that file, verifies it before `main` runs, and uses the
  same sentences — byte-identical logs, compared by `tests/persistence.test.mjs`
  across the interpreter, the Rust binary and the C binary.
- `replay <store>` became an expression, so the chain head is observable. That
  was the missing piece: a feature whose only trace is "no crash" cannot be shown
  to be enforced, which is why this kind sat in `registered` for so long.
- Seeding is idempotent: a second run reads the same head; a log written by a
  different program is refused rather than adopted.

What I2 still does not carry: concurrency control, compaction, and migration of
an existing log to a new format.

`scope` was the remaining kind, and it was blocked by a layer rather than by
effort — which is what this section's ordering rationale predicted, and the
prediction was half right. It did not need the isolation layer (I5) to become
honest: what it needed was for its grant to be load-bearing, and that is a
checker rule plus a narrowed interpreter registry, not a sandbox. A scope now
runs with exactly the capabilities its grant names — the checker refuses a gated
call the grant does not cover, the interpreter builds the body's registry from the
grant and refuses the same call at runtime when the checker was skipped, and ESIR
reports `statically_checked` (`docs/ESIR-v0.2.md` §3). Both compiled backends
emit the body as one function per scope since §1.40, so a scope runs in every
engine; what is still missing is at I5 — a grant cannot be delegated by value or
revoked — and isolation remains the next layer rather than a prerequisite for the
status flip. Six of the six kinds have now flipped the way `store` did.

### The record says what it is a function of

The other half of the persistence item was lineage inside the evidence record,
and it landed as the §1.15 note said it would. Every search record now carries
`lineage`: the digest it is keyed under, its own closure digest, and every
declaration that digest folds in with that declaration's digest
(`src/lineage.mjs`). The interpreter computes it from its tree; the compiler
bakes the identical block into the binary, because it is a property of the
source rather than of the run — only the resolution is added when the record is
produced, and the unit that carries everything else is the IR
(`tests/esir_expr.test.mjs` still compiles with the AST stripped and requires
byte-identical Rust).

Still absent on both counts, and not claimed: *candidate* lineage — parent,
transformation history, promotion state — which is a different entity from the
declaration lineage now in the record, and a per-module graph, because the
language has no imports.

**Risk:** law semantics can silently overfit one example. Mitigation: a law
is only admitted for a search if its invariant is *evaluated* by the search
(regime B evidence), never merely declared.

### I2 — Incremental computation (highest expected value)

**First slice — constraint-level dependency pruning (implemented experimentally).**
ESIR carries transitive, purity-checked `cfgReads`/`profileReads` per constraint
(`src/esir.mjs`, `src/constraint-reuse.mjs`). During a grid or subsample sweep,
a pure constraint whose projected key is unchanged is **not re-evaluated**; the
cached predicate result is reused, and the reuse is recorded in evidence
(`constraint_results[].reused`) and the search's `reuse` counters. The analysis
is fail-closed: output, admission/observation, replay, service calls, unknown
syntax, and array element mutation disable caching. Plain local value writes
remain eligible. The interpreter, Rust backend, and C backend use the same
plan; `--no-constraint-reuse` disables it without changing the source lineage
key, and `--constraint-reuse` explicitly selects the default.

**Second slice — subexpression memoization (implemented experimentally, 2026-12-30).**
`src/node-memo.mjs` memoizes *subexpressions* rather than whole predicates. A
pure scalar subtree whose free `cfg` reads are `D` has one value per assignment
of `D`, so a configuration that agrees on `D` reuses it; the plan is built per
search from the objectives and from every constraint and law, using the same
fail-closed purity analysis slice 1 uses (`analyzeFunctionPurity`, a projection
of the same walk, so the two cannot disagree about what "pure" means). A call
site is cacheable only when its callee is a user function the fixed point proves
pure or a value-returning builtin; an unknown callee is a barrier. Object
values (records, arrays) are never stored — decided from the value at store
time, because a plan may be built from an unchecked AST and because two
configurations must not share a mutable value. The reuse is reported in
`nodeReuse` and is interpreter-only: a compiled search evaluates each node once
by construction, and `compile` refuses `--no-node-memo` rather than imply
otherwise.

**Measurement (regime A, 2026-12-30):** `npm run measure:node-memo` runs every
Crucible corpus workload plus the canonical controls with the memo off and on,
from one checked AST and one resolution, and asserts that the semantic search
evidence is identical (configurations, objectives, counts, checks, lineage,
thermo) before reporting a reduction.

| Workload | Classification | Evaluated nodes, off → on | Reduction |
|---|---|---:|---:|
| Pareto thermal, resolution 16 | unmodified real control | 183,967 → 107,519 | **1.711×** |
| budgeted search, resolution 16 | unmodified real control | 728 → 467 | **1.559×** |
| orbital design, resolution 16 | unmodified real control | 8,512,499 → 8,512,499 | 1.000× |
| units and conversion, resolution 32 | unmodified real control | 9,648 → 9,648 | 1.000× |
| damping feasibility (derived) | real space, objective removed | 68 → 68 | 1.000× |
| twelve Crucible corpus workloads, resolution 16 | unmodified real workloads | unchanged | 1.000× (zero hits) |
| synthetic shared-subterm case | synthetic | 10,233 → 3,961 | **2.583×** |

The median across seventeen workloads is 1.000×. This is a **negative result for
the cross-configuration form of the hypothesis** and it localizes why, which is
what makes it worth recording: of fifteen real workloads, thirteen reuse nothing
at all, because a real cost model reads *every* design variable, so a subterm's
dependency set equals the space and its value differs in every configuration.
The two that do gain are the ones where the same subterm is named twice — the
Pareto search's two objectives share the thermal expression, and the budgeted
search repeats a term — i.e. the reuse that exists in real searches is mostly
*within one configuration*, not across configurations. The one case where
cross-configuration reuse is structural is the synthetic workload, which was
written to have it. The pre-registered falsifier in §16 (two or more distinct
real workloads below 2×) is therefore triggered again, and more broadly than by
slice 1; M3's gate stays closed and slice 3 remains unjustified until
Experiments B/C show locality in the workload, not in the search. Wall clock is
not claimed: with a warmup the two runs are indistinguishable on the workloads
that reuse nothing (orbital median 2.62 s off vs 2.58 s on over five runs), and
the 1.7× case is a node count, not a speedup measurement.

**Third slice — demand-driven recomputation** over a persistent evaluation
graph with the `causal` edge kind: a changed input invalidates exactly its
`causal` descendants.

**Measurement (regime A):** `npm run measure:constraint-reuse` counts *evaluated*
constraint/objective/subexpression nodes with and without reuse on the same
source and resolution. It reports semantic search evidence separately from
memo/call operation observations. The 2026-12-29 run was:

| Workload | Classification | Evaluated nodes, off → on | Reduction |
|---|---|---:|---:|
| damping feasibility, derived from `budgeted_search.es` | real space/predicate; budget and objective removed; full grid; **not unmodified** | 2,176 → 68 | **32.00×** |
| synthetic five-dimension locality case | synthetic | 1,792 → 64 | **28.00×** |
| budgeted search, resolution 16 | unmodified real control | 856 → 728 | 1.176× |
| orbital design, resolution 16 | unmodified real control | 8,512,284 → 8,512,268 | 1.000002× |
| Pareto thermal, resolution 16 | unmodified real control | 184,443 → 183,967 | 1.00259× |
| units and conversion, resolution 32 | unmodified real control | 14,390 → 9,648 | 1.492× |

The derived feasibility case meets the ≥10× node-reduction target with
identical semantic results; this does not open the M3 gate. The unmodified
canonical examples do **not** meet
that threshold. Moreover, several distinct unmodified real controls are below
2×, so the pre-registered falsifier in §16 is triggered for the canonical
workloads: this slice remains an implemented optimization/research result, not
a completed M3 architectural gate. No wall-clock speedup or universal 10–100×
claim is made; the measurement is fewer evaluated nodes only on workloads with
locality, and the harness reports the controls that gain little or nothing.

### I3 — Equality saturation under a declared numeric contract

- Introduce a **numeric contract** per function/search: `contract exact`
  (default; bit-identical results required) or `contract tolerance ε`
  (approximation permitted with ε enforced).
- Build an e-graph over normalized IR, with rewrites carrying a legality
  class: `int` identities (with a defined overflow semantics — currently the
  language must *state* whether i64 arithmetic is checked or wrapping; it is
  undefined today and that is a bug to fix before I3), `exact-float`
  identities (only those provably safe, e.g. `x*1.0`, `x+0.0` under the
  declared rule for signed zero), and `approx` identities (reassociation,
  distribution) admissible **only** under `contract tolerance` and only when
  the resulting expression is validated: interval enclosure over the declared
  domain plus a differential test at the declared resolution.
- Rewrite admission is a `proof` edge in ESIR: an optimized realization is
  admitted only if its witness (rewrite sequence + enclosure/test evidence)
  is recorded.

**Exit test:** (a) for `contract exact`, egg-derived rewrites must not change a
single byte of stdout on the differential corpus; (b) for `contract tolerance`,
the measured maximum deviation over the domain is ≤ ε, and the report says so.
**Falsifier:** if no safe rewrite set is found that improves a real workload,
demote I3 to a research branch and keep it out of the admitted pipeline.

### I4 — Representation Evolution with witnesses

Split the brief's single search into two:

1. **Realization search (inside one semantics).** Vary algorithm, sampling,
   precision, layout, scheduling within a declared `space`. No witness
   required beyond admissibility and the guarantee. Already exists; extended
   by arrays and layout-as-a-dimension (§11).
2. **Representation change (across semantics).** A candidate is
   `(R1 → R2, φ, φ⁻¹, D, ε)` where `D` is the declared domain, `ε` the error
   envelope, and `φ` the declared map between representations. Promotion
   requires: dimensional type-check of `φ`, a differential test over `D` at a
   declared resolution, an interval or analytic bound on the observable error
   ≤ ε, and the digest of `φ` in the evidence record. A change without a
   witness may be recorded as a **hypothesis candidate** and may never be
   promoted.

Three levels, with only the first two admitted for v1:

| Level | Example | v1 status |
|---|---|---|
| Algorithmic | RK4 vs Kepler analytic vs Dormand–Prince | admitted (exists) |
| Structural | particle-wise → spatial partition / sparse interaction graph | admitted with witness + resource model |
| Representational invention | discover a conserved quantity that reduces dimensionality | **research frontier**; interface defined, no promise |

**Exit test:** on a declared workload, the search returns a structural
realization that (a) beats every candidate the author wrote by hand on the
declared objective, and (b) carries a witness that the differential suite
validates. **Falsifier:** if this does not occur on three distinct workloads,
demote representation evolution to a research note — do not present it as a
capability.

This is the honest version of "the final metric is whether Eigenstate
discovers better solutions": the discovery must be outside the generator the
author wrote, and it must be admitted with evidence.

**Status (2026-12-30): the exit test is met, with one caveat stated in the same
sentence as the result.** Three distinct structural workloads pass it, judged by
`src/structural.mjs` (`npm run structural:gate`, `tests/structural_gate.test.mjs`),
each reproduced by both engines and each carrying a witness that *rejects* a
declared mutation of the winning realization:

| Workload | Structural change | Hand-written candidates | Winner |
|---|---|---|---|
| `examples/structural_partition.es` | particle-wise pairs → cell-partitioned traversal with 2-D box-distance skipping | 666 (every pair), 672 (2×2 blocks) | **446** at `{cells: 3}` — 33 % less; differential 3.6e-15 at a 1e-9 tolerance, exercised margin exactly 1.0 |
| `examples/structural_index_lookup.es` | linear scan → hash-bucket index over a counting-sorted order array | 2080 (scan), 496 (8 buckets), 384 (64 buckets, perfect) | **352** at `{buckets: 32}` — 8.3 % below the best hand-picked count, 5.9× below the scan; answers identical over all 64 queries |
| `examples/structural_truncation.es` | sum every term → sum a prefix and stop | 65 (all 64 terms), 17 (a round prefix of 16 — *refused* by the bound) | **19** at `{depth: d18}` — the first depth the tolerance permits; analytic tail bound 7.6e-6 ≤ 1e-5 covers the differential |

The caveat: in all three workloads the structural *family* is declared by the
author. What the search supplies is the member no author wrote — the tightest
safe cell grid, the bucket count nobody picks (the optimum is interior: 32 costs
less than both 24 and 48), the first depth the tolerance permits (18, where
authors write 16 or 64). "Outside the generator" therefore means outside the
*hand-written candidate list*, not outside the author's imagination. The gate's
report says exactly that rather than implying the tool invents structures, and
the per-workload mutation checks are what stop the witnesses from being
decoration: widen the kernel past the box cutoff, truncate a bucket scan, or
tighten the tolerance four orders of magnitude and the winner must move (or the
admissible set must empty), because the same evidence that admitted the winner
now refuses it. Still open: recording a structural witness in the promotion
journal needs a second *named* verifier alongside `orbital-elements`.

### I5 — Calibrated cost and thermodynamic accounting

- Extend `cost` declarations: `unit`, `calibration`, and — when measured —
  `measured_on`, `method`, `samples`, `uncertainty`. `calibration: "none"`
  remains the default and remains printable in every report.
  **Status (2026-12-30):** the four provenance fields are enforced syntax — a
  calibrated model missing any of them, or `calibration: "none"` carrying any,
  is `ES0408`, and provenance travels in ESIR, interpreter and native evidence
  (`tests/cost_calibration.test.mjs`). The canonical orbital declaration now
  carries that measured calibration (`calibration: "affine-held-out"` with
  `measured_on`/`method`/`samples`/`uncertainty` from
  `bench/orbital_calibration.mjs`, 2026-12-30: affine fit r² ≈ 0.95,
  held-out ranking 32 agreements / 0 contradictions); the claim is scoped
  to the named machine/backend and to wall time — not energy, not portable.
  **`minimize energy` is now refused by name (2026-12-30):** the objective
  resolves to `ES0409` — "energy is measured, not declared — v0.2 ships no
  energy measurement profile" — with the machine-readable fix naming the
  logical-work `cost` declaration to write instead, rather than surfacing as a
  bare `unbound identifier 'energy'` (which reads like a typo and teaches
  nothing).
- **(2026-12-31) The measurement now exists, and the refusal survives it for a
  sharper reason.** `src/energy.mjs` + `measure --energy` read a real energy
  counter — the RAPL package zone's `energy_uj` under `/sys/class/powercap`,
  with `max_energy_range_uj` so a wrap is undone by declared arithmetic rather
  than assumed — around each execution of an already-built binary, and report
  joules minus a measured idle baseline (median, plus median absolute deviation
  as the uncertainty). Three refusals keep the number honest, and each is acted
  out in `tests/energy.test.mjs` rather than asserted: a `hwmon` **power** sensor
  is `power-only` because integrating microwatts over a run is a different
  measurement with a sampling error this module does not model; a counter delta
  of zero is `below_counter_resolution` with `null` joules, because `0 J` is the
  most dangerous number a missing measurement could wear; and no readable counter
  is an exit-1 refusal that prints every path probed (this sandbox is that case —
  `/sys/class/powercap` does not exist here, so no joule figure is reported by
  this repository on this machine). `EIGENSTATE_ENERGY_ROOT` points the probe at
  another tree for the tests, and the record then says `provenance:
  "injected-root"` with the root, so a reading from somewhere other than the
  running host is visible in the evidence.
  **`minimize energy` stays refused (`ES0409`), and the reason is no longer "no
  profile exists":** energy is a property of one *run* on one host — a counter
  delta corrected by an idle baseline — not a function of a configuration. A
  search evaluates configurations it never ran as processes; there is no counter
  reading for them, and a model that invented one would be a declared number
  wearing a measured unit. What remains open in I5 is the calibrated
  joules-per-work model, which needs multi-candidate runs on a
  counter-bearing host (the wall-time version of that experiment is
  `bench/orbital_calibration.mjs`), and it would inform a `cost` model, not an
  energy objective.
- **(2026-12-30) Erasure accounting now runs under a declared calibration.**
  It used to be close to a fiction: `admit`/`refuse` charged one bit each (the
  one thing that survived — and the only two sites no binary could report until
  docs/ESIR-v0.2.md §1.35 lowered both statements), no
  other destructive write charged anything, and the single width function
  (`eraseBitsFor`) derived a "width" from the *value* — `ceil(log2(|v|+2))`, so
  3.0 and 4.0 both counted 3 bits, 1e-9 counted 1, and an `int` erased less than
  a `real` holding the same number. It was also never called. What replaced it
  (`src/thermo.mjs`) charges the storage width of the *declared type* at the site
  that destroys it: `int`/`real`/their quantities 64 bits (the `double` /
  `int64_t` every emitter uses), `bool` 1, `[T; N]` N × width(T), a record the
  sum of its fields, an enum its tag. A fresh binding is free; a rebinding —
  including a `let` that runs again in a loop body — or a write into an element
  or a field is charged. Every report carries `calibration: "declared-width"`, the width
  table, a per-site breakdown, and an `unaccounted_erasures` count: a site whose
  type cannot be derived is counted with zero bits and *reported*, never
  guessed. The Landauer floor is arithmetic on those bits and says nothing about
  measured energy — `efficiency` stays `null` until `measuredJ` is supplied.
  What remains open is the calibrated *energy* model (I5's `minimize energy`,
  `ES0409`), not the erasure count.
- **(2026-12-30) The binaries charge the same erasures as the interpreter.**
  A count only the interpreter makes is an opinion about a program the native
  engines run under different storage rules. Both emitters now charge the same
  three sites the interpreter charges — a rebinding (`x = e`, `rebind`), an
  element write (`a[i] = e`, `element`, one element's width, not the array's),
  and a `let` emitted inside a loop body (`loop_let`) — from the type the IR
  carries on the statement, and print

      {"thermo":{"bits_erased":N,"rebind":N,"element":N,"field":N,"loop_let":N,
                 "admit":N,"refuse":N,"unaccounted":N}}

  on stdout at the end of `main` **when `EIG_THERMO` is set** (the same
  on-request discipline as `EIGENSTATE_EVIDENCE`: a default binary's output is
  the program's own). `tests/erasure_parity.test.mjs` holds binary bits and
  per-site counts to the interpreter's on a six-program corpus, in both C and
  Rust, and `tests/erasure_parity_corpus.test.mjs` repeats the comparison on
  every example and workload the C backend accepts (26 programs today, bits and
  every site) so the claim is about the shipped corpus, not a hand-picked six.
  A fourth site, `field` (`r.f = e`, `cs[i].f = e`; the field's width, not the
  record's), was added with path assignment (docs/ESIR-v0.2.md §1.25): the
  interpreter, the Rust emitter and the C emitter each charge it, and the parity
  corpus carries a row that writes a field twice through an element and once on
  a plain record while writing one nested-array element. Array iteration
  (docs/ESIR-v0.2.md §1.26) charges the *body*, not the walk: the iteration
  binding is a fresh copy and destroys nothing, so `for x in xs` adds no site of
  its own, while a `let` inside it is `loop_let` and a field write on the copy is
  `field`, once per iteration, in every engine (parity row: 3 + 3, 384 bits).
  Two more sites, `admit` and `refuse`, joined on 2026-12-31 with
  docs/ESIR-v0.2.md §1.35: `admit x = e` and `refuse x = e` were the last
  statements only the interpreter could run, so its `erasure_sites` had keys no
  binary could ever report. Both emitters now charge the interpreter's **one
  bit** at each site (not the value's width — an admission is a statement about
  knowledge), and the document above names both, which is why the example here
  has eight keys rather than six. `admit` inside a loop body is charged once per
  execution and gets no `loop_let` slot: that rule is per statement kind.
  That sweep is what found the interpreter's own bug: `callFn` carried the
  caller's loop depth into the callee, so every `let` in a function called from
  a loop was charged as a loop-local destruction although each call has a fresh
  frame (`structural_truncation.es`: 524 sites against the binary's 0). Depth is
  now per frame on the interpreter side too. Two stated limits: (a) the loop rule is *syntactic* — the `let` site is
  charged on every execution including the first, which destroys nothing, so the
  number is at most one slot per loop-body entry site above a liveness-exact
  count, the price of a rule an emitted binary can implement without shadow
  bookkeeping; (b) a program with no destroy-site emits no line even when asked,
  because there is nothing to report. Still `declared-width`: widths are
  storage widths, not measured energy.
- Add a measurement driver that records wall time, peak RSS, bytes written,
  and (where the platform exposes it) energy, per search and per realization.
- `src/thermo.mjs` gains the **erasure accounting** dimension: for a declared
  computation, count logical erasures where they are syntactically visible
  (overwrite of a value that is not otherwise used, dead-state collapse), and
  report the Landauer-equivalent energy next to measured energy — as a ratio
  with an explicit "this is a floor under stated assumptions, not a
  prediction" label.
- The objective machinery accepts `minimize energy` only when the model is
  calibrated; otherwise the search refuses with the fix (this is the same
  discipline as dimension mismatch).

**Exit test:** no report in the repository contains an energy number without
its measurement profile; one workload has a calibrated model whose predicted
ranking matches the measured ranking.

**Current M2 evidence is narrower than I5.** `bench/orbital_calibration.mjs`
provides per-admissible-candidate native timing samples for the orbital grid,
with cold memo caches at candidate boundaries and rotating evaluation order to
balance warm-up effects. The probe restores ordinary sampled order before
reduction and does not rotate budgeted or observable searches, preserving ties,
results, and side effects. It fits an affine `logical_work → ms` model only on a
solver-stratified calibration subset (every third step count is held out within
each solver family) and the first half of the rounds. The held-out report uses
disjoint candidates and later rounds, and combines measured median absolute
deviation with affine prediction uncertainty. It also checks ordinary versus
instrumented search results. This is a benchmark-local timing calibration; the
canonical orbital `cost` declaration carries its provenance (I5 status
above), but it establishes no energy model and supports no portability
claim. Per-class footprint budgets are measured separately (§12).
Run it with `npm run calibrate:orbital -- --runs 9 --out /tmp/orbital-calibration.json`.

### I6 — Epistemic types (minimal, with propagation and decision rules)

Start with exactly one parameterised form:

```
measured<T, sigma>      // value, uncertainty; provenance recorded
```

Rules (all enforced by the checker):

1. `exact op measured → measured`, with linear propagation
   `σ²_out = Σ (∂f/∂x_i)² σ²_i` (Jacobian products for the builtin arithmetic;
   a declared nonlinear bound where linear propagation is invalid).
2. `unknown` absorbs: any operation with an unknown input yields unknown, and
   may not be used where a number is required without an explicit decision.
3. **Comparisons** involving `measured` are refused unless the program declares
   a decision rule (e.g. `decide when sigma_ratio <= k`), because otherwise the
   language launders uncertainty into booleans.
4. No silent discharge: `measured → exact` requires an explicit assertion that
   appears in the evidence as an assumption.

**Exit test:** the orbital example accepts a measured initial position and
propagates σ through the propagator; a comparison without a decision rule is
refused with the rule named in the message. **Deferred:** the full
`Exact/Measured/Estimated/Derived/Unknown/Disputed` lattice until one real
workload (2501 knowledge substrate) exercises it.

### I7 — Candidate promotion and rollback

- A **candidate** is `(ir digest, realization digest, evidence, measurements)`.
- Promotion requires: all declared obligations at or above their required
  status; no regression on the Crucible corpus; semantics digest unchanged
  (for realization changes) or witness-validated (for representation changes);
  and a recorded admission decision.
- Rollback is atomic and replayable: the previous realization is retained with
  its evidence; promotion is a log entry, not a file overwrite. This reuses
  the `store` design under I1.

**Exit test:** a promoted realization can be rolled back to byte-identical
behaviour, and the log shows which tests and measurements admitted it.
**This is the mechanism that makes regime C permissible at all**, and it is
deliberately built *before* any autonomous variation.

**Implementation status (2026-12-29):** the offline `src/promotion.mjs` journal
and `candidate`/`promote`/`rollback`/`verify` CLI now retain immutable candidate
artifacts, origin/lineage digests, test and measurement evidence, explicit
admission decisions, and replayable rollback. Representation witnesses have a
canonical schema and require an executable verifier through the library API;
the CLI ships one named verifier (`orbital-elements`, the Appendix B pair) and
refuses representation promotion without a named, passing verifier. Retained source payloads
now support executable behavior checks during promotion and rollback, with
byte-identical interpreter and Rust fixture tests; real-workload Crucible
integration and the I4 structural-discovery gate remain open; see
`docs/PROMOTION-v0.1.md`. No autonomous variation has been added.

## 9. Defer (with triggers)

| Deferred | Trigger that must be met first |
|---|---|
| Independent machine-code backend | support matrix generated from IR; footprint profiles measured per class; backend interface exercised by a second in-tree backend (**interface extraction done 2026-12-30**, `src/codegen/backend.mjs`; the footprint clause remains the blocker) |
| `temporal` edge kind | a pass that consumes it (event ordering for hua/odderon event-driven execution) |
| GPU / distributed / quantum lowerings | one workload with measured bottleneck and a semantics-preserving partition/protocol design |
| Reversible lowering | erasure accounting (I5) exists and a workload shows erasure dominates cost |
| SIMD + layout search | arrays/indexing in IR and both engines, with parity tests |
| Concurrency (threads; `race`/`par` today are a scan and a sequence) | effect/ownership model for aliasing and cancellation |
| Dependent types / proof discharge | AnTT-class machinery is out of scope; `contract` stays an obligation until a prover is chosen and integrated |
| Self-hosting | stable v1 spec + independent backend + package manager |
| Open-ended evolution runtime | I7 promotion, capability isolation, and a novelty measure with a fixed evaluation rule |
| Package manager, LSP, formatter, debugger | stable grammar and support matrix |
| Full knowledge lattice (I6) | one workload (2501) proves each variant is needed |
| Information-directed scheduling (expected value `E[ΔI(c)] / (αT+βM+γE)`) | calibrated cost models (I5) and an uncertainty measure (I6) exist on one workload, so numerator and denominator are measured, not guessed |
| Counterexample-guided candidate refinement (CEGIS loop) | a candidate representation with a witness exists (I4), so an `ES0406` refutation can become a constraint that narrows the next candidate space |
| Law authority classification (assumption / specification / static theorem / runtime invariant / empirical / approximation / heuristic) | the status lattice, numeric contract and evidence classes are documented as their projection, and a workload needs a distinction the lattice lacks |
| Declared resource profiles (`resource_profile` syntax) | the measurement driver (M2) exists, so a declared profile has something to be calibrated against |
| Discrete-event and graph-oriented execution | a workload (hua/odderon event-driven, Holonomy dependency networks) shows a measured bottleneck that a specialized executor addresses |

## 10. Execution architecture

Three timescales, with a hard rule for each:

| Timescale | What runs | Artifact produced | Hard rule |
|---|---|---|---|
| **Construct** | check, IR, obligations, search, specialize, prove what can be proved | specialised code + evidence bundle (IR digest, lineage, guarantees, cost model) | everything expensive happens here |
| **Execute** | specialised machine code, static dispatch, measured counters | results + evidence records | **the semantic graph is not in the hot path**; the runtime carries a program counter, a lineage digest, and counters |
| **Evolve** (offline) | profile, propose candidates, evaluate, admit/rollback | new candidate + admission record | never promotes without I7's gate; never runs in the same process as production execution |

A binary is therefore a **certificate-carrying build**: executable code +
evidence bundle. Reproduction means re-derivation (IR digest + toolchain
identity + inputs), not "rebuild and hope". That is the one architectural
idea this document would put ahead of every other implementation choice,
because it is what makes the other claims checkable.

Adaptive execution (choosing among pre-admitted realizations at run time) is
permitted only among realizations **already admitted at construct time**; the
exploratory tier runs offline. This prevents the failure mode the brief warns
about: a running system silently swapping in an unverified candidate.

## 11. Memory and layout

- **Ownership, not borrow checking as the centre.** Adopt ownership-style
  uniqueness for local invariants (records are cloned today; that is a
  correctness-first placeholder), but do not make Rust's borrow checker the
  organizing abstraction. The v1 resource model is: regions + declared layout
  + budgets + causal invalidation.
- **Arrays first** (`[T; N]`, indexing — delivered; `for` over arrays still
  refused in favour of `for i in 0..N-1`), because every
  numeric workload needs them and because they unlock the only *structural*
  search dimension that is cheap to implement and easy to verify: layout.
- **Layout as a space dimension:** a declared `layout` choice (AoS / SoA /
  blocked) is a realization dimension inside one semantics; the witness is a
  differential test and a byte-level equality check on the produced results,
  plus resource measurements. This is a genuine differentiator that Rust
  cannot express without hand-writing each variant.
- **Persistent structural sharing** is required for I2's third slice and is
  deferred until I2's first two slices are measured.

## 12. Footprint (the KiB ambition, made precise)

Four definitions; comparisons are only legal within one:

1. **Executable only** (stripped, declared linkage).
2. **Executable + required runtime.**
3. **Executable + statically linked dependencies.**
4. **Complete deployment** (data, models, assets).

Protocol: build with a named profile; report `size` from the linker map and
from the filesystem; report the profile's flags; keep a golden file so
regressions are visible.

Ladder of techniques (each measured, each opt-in): no unwinding
(`panic=abort`), no formatting unless `print` is used (today every binary
carries a JSON writer — the largest avoidable cost), section GC, LTO, `strip`,
`opt-level=z` where the workload tolerates it, whole-program specialisation,
and per-function outlining/deduplication.

Per-class budgets (targets, not claims):

| Class | Budget (definition 1) | First case |
|---|---|---|
| fixed-point numeric kernel, no I/O | ≤ 16 KiB | orbital propagator, evidence printing compiled out |
| minimal CLI | ≤ 32 KiB | `orbital_bin` with evidence emitted on request only |
| workload with evidence output | ≤ 128 KiB | current binary, measured after stripping |

**Non-negotiable:** a smaller binary that is slower on the same workload is a
regression, not a win. Every footprint claim ships with the timing.

**Measured 2026-12-30** (`bench/footprint.mjs`, definition 1, `small`
profile, sandbox, `--runs 3`): the evidence budget (≤128 KiB) is met
by the C backend on the subset it lowers — `portable_search` 14,608 B
(median 2.38 ms vs Rust small 361,208 B at 3.11 ms) and
`causal-damping-feasibility` 14,536 B (2.34 ms vs 348,920 B at
2.40 ms) — smaller and no slower; at that measurement the C backend
refused the other 11 corpus workloads (fn declarations not yet lowered —
lowered since; see the next measurement). Rust `small`
binaries run 336,544–393,976 B on all 13 evidence cases — over
budget, Rust-runtime dominated. The corpus harness records the
evidence verdict per workload (`evidence_budget`) separately from
parity.

**All three classes measured 2026-12-30** (same driver, `--runs 3`):
both backends gained an `evidence` emission mode (`full` | `none` |
`on-request`; `compile --evidence`, default `full` — emission
byte-identical to the historical output), which is what makes the
kernel and minimal-CLI classes buildable artifacts at all. The
kernel class (`bench/workloads/kernel_int.es`, integer-only kernel
with no I/O, evidence compiled out) measures 14,520 B via C `small`
(median 1.83 ms) — **within** the 16 KiB budget; Rust `small` runs
324,344 B at 2.07 ms, over (Rust-runtime dominated, as on the
evidence class). The minimal-CLI class
(`causal-damping-feasibility`, evidence on request only —
`EIGENSTATE_EVIDENCE` gates the record) measures 14,544 B via C
`small` (2.28 ms) — **within** the 32 KiB budget; Rust `small` runs
353,016 B at 2.10 ms, over. No `orbital_bin` artifact exists in
tree, so the C-lowerable corpus workload stands in for the §12
first case; the shapes §12 names (propagator with evidence compiled
out, `orbital_bin` with evidence on request) are now expressible,
and the C artifacts additionally compile the JSON writer out
entirely, so the C-kernel artifact is also the ladder's
"no formatting machinery" case. The search computation itself is
unchanged in every mode; `none`/`on-request` only omit printing.

**C backend function lowering measured 2026-12-30** (same driver,
`--runs 3`): the C backend now lowers `fn` declarations — a statement
emitter (let/assign/index-assign/if/while/for/return/print), calls,
fixed-size arrays as value structs, shadow-renamed locals, and a user
`main` that runs before the searches as in the Rust backend — so the
evidence budget is met via C `small` on **12 of 13** cases at
14,536–22,816 B (medians 1.90–4.88 ms; Rust `small` over budget at
336,544–365,304 B on the same cases, medians 2.50–5.38 ms — two cases'
C medians nominally above Rust's within spawn-dominated sandbox
noise, reported rather than smoothed over). Only `orbital-design`
refused, by name at that measurement: record declarations and `@derive Memo`. C record
parity against the interpreter is asserted in
`tests/backend_conformance.test.mjs` and `tests/c_backend_fns.test.mjs`.

**C backend record lowering measured 2026-12-30** (later the same day):
record declarations now lower as value structs — parameters and returns by
value, field access on locals/parameters/call results/nested fields,
literals including empty records, whole-record assignment, and generated
fieldwise/elementwise equality helpers (the checker admits `==` on
records and arrays, and C has no struct `==`, so the helpers are what
makes that legal program lower instead of emitting an invalid cast).
Typedefs (records and arrays alike) are emitted in dependency order, so a
record holding an array or another record needs no special case. The
`representation_*` examples now produce C records identical to the
interpreter's; parity is asserted in `tests/c_backend_records.test.mjs`
and the conformance table. `orbital-design`'s C refusal narrows to
`@derive Memo` alone — then the last named blocker between the corpus and
full C parity — so the evidence footprint above stood at 12 of 13 for one
reason instead of two. The slice also fixed the interpreter's record/array
`==` (JS reference equality, always false for distinct objects) to the
structural value equality both native backends already implemented
(`valuesEqual`, `src/runtime.mjs`): a pre-existing divergence on
checker-legal programs, surfaced by the new parity tests.

**C backend `@derive Memo` lowering measured 2026-12-30** (same day): a
memoized function keeps its body under a `__es_body` name behind a wrapper
that consults a per-function cache keyed by a struct of the parameter
values (fieldwise key equality, so record/array/enum parameters key like
any other value; dynamic-array storage, process-lifetime as in the Rust
backend's default mode), and main ends with the same trailing
`{"memo":{...}}` hit/miss line both other engines print. `orbital-design`
now compiles and runs in C with search record and memo counts identical to
the interpreter's (132 hits / 120 misses over its six memoized functions);
the examples sweep is 20 exact / 7 named refusals / 0 mismatches, so every
corpus workload lowers on both backends. Footprint re-measure (`--runs 3`):
C `small` within the evidence budget on **13 of 13** cases at
14,536–26,960 B — `orbital-design` 26,960 B at a 4.19 ms median vs Rust
`small` 398,072 B at 4.01 ms (nominally above within spawn noise, as
before); Rust `small` over budget on all 13 at 336,544–398,072 B. No C
refusal remains on the corpus; the C subset's open items are now exactly the
three intent statements `observe`/`fit`/`provide` — services left the C refusal
list on 2026-12-30 (`docs/ESIR-v0.2.md` §1.39), `scope` the same day (§1.40),
and `layout` on 2026-12-30 as well (§1.41, the last construct refusal that was
not an intent statement); budgets and contracts left on 2026-12-30 (ARCH §12, M4
row), `subsample` the same day, and `certify` on 2026-12-31 (its own entry below,
widened by the transcendental enclosures of §1.42 and — the entry that made the
certificate three-engine — by `subject to` narrowing in §1.43).

**C backend `certify` lowering measured 2026-12-31**: `certify` searches are
enclosed in the emitted C. `src/codegen/c_certify.mjs` emits the reference's
branch and bound — the same outward-rounded interval arithmetic (each operation
widened one ulp at both ends via `nextafter`, division by an interval spanning
zero yielding `WHOLE`), the same min-heap keyed by each box's floor, the same
sample pattern (12 points at the root, `[0.5, 0, 1, 0.25, 0.75]` per child), the
same incumbent rule (`best >= sign*inc`, where `best` is the box's *smallest*
score — §1.55; until that section all three engines pruned on the box's largest
score and discarded exactly the boxes that were entirely better than the
incumbent, which three-engine parity could not see), the same stopping rule
(`provenGap <= tol`, with the tolerance deliberately *not* folded into pruning so
that the reported `gap` is a bound on the space rather than on the surviving
boxes, or the box budget popped once more and pushed back so the `remaining` count
is honest), the same record: `certified` with `method`,
`tolerance`, `budget`, `gap`, `boxes`, `splits`, `evaluated`, `remaining`,
`pruned_by_bound`, `pruned_infeasible`, `narrowed`, `revised`, `narrowing`
(which pass each constraint is eligible for — a profile read is the constant it
holds, so a constraint written in terms of the profile carries its inverse rule),
`status`, `objective`, `direction` and the claim sentence, digits printed by the
shortest-round-trip `eig_num_text` both backends carry rather than by `%f`.

What it certifies is the reference's own fragment: numbers, `+ - * /`, unary
minus, `abs`/`min`/`max`/`sqrt`, `pow` with a literal integer exponent, real and
int dimensions, `exp`/`log`/`sin`/`cos` through the reference's enclosure rules
over the fdlibm endpoints this backend has emitted since §1.29 (docs/ESIR-v0.2.md
§1.42), and — since §1.43 — `subject to` constraints, narrowed by the same two
passes the reference runs before sampling a box: HC4 inverse propagation over a
neutral node table both compiled backends now share (`src/codegen/hc4-ir.mjs`),
then the six-round box-consistency bisection, with the reference's own commit
rule for the two counters. (The distinction §1.29 drew still stands and is now
discharged rather than cited: an enclosure is not a scalar, so the rules were
ported, not borrowed from the host.) Since §1.44 there is nothing left for the C
backend to refuse about `certify` that the native backend does not: a profile is a
compile-time constant record, so its enclosure is a point, and the record is
threaded through the emitted enclosure functions. `certifyCBlockers` and its
`'constraints'` column value are deleted; both compiled backends refuse the same
certified searches per reason, with the same sentences. The constraint pass itself
is emitted only for a program whose certified search has constraints
(docs/ESIR-v0.2.md §1.45): the emitted source drops 23% in C and 26% natively for
an unconstrained certificate, and the binary is unchanged because both compilers
already dropped the unused statics — an audit-surface claim, not a footprint one.
`examples/certified_beam.es`
— a constrained search whose optimum sits on the constraint boundary — is
therefore a **three-engine certificate** now, compared across the interpreter,
the native binary and the C binary on the full record; `tests/certify_c.test.mjs`
pins the C certificate field for field, in order, against the interpreter across
ten programs without constraints covering all the statuses that fragment can reach
(`certified_optimal`, `certified_gap` — by default budget exhaustion at 20001
boxes and by a declared budget of 6), both directions, one to three dimensions,
an integer dimension beside a real one, `abs`/`sqrt`/`pow`/division, and `exp`/
`log`/`sin`/`cos` (whose enclosures are additionally compared bit for bit against
`src/interval.mjs` on a probe built from the same preludes), plus ten constrained
ones covering every narrowing rule, the counters they move, a root the constraints
refute and the beam example itself. Parity is not correctness, and §1.55 is the
proof: `tests/known_optima.test.mjs` checks seven programs against their closed-form
optima (and against a dense feasible grid) in all three engines, because a shared
bug passes every parity suite — three of them maximizations, the half of `sign` a
one-sided bug would leave behind (§1.57) — plus 40 random linear programs against
vertex enumeration (§1.56), a budget-limited certificate and a disjunctive one
checked against grids (§1.63, §1.64). The differential generator carries the same
idea as a shape: `certify_truth` (§1.58) generates a program together with its
vertex-enumeration optimum, so one shape in the fuzz has an oracle that is not a
second engine. This is parity, not new search power: the
boxes, the gap and the evaluation count are the interpreter's, and the honest
caveats are the interpreter's too (a run-dependent certificate over the stated
fragment; no wall-time claim here).

## 13. Crucible v2

Extend `bench/` into a corpus with a machine-readable result file. Dimensions
reported separately: T, M, E (where measurable), B (four definitions), I
(cold/incremental), V (obligations discharged vs recorded), P (declared
effort, counted in declarations changed and reviewer-visible diff size).

Corpus (minimum): integer/float arithmetic; matrix multiply; sparse linear
algebra; graph traversal; compression; a crypto primitive; physics
integration (orbital, with energy/angular-momentum drift); N-body; ray tracing;
large dependency graph with incremental updates; a reasoning/memory workload
modelled on 2501's shape; a dynamic world step modelled on hua.

Rules: identical semantics, identical inputs, identical precision
requirements, release builds, recorded tool versions, median of N ≥ 5,
Pareto output, never a single score. For Rattle, verified and unverified
configurations are reported separately. For Blood, the exact compiler version
and backend. For Eigenstate, both the program's cost and the fabric's own
overhead (search time, evidence size).

Pre-registered expectations (falsifiable):

| Dimension | Target | Falsifier |
|---|---|---|
| Incremental recomputation | ≥10× fewer recomputed nodes, one real workload | <2× on two workloads → demote I2's framing |
| Compilation | <100 ms incremental check on the example corpus | >1 s on a 1 kLOC program → revisit architecture |
| Footprint | class budgets met | any budget met only by regressing time |
| Execution | parity with optimized Rust on selected kernels | >2× slower on a numeric kernel → investigate before claiming |
| Discovery | one structural realization beating hand-written candidates | none on three workloads → demote I4 |
| Correctness | no admitted transformation changes exact-contract output | any change → block the pipeline |

## 14. Decisions frozen now

| # | Decision | Rejected alternative and why |
|---|---|---|
| 1 | The invariant is checked semantics; realizations are the searchable variable | "the program is a graph that the runtime interprets" — that is an interpreter with overhead |
| 2 | ESIR v1 is the only inter-package contract, versioned, serialisable, digested | per-backend AST walks — the reason the current backend had to be forced onto the IR |
| 3 | Edge kinds enter only with a consuming pass and a test | five edge kinds up front — decoration |
| 4 | Numeric contract (`exact` / `tolerance ε`) is explicit per program | silent reassociation — breaks the parity property that makes the repo trustworthy |
| 5 | `registered` is a one-version probation status | open-ended registration — capability by parser recognition |
| 6 | Search guarantees are derived from strategies, and unsampled claims require `certify` | "optimal" for a sample |
| 7 | Promotion is gated, logged, and reversible; exploration is offline | live self-modification — unverifiable and unreproducible |
| 8 | Claims are indexed by evidence regime A/B/C and never mixed | marketing aggregation — destroys the project's only real advantage |

## 15. Roadmap against this specification

Current state maps to: M0 done (semantics, checker, IR skeleton, refusal
matrix, and one canonical `.es` grammar),
M1 layout core is implemented (fixed arrays and indexing parity; AoS/SoA layout
with a runtime witness in **both** compiled backends since docs/ESIR-v0.2.md
§1.41), M2's exit is met (the measurement driver; Rust/C footprint profiles with
all three §12 class budgets measured; the canonical orbital `work_model`
calibrated with provenance from the benchmark-local affine fit with
disjoint candidate/round holdout, held-out ranking matching measurement;
energy wiring remains open under I5), M3 slices 1 and 2 are implemented
experimentally but the gate remains open — slice 2 widened the negative rather
than closing it (median 1.00× over seventeen workloads; §8), M4 partial
(`quantity`, `budget` and `law` enforced; `contract` needs a prover), M5 partial
(parameter/algorithm variation, the Appendix B representation pair with an
executable witness verifier, and as of 2026-12-30 the first *structural*
candidate — a cell-partitioned traversal that beats both hand-written
realizations on counted work — and, as of the same day, **three** structural
workloads, which is I4's exit condition: the cell partition, a hash-bucket
index over a linear scan, and a tolerance-bounded prefix of a decaying series,
all judged executably by `src/structural.mjs`; what stays open is recording a
structural witness in the promotion journal, which needs a second named
verifier),
M6 first evidence landed (F4 L1 finite evolution loop, gate open), M7 not started.

| Gate | Exit evidence | First three slices (PR-sized) |
|---|---|---|
| **M0 — Semantics frozen** | every construct lowers or is refused **from status**; serialised IR pinned; docs table == code table; `.es` reserved for one grammar | (a) **(done)** IR serializer + golden file; (b) **(done)** refusals derived from status — positive capability records, fail-closed default refusal, the probation rule vetoing a `registered` declaration, dead-key test (`tests/support_matrix.test.mjs`); (c) **(done)** support-matrix generator (`eigenstate support-matrix`) + CI equality check on `docs/SUPPORT-MATRIX.md`; (d) **(done)** `.es` reservation — the orbit-lab crate and historical corpus were removed in the 2026-12-30 cleanup (§Appendix A; preserved in git history), and `tests/support_matrix.test.mjs` requires every canonical `examples/*.es` and `tests/fixtures/*.es` file to parse as v0.2 |
| **M1 — Realization core** | arrays/indexing in IR and both engines with parity; layout as a space dimension with witness | (a) **(done)** `array` type, index read/write, both engines, parity in `tests/arrays.test.mjs`; (b) **(done for the native slice)** AoS/SoA codegen dimension, sparse subsample rows, interpreter/native parity and runtime witness in `tests/layout.test.mjs`; (c) differential shapes for arrays remain the broader differential-suite extension |
| **M2 — Resource-aware execution** | calibrated model on one workload whose ranking matches measurement; footprint profiles for three classes | (a) **(done for whole-program measurement)** `eigenstate measure` records T, observed RSS and B under four definitions; (b) Rust/C strip/LTO/abort/small profiles are implemented; per-class budgets are now measured where artifacts exist (`bench/footprint.mjs`, 2026-12-30: evidence class met via C on 13 of 13 cases at 14,536–26,960 B (fn, record and `@derive Memo` lowering all landed 2026-12-30 — no C refusal remains on the corpus), over budget via Rust at 336,544–398,072 B; kernel class met via C at 14,520 B (evidence:none) and minimal CLI at 14,544 B (evidence:on-request), both over budget via Rust — see §12); (c) **(done)** `bench/orbital_calibration.mjs` fits an affine logical-work-to-time model on disjoint candidates and earlier rounds, then checks held-out candidates and later rounds with measured and prediction uncertainty; the canonical orbital `cost` declaration carries that calibration with provenance (`calibration: affine-held-out`; wall-time only, machine-scoped by its provenance; energy wiring remains open under I5) |
| **M3 — Universal incremental** | I2 slices 1–2 measured; reuse counters in evidence; slice 3 remains and its precondition is unmet | (a) **(implemented experimentally; gate not opened)** constraint pruning by read-set, with the canonical-control measurements and triggered falsifier above; (b) **(implemented experimentally 2026-12-30)** subexpression memo, whose corpus-wide measurement is 1.00× median and thereby *localizes* the missing locality: the gain that exists is within one configuration (Pareto 1.71×), not across configurations; (c) cross-workload harness |
| **M4 — Laws and obligations** | I1 `quantity`, `budget`, `law` enforced; one invariant drives a search constraint | (a) **(done)** `quantity` as a type with checked constants; (b) **(done)** `budget` counted in **all three engines** — interpreter, Rust and (2026-12-30) C, one program-wide counter from `src/budget.mjs` in the same loop position, the crossing recorded and exiting 1 with the Rust backend's bytes; (c) **(done)** `law` → the invariant becomes a search constraint, with a proof obligation recorded and not discharged; **(d)** `contract` runtime-checked in **all three engines** — the C backend lowered the clauses on 2026-12-30 (body under `__es_inner`, wrapper outermost over the memo wrapper, the shared sentence from `src/contract.mjs` on stderr, exit 1; `tests/c_backend_contracts.test.mjs`), which closes its last named M4 refusal |
| **M5 — Representation Evolution** | one structural realization beats hand-written candidates with a witness | (a) **(done)** witness schema; (b) **(done)** promotion gate (I7); (c) **(exit test MET 2026-12-30; journal wiring DONE)** three distinct structural workloads pass I4's test — cell partition (446 vs 666/672), hash-bucket index (352 vs 384/496/2080), tolerance-bounded series prefix (19 vs 17 refused/65) — judged by `src/structural.mjs` with a mutation per workload that the witness must reject and with C parity on all three; **plus** the Appendix B representation pair: Cartesian ↔ elements with the executable `orbital-elements` verifier (`examples/representation_*.es`, `tests/representation.test.mjs`); and the structural side: `examples/structural_partition.es` — particle-wise summation versus a cell-partitioned traversal of one 36-particle set, searched over `cells: int in [1, 6]` — where the search returns `{cells: 3}` at **446** counted work against hand-written candidates at 666 (the reference loop) and 672 (2×2 blocking), carrying a differential witness (|partitioned − reference| = 3.6e-15 against a 1e-9 tolerance) and a box-margin safety argument. The judge is executable (`src/structural.mjs`, `npm run structural:gate`, `tests/structural_gate.test.mjs`) and fails closed; it also proves the witness *discriminates*: widening the kernel's support past the box cutoff destroys the winning realization (its differential error grows to 4.1e-3, the record's winner moves, admissible falls 6 → 3). **Journal wiring (done 2026-12-30):** a structural witness is now a promotable artifact. `src/structural-witness.mjs` builds and verifies one per workload, `structural-workload` is the second named verifier in `REPRESENTATION_VERIFIERS` (beside `orbital-elements`), and `promote --witness-verifier structural-workload` recomputes the domain, the differential, the analytic bound and the payload's returned member — refusing a bound tighter than the truth, a sample that is not the recomputation's, and a program that returns a different member than the witness claims (`tests/structural_witness.test.mjs`). I4's exit condition is met and its witness is journal-recordable; what stays open is the caveat above (each *family* is author-declared) |
| **M6 — Adaptive systems** | a workload improves its realization across runs, offline, with admission records | I7 + I5 + Crucible driver; **(first evidence)** F4 L1 finite evolution loop (`bench/evolution_loop.mjs`): rk4@4000 → rk4@1000 across generations with journal admissions — the gate remains open beyond one finite run on one workload. **(L2 slice 1, 2026-12-30)** `bench/evolution_operators.mjs`: the operator policy is evolved under a declared integer rule (credit-proportional weights, floor 1 per operator, cap 12; objective, admissible set, fitness ordering and seeds untouched by construction) — uniform policy reaches rk4@1000 in 18 evaluations, adapted `[6, 1, 1]` reaches rk4@500 in 14. **(L2 slice 2, 2026-12-30) L2's exit test is MET by measurement.** The policy is declared over three roles (`shrink`, `grow`, `swap`), which two L1 landscapes bind to their own typed operators: the orbital loop (boundary optimum — credit → `shrink`, `[6, 1, 1]` reaches rk4@500 in 14 evaluations vs 18) and the new structural bucket-index loop (`bench/evolution_structural.mjs`; interior optimum at b32, 352 counted operations with 360/368 either side — credit → `grow`, `[1, 6, 1]` reaches b32 in 24 evaluations vs 28). Distinct dominant roles `['shrink','grow']` is what opens the gate; the previous negative (`blocked_by: workloads_share_one_credit_profile`, two copies of one signal) is recorded in the driver's history rather than removed. Starving the grow role leaves the structural loop short of the optimum — tested, so the credit claim has a counterfactual. Caveat: both landscapes are author-declared families with author-declared seeds and a count-based, uncalibrated cost model; this is generality across two optimum geometries, not adaptive operation anywhere. **(L3 gate, 2026-12-30)** the rule that gated L3 is now code: `src/meta.mjs` + `bench/evolution_l3.mjs` (`npm run evolution:l3`). Three contract fields are frozen above every version (admissible set, admission rule, seeds — no meta-constraint may permit them), two are gated (objective, fitness ordering) and change only under a meta-constraint whose digest the run recorded at open time; a document arriving mid-run with a different digest is an amendment and is refused. Orderings, objectives and invariants are shipped code named by data, so a proposal can name only an ordering somebody reviewed. Measured on the M5 landscape: the structural loop's own contract (imported, digest and all) changes its ordering to "work within 1.5× of the best, then the smallest index", and the winner moves b32 (352 work) → b8 (496 work, 1.409×, inside the declared bound), both winners executed as real programs, and the admissible set unchanged — re-ranked, not re-admitted. Eleven refusals are exercised in the same run, including the scan at 2080 work (5.91× the best) and an amendment mid-run. **(L3 exit test MET, 2026-12-30)** `bench/evolution_l3_exit.mjs` (`npm run evolution:l3-exit`): the proposal now comes from the run. `bench/l3_proposal.mjs` is a declared, versioned rule — zero admission credit anywhere asks for an objective that rewards exploration (the only honest move left to a loop that cannot tell its directions apart); credit earned asks to keep the smallest realization the run *actually admitted*, with a work ceiling equal to that realization's work over the best work found, rounded up to three decimals. Two real L1 runs supply the numbers: the uniform policy climbs to b32 (352 work) and its own admissions imply a 1.091× ceiling, so the gate admits the ordering and the winner moves **b32 (352) → b16 (384, 1.091×)** with the admissible set unchanged and b16 re-executed to confirm 384; the *same* proposal is refused by a `strict-work` document (bound 1.0) — same proposer, same proposal, different document, different verdict; and the grow-starved run (`[1, 0, 1]`, zero credit, one admission) asks for `counted_work_with_exploration`, which the gate refuses as `meta-unknown-objective` under a document that does not permit the field **and** under one that does, because objectives are shipped code too. `met` is computed from those judgements, not typed in. Caveats carried with it: the proposal *rule* is author-declared and versioned (as the mutation operators are in L1 and the credit rule is in L2); the generator's proposal space is one ordering kind plus one deliberately-wrong turn, on one landscape; and two finite runs ending in a proposal are the exit test's two halves, not adaptive contract evolution |
| **M7 — Open-ended evolution** | sustained novelty under fixed rules; **no completion date promised** | capability-isolated organism execution; novelty measure; environment mutation |

Two rules for the roadmap itself: a gate is not open until its exit evidence
is in the repository (test, measurement, or documented run), and no gate may
be skipped by adding syntax.

## 16. Risks, falsifiers, and claims this project will never make

**Pre-registered falsifiers** (if these happen, the corresponding claim is
withdrawn, not reworded):

1. Failure of bit-identical parity under the admitted pipeline → I3 is
   restricted to the exact contract.
2. <2× recomputed-node reduction on two distinct real workloads → I2 is
   demoted to an optimization, not an architectural pillar.
3. No structural discovery on three workloads → I4 becomes a research note.
4. Any footprint budget met only by regressing execution time on the same
   workload → the budget is withdrawn.
5. Any promoted candidate that fails a declared obligation → I7's gate is
   proven insufficient and promotion is suspended until fixed.

**Never claimed, in any document, README, talk or commit message:**

- a speedup not measured on named hardware with recorded methodology;
- "optimal" for a sampled search;
- a calibrated cost model where none was measured;
- a runtime observation described as a proof;
- a discovery that was inside the author's own candidate generator;
- open-endedness from a finite run;
- binary-size superiority across unequal functionality or linkage;
- "orders of magnitude better than Rust/Rattle/Blood" without a Crucible
  result covering execution, footprint, compilation, correctness and effort.

**Principal risks and their mitigations:** the graph becoming an interpreter
(§10 rule); proof obligations accumulating without a prover (I1 keeps them
recorded, discharged statically only where the fragment of §8 I3 reaches);
representation search overfitting
(witness + differential domain testing); scope explosion (defer table + gate
evidence rule); the temptation to publish regime A results as regime B/C
claims (§3 separation rule).

## 17. Open questions for the owner

1. **First workload for M2/M3 measurement:** orbital propagation (already
   instrumented) or a 2501 knowledge-substrate slice (more representative of
   the intended value, more work to instrument)? This choice determines
   whether M2's first honest number is physics or cognition.
2. **Numeric contract default:** is `exact` (bit-identical, forbidding
   reassociation) the default for all programs, with `tolerance ε` opt-in?
   The recommendation here is yes, because it keeps every existing parity
   guarantee and makes approximation a declared choice.
3. **Proof ambitions:** is `contract` intentionally an obligation with no
   prover for v1, or is choosing/integrating a prover (AnTT-class or SMT)
   in scope? The specification assumes the former.
4. **`.es` vs `.eigenstate`:** adopt the unambiguous suffix for distributed
   files now, or keep `.es` project-scoped until v1 freezes?
5. **Porting order:** orbital kernel first (small, measurable, physics), or
   holonomy's persistent-document slice (exercises I2/I7 earlier)? The
   recommendation is orbital first for regime A, then a 2501/ holonomy slice
   for regime B — because A evidence is cheap to obtain and B evidence is what
   the project exists for.

---

## Appendix A — file-by-file disposition

| Path | Verdict |
|---|---|
| `src/lexer.mjs`, `src/parser.mjs` | retain; grammar frozen for v1; new syntax only with enforcement |
| `src/check.mjs` | retain, split: `core/types`, `core/dims`, `core/units` usage; remove `solver`/`certify` imports (§5) |
| `src/units.mjs` | retain; extend with `quantity` declarations (I1) |
| `src/fold.mjs` | retain; becomes the single fold (remove solver's duplicate) |
| `src/esir.mjs`, `src/esir-expr.mjs` | retain, version to v1; add edge kinds with consumers, serializer, digest, status-derived refusals |
| `src/runtime.mjs`, `src/program.mjs` | retain as the reference interpreter; budget and law enforcement are here (I1), reuse counters and evaluated-node measurement are here (I2 slice 1) |
| `src/solver.mjs` | retain; split space/bounds/strategy into `space.mjs`; constraint pruning is implemented experimentally (I2 slice 1) and subexpression memoization (I2 slice 2) begins here, witness handling remains I4 |
| `src/node-memo.mjs` | **new 2026-12-30** (I2 slice 2): per-search cache of pure scalar subexpressions keyed by their configuration read set, with the fail-closed purity plan it shares with `constraint-reuse.mjs`; interpreter-only, and it reports rather than claims (§8) |
| `src/certify.mjs`, `src/interval.mjs` | retain; extend enclosure coverage. A native branch-and-bound backend now exists: `src/codegen/c_certify.mjs` emits it in C over the reference's whole fragment (2026-12-31, §12) — algebraic, transcendental (§1.42), constrained through the shared HC4 node table (`src/codegen/hc4-ir.mjs`, §1.43) and profile-reading (§1.44) — so `certify` in C has no refusal the native backend does not have |
| `src/lineage.mjs`, `src/cache.mjs` | retain; closure keys become candidate identity (I7); add causal edges (I2) |
| `src/thermo.mjs` | retain; **is** erasure accounting under a declared-width calibration (2026-12-30): typed widths at every destructive write, per-site breakdown, `unaccounted_erasures` for sites it cannot type; the energy half of I5 stays open (`ES0409`) |
| `src/codegen/rust.mjs` | retain as reference backend behind the `Backend` interface; remove checker import (§5) |
| `src/codegen/native.mjs` | retain; add footprint profiles and measurement |
| `bin/eigenstate.mjs` | retain; add `--support --json`, `verify` (evidence replay), `promote` (I7) |
| `legacy/orbit-lab/` (frozen v0.1 Rust crate, formerly at the repository root) | **removed 2026-12-30** (cleanup); preserved in git history — the v0.2 grammar is the only `.es` dialect, and the CLI still refuses v0.1 files by name |
| `tests/*` | retain; add import-graph test, IR golden serialisation, footprint golden, witness tests |
| `docs/SYNTAX-v0.2.md`, `docs/ESIR-v0.2.md` | retain as historical normative records; v1 documents supersede by version |
| `docs/VISION.md`, `docs/ROADMAP.md`, `docs/EIGENSTATE.md`, `docs/EIGENSTATE-v0.2.md`, `docs/THESIS-COVERAGE.md`, `docs/ESIR-v0.1.md`, `docs/SYNTAX-v0.1.md` | **removed 2026-12-30** (cleanup): superseded by this document, `docs/FRONTIER.md` (ambition/frontier synthesis), and the normative `SYNTAX-v0.2`/`ESIR-v0.2` pair; preserved in git history |
| `web/` (v0.1 browser lab) | **removed 2026-12-30** with the frozen crate it served; preserved in git history |

## Appendix B — a representation switch, with its witness

Worked example (concrete, and the first candidate for M5): the two-body state
represented as Cartesian `(x, y, vx, vy)` versus as orbital elements
`(a, e, ω, M₀)` advanced by Kepler's equation.

- `D` (domain): bound orbits with `0 ≤ e < 1`, `a` within declared bounds,
  times within the declared span.
- `φ`: classical element ↔ Cartesian conversion, typed with `real<km>`,
  `real<km/s>`, dimensionless `e`.
- `ε`: maximum position discrepancy over `D` at declared resolution; for the
  element-wise propagator this is dominated by the Newton convergence
  tolerance, and is *not* the same for highly eccentric orbits.
- Witness: differential test over `D` at resolution `r` (grid + seeded
  subsample) → reported maximum error; interval enclosure of the conversion
  over each box of `D`; and the recorded `φ` digest.
- Admission: `ε ≤` the program's declared tolerance; otherwise the candidate
  is a **hypothesis**, not a promotion.

**Status (2026-12-30): implemented as the worked example, not as the M5 gate.**
`examples/representation_cartesian.es` (RK4) and `examples/representation_elements.es`
(Kepler) share one canonical case and agree on the final position to ~2e-11 km;
`src/representation.mjs` provides the `orbital-elements` verifier (recomputed
domain samples — 144 points, measured max error ~1.5e-8 km — φ round-trip,
analytic/empirical bound at ε = 1e-4 km, and execution of the retained payload),
wired to `promote --witness-verifier orbital-elements` and covered by
`tests/representation.test.mjs`. **F3 slice (2026-12-30):** the bound is
now computed per declared domain box — analytic Newton term enclosed per
cell, RK4 step-halving term at cell vertices (still a labelled empirical
estimate; a rigorous interval enclosure of the truncation term over `D`
remains future work) — and `bound.enclosure.boxEnclosures` records
outward-rounded interval enclosures of the conversion and advance maps
per cell, recomputed and containment-checked by the verifier. This is a *representational* switch with a
witness; it does not claim the M5 exit test (a structural realization beating
hand-written candidates on three workloads), which remains open.

**First structural candidate (2026-12-30): `examples/structural_partition.es`.**
Appendix B's change keeps the same computation and moves it between
representations; this one changes the *traversal*. Thirty-six particles on a
jittered 6×6 lattice interact through a compactly supported bump
(exp(−r²) − exp(−4), identically zero at r ≥ 2 km). Realization A evaluates
every pair. Realization B bins the particles into a `cells × cells` grid by
counting sort and then, for each cell pair, either evaluates the cross pairs or
*skips the pair* on the strength of the distance between the two cells' boxes.
Two constraints admit a candidate: `safe` (the tightest skipped box pair sits at
≥ 1× the support, so the skip rule is being applied outside the kernel's range)
and `exact` (the partitioned sum equals the reference sum to 1e-9). The
objective is the traversal's own count — one unit per kernel evaluation, one per
cell-pair test, one per binned particle — so no formula decides the answer in
advance.

The search over `cells: int in [1, 6]` returns **{cells: 3}** at 446 counted
work; the two realizations an author writes by hand cost 666 (every pair) and
672 (blocking into a 2×2 grid — blocking buys nothing here because a 3 km cell
swallows the whole 2 km support, so nothing is skipped). The 3×3 partition is
neither: 2 km cells skip exactly the cell pairs one cell apart, which is where
the kernel has already died, and it costs 33 % less work than the best
hand-written candidate. Its differential is 3.6e-15 (float order only) against a
1e-9 tolerance, and its exercised margin is exactly 1.0 — the tightest skip is
precisely at the support boundary, which is what the box test is supposed to
produce.

`src/structural.mjs` judges the claim without trusting the program: it
re-implements the particle set, the kernel and both realizations in JavaScript,
recomputes the whole work table, runs the interpreter and the C backend through
the CLI, and requires the record's winner, objective and prints to agree with
the recomputation. Its discrimination check is the part that matters: widening
the kernel's support from 2 to 3 while leaving the box cutoff alone — two
textual substitutions — makes the 3×3 realization's error grow to 4.1e-3, so
`exact` refuses it, the record's winner moves to `{cells: 4}` (591) and the
admissible set falls from six configurations to three. (cells: 4 survives because
its skipped pairs do happen to lie beyond the widened support — min particle
distance 3.19 km — which is the box test being conservative rather than clever.)
A witness that passed both programs would have been decoration.

**Two more workloads complete I4's exit test (same day).**
`examples/structural_index_lookup.es` changes the *access structure*: a linear
scan over 64 keyed entries versus a hash-bucket index built by counting sort,
with the search over seven declared bucket counts. The recomputed curve is
U-shaped — 496 (8 buckets), 420 (12), 384 (16), 360 (24), **352 (32)**, 368 (48),
384 (64) — so the optimum is *interior*: a finer index than 32 costs more to
build than it saves, and the perfect hash everyone reaches for is 9 % worse than
the count nobody writes. The witness is answer equality with the scan over all
64 queries. `examples/structural_truncation.es` changes *how much of the domain
is realized at all*: summing a 64-term geometric series versus summing a prefix
and stopping, with an **analytic** tail bound (2^(1−depth)) as the safety
argument and the differential as its confirmation. The search returns depth 18
at 19 counted work; the round prefix of 16 that an author writes is *refused*
(its bound 3.1e-5 exceeds the declared 1e-5), and summing everything costs 65.

`src/structural.mjs` now judges all three with one gate and reports I4's exit
test — met — together with its caveat in the same block: each structural
*family* is author-declared, and what the search supplies is the member no
author wrote. Each workload also carries a mutation that its own witness must
reject: widen the kernel past the box cutoff (winner 3 → 4), truncate a bucket
scan to its first entry (winner 32 → 64, admissible 7 → 1), tighten the
tolerance four orders of magnitude (winner 18 → 32, admissible 5 → 2). A gate
whose witnesses survive their own mutations would be reporting decoration.

**The structural witness now promotes.** `src/structural-witness.mjs` turns each
workload's witness into the shipped `representation-witness-v1` schema and adds
the second named verifier, `structural-workload`, beside `orbital-elements`:
`promote --witness-verifier structural-workload` rebuilds the domain from the
declared member, recomputes every probe, checks the recorded numbers are the
recomputation's, requires the analytic bound to cover the measured differential,
and executes the candidate's program to require it returns the member the
witness claims. A structural change is journaled as a `representation` candidate
because that is the axis the journal has for "same observable, different map";
the witness is what says the observable did not move. The partition bound is
worth stating precisely, because it is the one place where a bound that looked
analytic was not: the box argument makes the skipped terms *exactly* zero, but
the remaining summation order differs, so the witness carries Higham's
γ_(n−1)·Σ|t| re-association bound (4.0e-12 against a measured 3.6e-15) as well.
A witness that had claimed bound 0 would have been refused by its own verifier.

What this does not claim: any wall-time result.
Every objective is counted work under an uncalibrated model
(`calibration: "none"`), and the C and interpreter runs agree to the last
printed digit on all three workloads.

Note what this buys and what it does not. It buys: fewer propagator
evaluations, an exact conservation structure, and a *checkable* claim that the
change preserves the declared observable. It does not buy: permission to call
the result "the same computation". The evidence record says
`representation_changed: Cartesian → elements, φ digest …, max error 3.1e-9
km over D`, which is a sentence a physicist can audit and a marketing
department cannot inflate.
