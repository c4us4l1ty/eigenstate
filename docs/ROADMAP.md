# Eigenstate Completion Roadmap

> **Reconciliation (2026-12-29, per `docs/ARCHITECTURE-v1.md` Appendix A):**
> this is the v0 orbit-lab staged plan, retained as history. Planning authority
> for the repository moved to `docs/ARCHITECTURE-v1.md` — its §15 maps the
> M0–M7 gates to what exists today, and its §3 separates the evidence regimes.
> The M0/M1 "DONE" markers below are **v0 orbit-lab gates**, not the v1 gates;
> read this document for the v0 gate definitions and evidence, and do not
> extend it.

**Status:** staged plan · **Current implementation:** orbit-lab v0 proof-of-concept · **No calendar estimates**

This roadmap defines what “complete” means for Eigenstate without confusing a useful programming language with the separate 2501 `.es` implementation track. It is a sequence of evidence gates: a later stage starts only when the earlier one has demonstrated enough value to justify its cost.

## North star

Eigenstate is being built to describe **bounded design spaces**—families of implementations with explicit laws, permitted variations, constraints, target profiles, objectives, and reproducible evidence—and to help find the small number of variants that matter.

Completion is not “the compiler can rewrite itself” or “the language can express anything.” Eigenstate v1 is complete when it is a stable, useful tool in real projects: a programmer can declare a meaningful design space, evaluate its candidates, understand why each passed or failed, and reproduce the result on a supported target. The language must demonstrate value against an ordinary Rust workflow, not merely duplicate it in new syntax.

## Scope boundaries

- **Implementation language:** Rust.
- **Initial users:** Project 2501's orbital simulation and the Helicity browser/game work; later, other projects with comparable design-space problems.
- **First source suffix:** `.es` in a project-scoped association. **Recommended unambiguous suffix:** `.eigenstate` for files distributed outside a controlled workspace, because `.es` is already used by JavaScript and Erlang tooling.
- **Initial target:** deterministic Rust-hosted evaluation using existing kernels. Native/WASM and graphics targets are later gates, not assumptions.
- **Explicitly not a v1 requirement:** a self-hosting compiler, a new operating system, direct-to-silicon code generation, arbitrary recursive self-modification, network replication, unlimited memory, or claims about consciousness.

## Application feedback and scope guard

Helicity maintainers identified a useful future application: treat one entity's multiple scale/frame representations (for example, element set, integrated state, and catalogue row) as a bounded design space; make frame-boundary invariants and round-trip error explicit; emit ship-consumable evidence tied to a target profile and measurement; and compare measured objectives with a per-profile Pareto front. This is a candidate validation workload for Eigenstate, not a change to the 2501 `.es` track or a commitment to new syntax.

The order remains evidence-led: first establish whether Eigenstate adds value over direct Rust for the current pilot; then ground any frame-ladder experiment in transformations and workloads that actually exist in Helicity. Reports should explain the selected representation and its evidence without claiming general validity. Pareto analysis is appropriate only when objectives are measured and comparable within a named profile. No entity/affordance/event-bus DSL or GPU code generation is planned. Eigenstate remains a bounded design-space and evidence tool that may support the broader 2501 research direction; it does not itself deliver an autonomous, continually learning, self-modeling system.

## Milestones and exit gates

### M0 — Prove the design-space thesis with a real kernel · **DONE, narrow pilot**

**Built:** the evaluator parses line-oriented `.es` declarations (multiple files per CLI invocation), pins Helicity at a fixed Git revision, and runs two existing Earth two-body solvers: universal-variable propagation and Dormand–Prince with `J2 = 0`.

**Current evidence:** twenty-two Rust tests pass locally (twenty-one unit tests plus one CLI integration test), including a ten-file syntax conformance corpus; parser whitespace/comments, candidate-argument order, duplicate declarations, domain rejection with source lines, missing declarations at EOF, two period-return cases, aggregate serialization, and a real integrator no-progress failure with peer-result retention are covered. A two-file CLI run yields two cases and four admissible candidate rows. A stricter second case demonstrated a retained passing candidate beside a rejected candidate with a recorded reason. A JSON report records source identity, the pinned kernel revision, inputs, limits, and method-specific counters. There is no wall-clock claim and no ranking of unlike counters.

**Still open:** the pilot is not a general compiler, the v0.1 contract is limited to the current parser subset, and its value over Rust-only tests has not yet been demonstrated. Rust 1.88 was used locally; the declared Rust 1.83 minimum passes the Eigenstate CI workflow on the current branch.

**Gate to proceed:** keep this case as a regression baseline; do not call the language useful or complete on the strength of this one example.

### M1 — Freeze the v0 language contract · **DONE FOR THE PILOT SUBSET**

The pilot-scoped contract is in [`SYNTAX-v0.1.md`](SYNTAX-v0.1.md). Its grammar now matches parser behavior for ASCII horizontal whitespace, comments, and either candidate-argument order. The document specifies declaration roles, evaluation order, units, hard requirements, and the boundary between observations/tests and proofs or external measurements. Domain and missing-declaration diagnostics carry source/EOF lines. Twenty-one tests pass, including a ten-file accepted/rejected syntax corpus. This closes M1 only for the current two-body pilot subset; it does not freeze the eventual Eigenstate language.

**Exit evidence:** the parser and conformance fixtures agree on accepted/rejected declarations; wrong units, law/variation mismatches, duplicates, malformed syntax, and invalid domains fail with actionable source-aware diagnostics. Any new grammar construct reopens this contract review before implementation.

### M2 — Make the evaluator a real finite design-space engine · **CLI OUTCOME MODEL IN PROGRESS**

The CLI accepts multiple independent `.es` files as a finite case matrix. Candidate statuses distinguish `admissible`, constraint `rejected`, and execution `failed`; case/report outcomes cover all-admissible, partial, no-admissible, and execution-failed runs. CLI integration coverage checks passing, partial, no-admissible, actual solver-failure, malformed, refused, unsupported, and unreadable inputs. Bad inputs are typed case records (with source fingerprints when readable) and do not erase sibling evidence. Repeated identical input is asserted byte-stable.

A direct Rust-only executable now evaluates the same Kepler case using hard-coded Rust inputs, the same two Helicity adapters, limits, and measurements—without `.es` parsing or the Eigenstate evaluator. CI compares its machine-readable report with the Eigenstate report for input/limit parity, candidate outcomes, correctness metrics, and method-specific counters. This is an initial protocol control, not evidence of incremental value: it covers one case and makes no effort or performance comparison. The 2501/Helicity frame ladder, target profiles, and multi-objective Pareto analysis remain future hypotheses; do not add syntax for them until grounded in real workloads and comparable measurements. Rust 1.83 CI passes; cross-platform behavior remains untested.

**Deliverables:**

- typed candidate/configuration data rather than string dispatch scattered through the runner;
- per-case and aggregate outcomes, with failed, refused, and unsupported cases distinguished;
- a versioned machine-readable report that records inputs, constraints, candidate parameters, source/compiler/kernel identities, and all results;
- Pareto filtering only for comparable, explicitly declared objectives; otherwise report incomparable metrics without ranking;
- reproducible test fixtures for a passing design, a rejected candidate, a no-admissible-candidate result, and malformed input.

**Exit gate:** the same input and pinned toolchain produce the same correctness report; every candidate gets an outcome; no failed candidate is silently dropped; a negative test demonstrates a real rejection reason.

### M3 — Establish the orbital-kernel reference suite

Broaden the current two-body comparison using cases already motivated by Helicity's source and tests: short and long propagation, forward and backward propagation where supported, near-circular and near-parabolic regimes, and documented overflow/non-convergence boundaries. Keep the universal-variable solver and numerical integration as distinct methods with separate limits.

**Deliverables:**

- test cases with independently justified expected values or invariants;
- an ordinary Rust-only baseline implementing the same evaluation protocol (a one-case parity control now exists; extend it alongside selected cases);
- method-specific operation counters, plus any common counters that can be justified;
- real timing only on named hardware/runtime profiles, with build, workload, sampling method, and uncertainty recorded;
- a written result explaining whether Eigenstate reduced mistakes or evaluation effort, found a useful candidate, or failed to add value.

**Exit gate:** all selected cases have declared domains and references; no algorithm is treated as ground truth merely because it is called the reference; the comparison can honestly conclude “no winner” or “not comparable.”

### M4 — Deliver Eigenstate v0.1 for one real project workflow

Make the design declaration reusable enough that Helicity can use it beyond a demonstration file. Do not move the physics algorithms into Eigenstate; keep domain kernels in their host library and make the boundary explicit.

**Deliverables:**

- a documented Rust adapter/interface for host-provided candidate implementations;
- reusable laws, case sets, constraints, and evidence reports;
- robust CLI behavior and nonzero exit codes for invalid declarations or failed acceptance gates;
- versioning and compatibility policy for declarations and reports;
- CI on the declared minimum Rust version, pinned source dependencies, formatting, linting, and regression tests.

**Exit gate:** at least one nontrivial Helicity workflow is driven by `.es`, its outputs are reproducible, and an equivalent Rust-only workflow is retained as a baseline. Evidence must show a real advantage (fewer errors, easier candidate comparison, or a materially useful candidate), or the language scope must be reduced.

### Helicity product track — make the world meaningfully interactive · **VISION CAPTURED; ENGINEERING NOT STARTED**

The Helicity ambition is that every player-addressable element can participate in a meaningful interaction and causal chain. This is stronger than making every object clickable and does not require simulating every atom at full detail every frame.

This track runs alongside Eigenstate milestones; it is not a compiler feature to invent in isolation. Start by tracing one real player action across affordance, preconditions, kernel state transition, downstream effects, feedback, and replay. Use that concrete slice to decide whether Eigenstate should express or validate any part of the design space.

**Exit gate for an interaction slice:** outcomes and refusals are observable and state-consistent; consequential effects propagate and replay; distance/LOD abstractions preserve declared outcomes within stated bounds; idle systems avoid unnecessary work; tests and device measurements support responsiveness claims. “Clicked and animated” alone does not pass.

### M5 — Test the multiscale-world requirement against actual code

The current Helicity source inspected for the pilot does not contain the stated 4,000-light-year position simulation. Do not claim this milestone is complete until that path exists in a project and can be measured.

**Prerequisite:** identify the real data, coordinates, transformations, query workload, and required precision across local and galactic scales.

**Possible Eigenstate contribution:** statically distinguish units and reference frames, declare precision/error budgets, compare hierarchical or origin-relative representations, and report where each representation is valid. These are hypotheses to test, not promised features.

**Exit gate:** a real workload spanning multiple scales has independently justified error bounds and test data; Eigenstate prevents at least one demonstrated class of unit/frame/precision mistake or materially improves the search for a viable representation. If ordinary Rust types and tests perform equally well, do not add bespoke language machinery for this use case.

### M6 — Add target profiles and portable execution only when needed

Helicity's browser, WASM, WebGL2, older Android, and integrated-graphics requirements are distinct targets. The evaluator must not substitute software-renderer timings for device measurements.

**Possible sequence:** native host profile → WASM profile → WebGL2-compatible shader or compute path, only where an actual kernel benefits from it. Keep simulation semantics separate from presentation and preserve target-specific evidence.

**Exit gate:** each supported target has a compatibility test and a measured resource profile on representative real hardware; unavailable features fail clearly or select an explicit fallback. Do not call a backend portable based solely on successful compilation.

### M7 — Governed evolution of designs (post-v1 research)

Only after candidate evaluation, lineage, and evidence are reliable should Eigenstate explore automated or agent-proposed structural variation.

**Required foundations:** isolated candidate builds, capability-restricted evaluation, immutable production versions, origin/lineage tracking, explicit promotion, rollback, resource limits, and a record of which tests and measurements admitted a candidate. Separate the authority to propose, evaluate, and promote.

**Not an exit criterion:** unrestricted self-modification, autonomous replication, self-generated goals, or any claim of subjective experience. Those are separate research problems, not features implied by an evolving compiler.

### M8 — Public release and ecosystem recognition

A public release requires a stable specification, tested compiler package, examples, migration/version policy, and reproducible build instructions. Editor support and global file association are separate deliverables.

**Editor status:** this repository has project-scoped VS Code association and local VS Code/Sublime syntax support. The `.es` mapping must remain scoped to avoid hijacking JavaScript, Erlang, or locale files. `.eigenstate` is the safer global association.

**GitHub Linguist:** defer a PR until the language has a stable syntax, representative sample files, a classifier strategy for `.es`, and enough independent public usage to satisfy Linguist's current published threshold. A one-line extension claim is not a responsible registration while the extension is ambiguous and the language is a new project.

**Exit gate:** clean installation from documented instructions, stable versioned syntax, editor behavior verified on fixtures, public examples outside this repository, and any external registry contribution supported by its current rules.

## Definition of Eigenstate v1 completion

Eigenstate v1 is complete when all of these are true:

1. **Language contract:** versioned grammar and semantics; diagnostics and conformance tests.
2. **Useful design spaces:** multiple cases and declared alternatives, hard requirements separated from objectives, explicit candidate failures.
3. **Trustworthy evidence:** reproducible reports tie results to source, candidate, dependencies, toolchain, target, test input, and measurement method.
4. **Real integration:** at least one meaningful workflow in an actual Project 2501/Helicity codebase uses Eigenstate, with a Rust-only baseline and documented evidence of incremental value.
5. **Target truth:** every supported target is stated narrowly and validated; no unmeasured performance or portability claims.
6. **Usability:** documented CLI, installation, tests, editor support, and compatibility policy.
7. **Safety boundary:** no active self-rewriting; future evolution proceeds through isolated, reviewed, rollback-capable candidates.

## Progress journal

### 2026-12-29 — Offline I4/I7 candidate and promotion foundation

`src/promotion.mjs` now provides write-once candidate artifacts, origin/source
and lineage digests, explicit admission decisions, named test and measurement
evidence, and a SHA-256-chained promotion/rollback log with deterministic
replay. The CLI adds `candidate`, `promote`, `rollback`, and `verify`, using
`--promotion <dir>` separately from a program's durable `store`. Representation
witnesses carry canonical map/domain/differential/bound records and require an
executable verifier through the library API; the CLI refuses representation
promotion without one. `docs/PROMOTION-v0.1.md` pins the format and its limits.

This is a foundation, not the M5/I4 exit gate: no structural candidate has been
proposed or shown to beat hand-written candidates, no autonomous evolution has
been added. Retained source payloads and executable behavior records now cover
byte-identical interpreter and Rust promotion/rollback fixtures; real-workload
Crucible integration remains open.

### 2026-12-29 — Phase I checker + Phase III native-compile gate (v0.2 track)

The general language (`src/*.mjs`) gained the first concrete deliverable
demanded by the research direction: an Eigenstate-native program that
compiles to an independently executable binary, reproduces the
interpreter's verified result exactly, and agrees with a hand-written
optimized Rust counterpart — while demonstrating two capabilities the
Rust-only workflow lacks.

**Built:**

- `src/check.mjs` — static checker: name/arity/record resolution, numeric
  promotion (explicit `Cast` nodes shared by both engines), and
  dimensional types (`real<km>`, `real<km^3/s^2>`, …) enforced across
  arithmetic, calls, assignments, and returns. Specification:
  [`SYNTAX-v0.2.md`](SYNTAX-v0.2.md).
- Minimal `record` types (the state abstraction's seed) in parser,
  interpreter, checker, and codegen.
- Real Rust codegen for the design-space core: space structs, samplers
  that reproduce the interpreter's enumeration bit-for-bit at a given
  resolution, constraint predicates, objective, mode reduction, limit,
  and a JSON evidence record per search. Constructs without a lowering
  (`admit`, `race`, services, stores, `len`, `push`, …) are refused by name
  instead of being silently emitted as comments (the previous behavior).
- Resolution-aware `int` sampling, shared verbatim by interpreter and
  backend (previously `int` dimensions enumerated every integer).
- `src/codegen/native.mjs` — prefers a system `rustc`, falls back to the
  `@rustbin` packages, resolves `--out` against an explicit cwd, and
  builds at opt-level 2.
- `examples/orbital_design.es` — analytic Kepler vs. fixed-step RK4
  written in Eigenstate itself, dimensionally typed throughout, with
  energy-drift (≤1e-9) and trajectory-agreement (≤1e-3 km) constraints
  and a least-work objective. `bench/orbital_rust_counterpart.rs` is
  the hand-written control; `examples/orbital_wrong_units.es` is the
  refused dimensional-error variant.
- `bench/crucible_orbital.mjs` (`npm run crucible`) — interpreter vs.
  Eigenstate binary vs. Rust counterpart on identical declared physics.

**Measured evidence** (2026-12-29, Linux x86_64 sandbox, Node 22,
rustc 1.88.0 via `@rustbin`; re-run `npm run crucible` to reproduce):

- Result parity at resolution 16: all three engines select
  `analytic`/100 steps/work 5, with identical total/admissible counts
  (34/33; the single rejection is RK4 at 100 steps). The search probe
  (`mode all`) shows RK4 becomes admissible at 344 sampled steps.
- Interpreter ≈ 4.0 s vs. compiled binary ≈ 6 ms median process time
  including startup — interpreter-bound by async evaluation, reported as
  a local observation, not a language claim. No speedup over the Rust
  counterpart is claimed; parity of the *selected configuration* is the
  claim, and it holds.

**Not yet done (next gates, in order):** incremental/dependency-aware
recomputation (the strongest remaining performance hypothesis: avoid
re-running propagations across constraint/objective/evidence checks);
multi-objective Pareto with separate objectives and target profiles;
MLIR/LLVM lowering investigation (Eigenstate keeps its own semantic IR
first — the checked, annotated AST is that seed); GPU/WASM targets.
The v0.1 orbit-lab crate itself is unchanged by this work; its Rust 1.83 CI
gate remains the authority for that dialect. The npm `@rustbin` Cargo 1.88.0
toolchain was also used here for `cargo test --locked` (22 tests passed).
`bin/cargo.mjs` exposes that resolver for legacy commands, and the browser
evaluator uses the same resolver in `src/codegen/native.mjs`.

### 2026-12-29 (later) — Incremental gate: `@derive Memo` pure-function memoization

The dependency-aware recomputation hypothesis (§4.4 of the research
direction) now has a first, measured instantiation: explicit, checker-verified
memoization of pure functions. The orbital search evaluates two constraints
and an objective per configuration; before this change every RK4 grid was
integrated once per constraint that read it and every Kepler solve repeated
up to four times.

**Built:**

- `@derive Memo` semantics in interpreter and native backend: canonical
  argument keys (records by sorted fields), clone-on-return value semantics,
  in-flight dedup in the interpreter so concurrent objective scoring cannot
  duplicate a miss — hit/miss counts are therefore deterministic and
  identical across engines.
- Checker purity analysis over the user-function call graph: memoizing a
  function that transitively prints, admits/observes, mutates (`push`), or
  calls a service is a compile-time error.
- Evidence plumbing: `report.memo` + `report.function_calls` in the
  interpreter, a trailing `{"memo":{...}}` JSON record in compiled binaries.
- The orbital propagator stack annotated (`final_state`, `rk4_state`,
  `analytic_state`, `kepler_solve`, both drift functions); Crucible gains a
  no-memo A/B variant and cross-engine memo-parity checks.

**Measured evidence** (2026-12-29, same sandbox profile; `npm run crucible`):

- Results identical with and without memo (same chosen configuration,
  counts, and objective); per-function memo stats identical between
  interpreter and native binary.
- Propagator executions: **117 → 18** in the recorded Crucible run (RK4
  integrations 33 → 17 — one per sampled step count; Kepler solves 84 → 1 —
  one per distinct case).
- Interpreter time at resolution 16 in that run: ≈4.83 s → ≈2.41 s. Native
  wall time remains process-startup-bound (≈5 ms), so the claim is execution
  counts and interpreter time — no native speedup is claimed at this scale.

**Honest boundary:** this is call-graph memoization, not general
self-adjusting computation: there is no dependency graph, no change
propagation through mutable state, and caches are unbounded per run. It
covers the dominant redundancy in *pure search workloads* (the shape of
every design-space evaluation we have). General incremental state remains
future work behind its own gate.

### 2026-12-29 (later still) — Profiles + multi-objective Pareto gate (v0.2 track)

The M6-adjacent `P` and `O` components of the bounded-design-space model
now have a first implementation: searches can run under a named **target
profile** (declared finite constants, optionally dimensioned, read in
constraints/objectives as `profile.<field>`), and declare **multiple named
objectives** compared by Pareto dominance instead of a scalarized score.

**Built (both engines, interpreter ≡ native):**

- `profile` declarations; checker requires finite compile-time constants,
  refuses `profile.<field>` reads a search's declared profile cannot
  satisfy, and refuses `mode one` with more than one objective.
- Multi-objective search: vector scoring, non-dominated front selection,
  full named objective vectors in evidence; legacy scalar `objective`
  kept as the first objective for compatibility.
- `examples/pareto_thermal.es`: resistance vs material tradeoff — a
  nine-point front at resolution 8 where no scalarization is honest.
- The flagship orbital example now carries `workstation` and `phone`
  profiles. Phone bounds were sized from measured probe values (RK4 at
  100 steps: energy drift 2.8e-8, agreement 1.7e-3 km), landing between
  the two profiles' admissible counts (workstation 33/34, phone 34/34).

**Measured evidence** (2026-12-29, same sandbox): full suite **66/66**
(incl. 8 checker tests, 3 interpreter Pareto/profile tests, 2 native
parity tests); Crucible **PASS** with the profile-carrying orbital
example; interpreter/native fronts byte-identical on the thermal case.

**Honest boundary:** profile fields are compile-time constants only (no
target detection, no resource measurement); Pareto selection is exact
over the enumerated set — no stochastic or surrogate-guided search; the
front is reported in enumeration order, not pruned incrementally.

**Post-gate audit (same day, pre-merge):** an adversarial
interpreter-vs-native probe over edge cases the happy-path tests missed
found and fixed four divergences: NaN objective ranking (JS sort placed
NaN points first under minimize; Rust `partial_cmp` treated NaN as equal
to everything) — now NaN ranks worst in both engines and serializes as
`null` in native JSON instead of bare `NaN`; direction-aware comparison
had the same flaw inverted for `maximize`; huge integer-valued literals
(1e308) threw in codegen despite a checker Cast to real — now emitted as
f64 literals; and same-named profile/`cfg` fields with conflicting types
across profiles/spaces were union-typed by declaration order — now a
checker error. Regression tests added in all three suites (75 total);
the only remaining probe difference is by design (the raw interpreter
API is lenient where the checker-enforcing CLI/codegen refuse).


### 2026-12-29 — H0: audit-driven consolidation (soundness, evidence, ESIR spec)

An external architectural audit of this repository was checked claim by claim
against the code rather than accepted. Most of its falsifiable findings
reproduced; three were fixed in code and the rest were recorded as specified
gaps in a new semantic-IR contract, [`ESIR-v0.1.md`](ESIR-v0.1.md).

**Reproduced defects, now fixed:**

- **The checker was not fail-closed on builtins.** `abs("hello")`,
  `sqrt(true)`, `floor("x")`, `sin("x")`, `pow("x", 2)` passed
  `eigenstate check` with no diagnostic, because `checkBuiltinCall` mapped a
  non-numeric argument to `{base:'any'}` without calling `err()`. Those
  programs then failed inside rustc (native) or produced NaN (interpreter).
  Numeric builtins now refuse a *known* non-numeric argument; `any` is still
  tolerated where the checker genuinely cannot decide (opaque declaration
  bodies). Indexing is no longer such a place: fixed arrays are typed, checked
  and lowered, so an index expression has a real element type.
- **`min` was unparseable.** `min` was in the lexer's reserved-word set, so
  the documented `min(a, b)` builtin could not be called at all while
  `max(a, b)` worked. Removed from the keyword set; the checker's `min` path
  had been dead code for `min` for the life of the feature.
- **A candidate could win on a score the evidence could not represent.**
  `maximize 1.0/(cfg.k-1)` selected the `+Infinity` point and both engines
  printed `"objective":null` for the winner. Non-finite objectives (NaN and
  ±Infinity) now refuse the search in every mode with one message shared
  byte-for-byte by both engines:
  `non-finite objective value for objective '<name>' at configuration index <N>; search refused`.
  A compiled binary emits `{"space":…,"error":…}` and exits 1.

**Evidence terminology (breaking, deliberate):** the `proofs` field became
`constraint_results` in the interpreter report, the native JSON, and the CLI.
A predicate that returned true on a sampled configuration is a runtime result;
`SYNTAX-v0.1.md` already said so, and the field name contradicted it. Entries
carry `evidenceKind: "runtime_check"`.

**Specification (not implementation):** `docs/ESIR-v0.1.md` defines the
semantic IR the audit asked for — data model, transformation semantics with
composition and declared equivalence, a three-valued type lattice with the
fail-closed rule, evidence classification, search-strategy guarantees
(`D_sampled` vs `D`), typed cost models, and compiler interfaces — together
with a status table mapping every entity to what actually exists here.
Nothing in it is claimed as built, and §13 lists what would make ESIR v0.2.

**Audit findings accepted but not fixed, now stated in the docs:** dimensions
do not convert units (`km` vs `m` shares dimension `L`; magnitude mismatch is
undetected); the reference example's `work()` charges one Newton iteration as
one RK4 acceleration evaluation without declaring that equivalence, so its
selection is optimal *under an uncalibrated work model*; `trajectory_fidelity`
is a differential test against the program's own analytic solver, not an
independent reference; the search is exhaustive grid enumeration whose result
is optimal over sampled points only; `steps` is a dead dimension for the
analytic solver; Pareto selection is O(n²·m) over fully materialised
candidates; there is no dependency graph, no cost-model typing, and no
lineage.

**Suite:** 83/83 (was 75) after replacing three NaN-ranking tests and the
1e308 overflow test with refusal tests, and adding checker fail-closed and
`min`/`max` coverage; Crucible PASS unchanged. The earlier journal entry
describing "NaN ranks worst / serializes as null" is superseded by this one.

### 2026-12-29 — H0b: bug hunt (differential fuzzing before merge)

A hunt over the merged H0 state, using a differential harness that compiles
random and curated programs for both engines and compares printed output,
search evidence, exit codes and error text. Roughly 400 generated programs
(numeric expressions and design-space searches over int/real/bool/enum
dimensions, resolutions 1-8) plus ~70 curated edge cases. Every divergence
below reproduced before being fixed; all are covered by regression tests.

**Fixed — checker accepted, engines disagreed or rustc refused the program:**

- **Bool design-space dimensions were undeclarable.** `b: bool` did not
  parse (the grammar demanded bounds) and `b: bool in [false, true]` failed
  the checker ("bounds must be compile-time constants"), while both samplers
  already enumerate `[false, true]`. Bounds are now optional for `bool` and
  ignored; the checker skips bound validation for them.
- **Literals were typed by value, not spelling.** `1.0` and `1e21` were
  `int`, so `1.0 * 1e21` emitted `1i64 * 1e+21f64` (rustc E0277), `-0.0`
  became `-(0i64)` and lost its sign, and an integer literal larger than
  `i64` printed different digits in each engine. Literal base now follows
  spelling first, then range; adopting an `int` position still requires the
  value to fit `i64`.
- **Printing disagreed for any value outside JS `String()`'s habits.**
  `print 1e21` gave `1e+21` vs `1000000000000000000000`; `1e-7` gave `1e-7`
  vs `0.0000001`; `-0.0` gave `0` vs `-0`; infinity gave `Infinity` vs
  `inf`. `print` is now specified as Rust's `Display` for f64 and the
  interpreter implements it (`formatNumber`), so *all* numbers — including
  non-finite spellings — print identically.
- **Printing a record** produced `[object Object]` in the interpreter and
  Rust's `Debug` form natively; **printing a void call** or binding one
  (`let x = v()`) passed the checker and failed inside rustc. All three are
  now checker errors.
- **`% 0`**: a literal divisor was a rustc hard error, a computed zero was
  `NaN` in the interpreter and an unlabelled panic natively. A literal `% 0`
  is a checker error; a computed zero is `integer modulo by zero` at runtime
  in both engines (the native backend now calls a guarded `eig_mod`).
- **`main` with parameters** was accepted; the interpreter printed
  `undefined` and the native build failed with E0061. Refused.
- **The `eig_` prefix was not reserved.** A user function named `eig_mod`
  collided with the new runtime helper (rustc E0428). Declarations and
  dimensions beginning with `eig_` are now refused by name.
- **Signed zero in integers.** `-((0 % 7) % 7)` printed `-0` in JavaScript
  and `0` in Rust; integer-typed results canonicalize zero to `+0`. Native
  JSON also normalizes `-0.0` to `0.0`, matching `JSON.stringify`.

**Suite:** 99/99 (was 83) with new checker, interpreter and native-parity
tests for each item; Crucible PASS unchanged; fuzz seeds 1-7 clean after the
fixes.

**Still divergent by design** (documented, unchanged): `min`/`max` with NaN
operands, `i64` overflow in optimized builds, signed-zero memo keys, and the
interpreter-only constructs the backend refuses by name.

### 2026-12-29 — ESIR v0.2: the semantic layer exists (gate 1, partly)

`docs/ESIR-v0.1.md` §13 gate 1 asked for `src/esir.mjs` with a total mapping
from the checked AST. That now exists, together with gates 2, 3, 4 and 6.
`docs/ESIR-v0.2.md` is the ledger; this is the journal of what was measured.

**Built:**

- **`src/esir.mjs`** — `buildEsir(ast)` projects records, spaces, profiles,
  transforms (parameters, return type, `memoized`, `calls`, `effects`,
  `serviceCalls`), constraints (`cfg`/`profile` reads), searches (constraints,
  objectives, mode, limit, granularity, strategy, guarantee), cost models,
  and the set of *inert* declarations into one deterministic JSON document.
  Dependency edges come from the call graph; `obligations` lists every claim
  the program makes with a status and a discharger.
- **Totality (S2).** An unmapped statement or expression kind **throws**.
  Two tests inject synthetic kinds and assert the throw. This is the mechanism
  that would have caught `admit` reaching the Rust backend as a comment.
- **Status printing (S1).** `eigenstate check` prints a status per declaration
  and a summary line; `eigenstate esir [--json]` prints the whole graph.
  `capability`, `scope` and an unused `cost` model print `registered` and each
  produces a `declared_semantics` obligation with `discharger: "none"`;
  `quantity` (`statically_checked`) and `budget`, `law`, `contract` and `store`
  (`runtime_checked`, both engines) no longer do.
- **Evidence classification and provenance.** Both engines now emit
  `classification` per eigenstate (`runtime_check`) and, per search,
  `strategy` (`exhaustive_enumeration`), `guarantee`
  (`optimal_over_sampled_points`) and `provenance`
  (`backend`, `esir`, `resolution`, `profile`, `source`).
- **Cost-model typing (C-3).** New `cost <name> { unit: "…" calibration: "…" }`
  declaration and `cost <name>` clause in `eigenstate`. Undeclared models are a
  checker error; absent a model the objective reports
  `unit: "uncalibrated"`. The flagship example declares `work_model` with
  `calibration: "none"`.
- **Differential testing in-repo (gate 6).** `tests/generator.mjs` emits nine
  shapes of program from a seed — arithmetic, control flow, records, strings,
  recursion, dimensional signatures, memoized chains, searches, and deliberate
  refusals. Memoized programs must match on hit/miss counts as well as stdout.
  `tests/differential.test.mjs` compares byte-identical stdout for non-search
  shapes, the complete evidence record for searches, and the checker message
  for refusals. 16 seeds run in `npm test`; `npm run fuzz N` runs N. A failing
  seed reproduces with one line against `tests/generator.mjs`.

**Bug found by the new harness and fixed:** the engines emitted *different
evidence shapes* for the same run — the interpreter nested `checks[]` per
constraint, the native backend flattened one entry per check. Numbers agreed,
so nothing caught it. The native backend now emits the identical record, with
one predicate function per check evaluated exactly once (deriving
`allSatisfied` from an extra conjunction call doubled evaluation and broke memo
hit counts, which the memo-parity test caught within the same hour).

**Suite:** 118/118 (was 99). Crucible PASS, `RESULT PARITY` and `MEMO PARITY`.
Fuzz: seeds 1-300 across all nine shapes, 0 divergences, ~90 s.

**Second finding, same harness:** the interpreter reported `cost_model: null`
for an unchecked AST while the native record carried the model — the checker
resolves the model onto the declaration and the interpreter trusted it. The
interpreter now falls back to the runtime registry, so both records agree
whether or not the caller ran `check`.

**Not done, and now tabulated** in `docs/ESIR-v0.2.md` §3: the Rust backend
still consumes the AST, not ESIR (gate 1's exit condition is unmet); only one
search strategy exists (gate 5); proof obligations are discharged for the analysed
fragment only (§ESIR 1.22) and recorded, never consumed, outside it;
unit conversion, lineage/incremental invalidation and non-enumerative search
remain absent. The differential generator does not yet emit records, recursion,
strings or dimensional arithmetic — the next gate, because the H0b hunt found
three bugs in exactly that region.

### 2026-12-29 — second search strategy: named, seeded, and reflected in the guarantee

`docs/ESIR-v0.1.md` §8 (S-1..S-3) asked for a strategy interface and "at least
one strategy that is not grid enumeration". Both now exist.

**Surface:** `strategy grid` (default) or `strategy subsample <k>` inside an
`eigenstate` block. The checker refuses an unknown name, a `subsample` without
a positive integer literal count, and a `grid` with a count — the sample size
decides what the evidence means, so it is folded at check time.

**Semantics:** `subsample` selects k distinct indices of the enumerated space
by Floyd's algorithm over a splitmix64 stream with a fixed seed. The same
algorithm and seed are implemented in `src/solver.mjs` and
`src/codegen/rust.mjs`, so the engines examine the same k configurations; the
differential suite asserts identical `considered`, identical `sample`, and
identical chosen configurations.

**Evidence:** `strategy` is the strategy's name. `guarantee` is derived from it
and never asserted by the program: `optimal_over_sampled_points` for a full
grid, `best_of_k_sampled_points` for a sample of k. A new `considered` field
separates "points the space contains" from "points the strategy looked at", and
`sample: {k}` records the budget. `eigenstate esir` prints both with the
guarantee.

**Tests:** 122/122 (was 118). New: strategy validation (four refusal cases),
determinism and distinctness of the draw, ESIR strategy/budget/obligation
wording, and a tenth generator shape (`strategy`) that runs both strategies
through the engine comparison. Fuzz seeds 1-200 with the new shape: 0
divergences. Crucible PASS unchanged.

**Not claimed:** `subsample` still materialises the whole enumerated space
before drawing from it, so its memory is O(total); it is a cheaper *evaluation*
budget, not a cheaper enumeration. And no strategy yet offers a guarantee
stronger than the grid's — there is no branch-and-bound, no interval arithmetic,
no adaptive refinement.

### 2026-12-29 — the effects region: a documented asymmetry, now an enforced contract

The generator emitted no program containing `admit`, `observe`, `fit` or
`replay`, so the one place where the two engines are *supposed* to disagree was
only covered by two hand-written tests. Two shapes close that:

- **`effects`** — programs using `admit`, `observe`, `fit`, `replay` (and the
  `store` a replay needs). The contract is asymmetric on purpose: the
  interpreter must execute the program, and the native backend must refuse to
  compile it while naming **every** construct it cannot lower. A compiler that
  starts accepting one silently is the H0b defect returning; a refusal that
  stops naming the construct is how it would hide.
- **`enum_search`** — enum dimensions with a variant named as a literal in a
  constraint (`cfg.kind != slow`), previously exercised only by the orbital
  example.

Suite: 122/122 with both shapes in the default seed set. Fuzz seeds 1-200
including the new shapes: 0 divergences, and the refusal messages named the
expected construct in every case. Crucible PASS unchanged.

### 2026-12-29 — services become reachable; `scope` becomes a refusal

Probing the last uncovered constructs turned up that `service` was not merely
"interpreter-only" — it was *unreachable*, and its bodies were only partly
meaningful:

- **`db.get(3)` did not resolve.** The checker registered the signatures and the
  interpreter registered a method table, but identifier resolution never
  consulted it: every service call died with `Unbound identifier 'db'`. A
  service is now a value (its method table), so calls reach the implementation.
- **Sibling calls failed twice over.** `twice` calling `get` was `unknown
  function 'get'` at check time and `Unknown function 'get'` at runtime. Sibling
  methods are now in scope inside a method body, in both the checker (installed
  only for that service's check, so services may reuse method names) and the
  interpreter (bound into the method's environment). A method that shadows a
  top-level function or builtin is refused, because a bare call would otherwise
  mean two different things in two places.
- **ESIR did not see services at all**, so a program with one violated the
  totality rule by omission. `services` is now a module entry (methods with
  resolved signatures, `runtime_checked`), and every service carries a
  `capability_gating` obligation with status `registered` and `discharger:
  none` — the call is ungated, and the IR says so.
- **`scope` failed at runtime, not at check time.** `Unhandled declaration kind:
  Scope` meant a program that merely declared a scope could not run, with no
  diagnostic naming the scope. It is now a checker error that names it and says
  why: executing the body while ignoring its capabilities would imply
  enforcement that does not exist; skipping it silently would drop code the
  author wrote.

Also fixed in the harness while adding the service/scope cases:

- **A refused fixture that never parsed.** The dimension-mismatch case was
  written as `quantity length { km: real<km> }`, which the grammar rejects, and
  a `catch { continue; }` skipped it — so for several seeds the "refusal" test
  was asserting nothing. The fixture uses a typed signature now, and a refused
  case that fails to parse is a hard failure.
- Each `effects` variant (admit, observe, fit, replay, service, all) is
  generated at least once, asserted by a coverage test.

Suite: 131/131 (was 122). Fuzz seeds 1-250: 0 divergences. Crucible PASS.

### 2026-12-29 — the backend contract becomes IR data (gate 1, honest half)

Gate 1's exit condition — "the Rust backend consumes ESIR nodes, not AST nodes,
with byte-identical output" — could be reached two ways: port expression
emission to an IR expression tree (a large rewrite with real regression risk),
or take the spec's own §10.3 rule that *a backend's supported subset is data*.
The second is now done, and the first is left explicitly undone rather than
half-done:

- **The refusal table moved into the IR.** `src/esir.mjs` owns
  `BACKEND_SUPPORT` (refused kinds and builtins) and
  `backendRefusals(ast, backend)`: first-use order, deduplicated, plus the
  range-used-as-value check. `src/codegen/rust.mjs` lost its private walker
  entirely — `UNSUPPORTED_KINDS`/`collectUnsupported` are deleted — and
  `compileRust` refuses from `ir.support.native.refused`. The user-visible
  message is unchanged, because the tests assert on it; only the decision moved.
- **Every IR states its own coverage** as
  `support.native = { refused, lowered, inert }`, and `eigenstate esir` prints
  it. `eigenstate compile --support prog.es` prints the same three lines and
  exits 0 without a Rust toolchain: whether a program can be lowered is a
  property of the IR, not of the build machine.
- **Search metadata now comes from ESIR**: objective names, strategy, its
  guarantee, the sample budget, and the declared cost model with unit and
  calibration. `compileRust` also requires the checker's annotations
  (`decl._name`, `ir.module.searches`), so an unchecked AST is refused instead
  of silently compiled.
- **Expression bodies still travel as the annotated AST.** Arithmetic, calls,
  casts, field access and statement sequencing are emitted by walking AST nodes.
  A backend could therefore *decide* what it supports from ESIR alone, but not
  yet *emit* a program from ESIR alone. Both documents say this in those words.

**Measured, not asserted:** a copy of `src/codegen/rust.mjs` at `651e5a3` and
the IR-driven version emit byte-identical Rust for `orbital_design.es` (17 945
chars), `design_space.es` (7 561), `pareto_thermal.es` (8 578) and a new
`tests/fixtures/cost_and_strategy.es` (7 099 — a declared cost model plus
`subsample 5` plus `mode pareto`, a combination no example covered).
`tests/codegen_snapshot.test.mjs` pins all four as scrubbed golden files in
`tests/snapshots/`, with `--update` as the only way to change them; it is part
of `npm test` now.

Building that harness paid for itself immediately: the fixture, which no
example resembled, exposed a temporal-dead-zone bug in the new codegen
(`irSearch` read before its declaration in the JSON-evidence block) that every
existing example would have missed. The snapshots were generated before the
metadata rewiring and matched byte-for-byte afterwards, which is exactly the
signal the gate asked for.

Suite: 133/133 (was 131). Fuzz seeds 1-250: 0 divergences. Crucible PASS with
`RESULT PARITY` and `MEMO PARITY`.

### 2026-12-29 — `subsample` stops materialising the space (and a silent fallback dies with it)

The gate table had been saying two things at once: `subsample k` evaluates k
points, and it builds the whole space first. Both were true, which meant
`considered: 3` over `total: 6975757441` was a number the search could report but
never survive. Fixed in both engines:

- **The space is indexable.** `indexSpace(space, resolution)` computes `total` as
  the product of per-dimension sample sizes and decodes `configAt(i)` from the
  position — last dimension fastest, keys in dimension order, so order and
  serialisation are unchanged and the evidence bytes do not move.
  `enumerateSpace` is now a wrapper over it, which is why the two cannot drift.
- **Rust decodes instead of building.** `fn eig_sample_<space>() -> Vec<EigSpace>`
  is gone; each space emits its per-dimension value lists plus
  `eig_grid_len`/`eig_grid_at`. `total` uses `checked_mul`, and the interpreter
  refuses a space above 2^53 rather than pretend a position is exact.
- **Measured:** 8 real dimensions at resolution 16 (17^8 = 6,975,757,441
  configurations), `strategy subsample 3` — 56 ms interpreted, 3 ms compiled,
  identical `total`/`considered` and identical winner. Pinned by a parity test
  that compiles the binary and one that does not.

**Two bugs the work exposed.** The first was in the new Rust decoder: it divided
the index before the struct expression read it, so every field of every
configuration got the same (already-divided) position. `design_space` went from
705 admissible configurations to 729 — every one admissible — and the parity
suite caught it within a minute of the emission compiling. Each dimension's
position is now captured before its division.

The second is older and more serious. The first version of the 17^8 test ran the
interpreter *without* `checkProgram` and ran out of memory: the solver read
`decl.strategy`, which only the checker creates, and silently fell back to
`grid`. Any caller that skipped the checker got an exhaustive search while the
program said `subsample` — harmless while spaces were small, unbounded here.
`strategyOf(decl)` now reads the declared strategy, refuses an unknown name or a
non-integer count, and keeps the checker's job as validation rather than as the
only route to the right semantics.

Suite: 138/138 (was 133). Fuzz seeds 1-250: 0 divergences. Crucible PASS.

### 2026-12-29 — capability gating: from a confession to a check

The gate table had one entry that read as an apology: every service carried a
`capability_gating` obligation with status `registered` and `discharger: none`,
because `capability` was recorded and never enforced. Capability is now
load-bearing, and the discharge is real:

- **Syntax.** `service db requires [net] { ... }` and `fn f requires [net] ->
  int { ... }` (either side of `->`), with `requires []` meaning "holds
  nothing".
- **Semantics.** Top-level `capability` declarations are the program's root
  authority — there is no ambient authority beyond them. A service's `requires`
  list gates every method call on the caller holding all of it; a function's
  `requires` list is both what its body holds and a precondition for entering it.
  A `requires` list that names an undeclared capability is refused at the
  declaration, and a gated call from a body that does not hold it is refused at
  the call site with the fix in the message.
- **Amplification was refused, not documented.** The first cut made `requires`
  only a narrowing of the callee's own authority, which let `fn main requires
  []` call `fn gated requires [net]` and *create* authority on entry. The
  precondition closes it: `function 'gated' requires capability 'net', which
  function 'main' does not hold`.
- **The interpreter repeats the check.** `eigenstate run` checks first, but
  `evaluateProgram` is a public entry point, so a caller that skips the checker
  gets the same error instead of authority the program never declared — the same
  rule `strategyOf` now follows for search strategies.
- **ESIR tells the truth per service.** Gated: `statically_checked` /
  `discharger: checker`, note naming the held set. Ungated: `registered` /
  `none`, note saying the calls are ungated. A `capability` declaration stays in
  the inert list, with a note that its *name* now gates calls while its grants
  remain unenforced.
- **`requires` lowers to nothing.** A check-time property must not change the
  emitted program; `tests/fixtures/capability_gate.es` is snapshotted, so a
  single changed byte in the generated Rust fails the suite. (A compiled program
  cannot reach a gated service anyway: the backend refuses `service` by name.)

Two parser details found while building it: `requires` is a KEYWORD token
(contracts use it), and `optPunct` returns nothing, so `if (!this.optPunct(','))`
silently broke every `requires [a, b]` list with two or more names — caught only
because a test asked for a *repeated* name and got a parse error instead of a
diagnostic.

Suite: 148/148 (was 138). Fuzz seeds 1-250: 0 divergences. Crucible PASS.

### 2026-12-29 — the expression tree lands: gate 1 is done, not "approached"

Gate 1's exit condition is "the Rust backend consumes ESIR nodes, not AST nodes,
with byte-identical output to today on the existing suite". Two PRs ago the
backend read ESIR for structure, metadata and its own support contract, but
emitted every expression by walking the checker-annotated AST — the boundary was
precise and it was short of the gate. It is now closed.

- **`src/esir-expr.mjs`** lowers expressions and statements to a normalized tree:
  `num`/`str`/`bool`/`ident`/`enumlit`/`const`/`cast`/`unary`/`binary`/`field`/
  `recordlit`/`call`/`builtin`/`svcmethod`/`range`/`index`, and
  `let`/`assign`/`expr`/`print`/`return`/`if`/`while`/`for`. Types ride on the
  nodes, so the backend never asks "what was this annotated with?".
- **`Ident` and `Call` are disambiguated at lowering, not at emission.** The AST's
  `Ident` is a local, an enum variant, `PI`, or a record name; its `Call` is a
  function, a builtin, or a service method. Those were four and three decisions
  scattered through codegen; they are now one place.
- **`src/codegen/rust.mjs` reads only the IR** — bodies, predicates, objective
  expressions, dimension bounds (folded), records, profiles, transforms' memo
  flags. `cfgFieldsOf`, the local `foldConstant` usage and the last `ast.decls`
  reads are gone.
- **`refusal` stays data on top of a complete description.** `admit`, `observe`,
  `fit`, `replay`, `refuse`, `provide`, services, index and range all *lower*;
  they are refused by `support.native`, which is a backend decision rather than a
  hole in the IR.

**Measured.** Byte-identical Rust against a copy of the AST-walking generator
(`c5e5bee`) on five programs — 17 954 / 7 521 / 8 538 / 7 032 / 426 chars — with
the already-committed golden snapshots matching unchanged. And the strong form:
`compileRust` given the IR plus an AST with **no declarations** emits the same
bytes, which is the check that fails the moment anything in codegen reaches back
into the AST.

Two things fell out of the work. `foldLimit` only accepted bare literals, so
`real in [-1.0, 4.0]` produced IR bounds of `null` and the backend refused a
program the interpreter ran — found immediately by the parity suite, fixed by
moving constant folding into `src/fold.mjs` where the IR can share it without
importing the solver (which imports the IR). And writing the totality test
revealed three things the language does not have: `as` is only the objective
naming syntax, never a cast operator; there are no array literals; and a record
literal requires an uppercase record name, so `record point { … }` can be
declared but never constructed.

Suite: 154/154 (was 148). Fuzz seeds 1-250: 0 divergences. Crucible PASS.

### 2026-12-29 — a search that proves something about the points it skipped

Every strategy so far returned a selection over evaluated configurations and
said so: `optimal_over_sampled_points`, `best_of_k_sampled_points`. For a space
with real dimensions that is a statement about finitely many points out of
uncountably many, and no amount of resolution changes the kind of claim.

`strategy certify <tolerance> [<box budget>]` changes the kind. It is branch and
bound over interval enclosures: partition the space into boxes, enclose the
objective over each box with outward-rounded interval arithmetic, and discard a
box only when the enclosure proves nothing inside it can beat the best
exactly-evaluated feasible point found. When no box survives, the reported point
is optimal within the tolerance over the **whole space**. When the budget runs
out first, the surviving boxes still bound the truth from below and the report
carries that proven gap — `certified_gap` — rather than the optimism of a
finished search.

- **`src/interval.mjs`** — interval arithmetic, outward-rounded one float per
  operation, with a tight square (the dependency problem is what decides whether
  this converges or merely runs).
- **`src/certify.mjs`** — the enclosure evaluator (three-valued logic for
  constraints: an undecided line is not evidence against feasibility), box
  splitting, a min-heap best-first queue, and the claim text the report carries.
- **`src/solver.mjs`** — `certify` as a third strategy, with the sampling half
  and the enclosing half kept separate: an incumbent is always a point the
  interpreter really ran, and a proof is always a statement about a box.
- **Refusals, at check time.** A user function call, `%`, or a builtin outside
  `abs`/`min`/`max`/`sqrt`/`pow` has no interval form, so a certified search over
  it is refused with the construct quoted. `mode one` and one objective only: a
  Pareto front has no single gap. The native backend refuses the strategy by
  name (`compile --support` lists it) rather than emitting a grid search the
  source did not ask for.

**Historical measurements from this entry.** `examples/certified_beam.es` — minimise the section area `h·w`
subject to `h³w ≥ 2e-4` — certifies area `0.0043105` at `h = 0.21553, w = 0.02`
with a **proven gap ≤ 1e-5**, in 109 boxes and 335 exact evaluations. The
analytic optimum is `h = 0.01^(1/3) = 0.215443`, `area = 0.0043088`; the
certified value sits above it by less than the tolerance, which is the claim. The
same space at resolution 16 is 289 grid points returning the best of 289 with no
statement about the rest; at resolution 100 it is 10 201 and still cannot say how
far from optimal it is.

A dense-feasible-disk bowl certifies a zero objective at exactly `(0.5, -0.25)`
in **21 boxes**. A `budget 4` run on the same space reports `certified_gap`
0.005 with incumbent 0.005, and the true optimum 0 satisfies `inc - gap ≤ 0` —
the bound is honest even when the search is not finished. `x > 2` over `[0, 1]`
is `proven_infeasible` in one box. These earlier beam and budget figures are
retained as history; the dated HC4 result below supersedes them for the current
certificate.

Suite: 169/169 (was 154). Fuzz seeds 1-250: 0 divergences. Crucible PASS.

### 2026-12-29 — units: a conversion the engines cannot disagree about

Dimension types shipped with a hole big enough to drive a unit through: `km` and
`m` are both dimension `L`, so `let total = a + b` with `a: real<km>, b: real<m>`
type-checked and then added 1 to 500. Every answer in this repo about what the
checker buys you was, on this one axis, wrong.

The behaviour was a decision, not a derivation, so it was asked for. The answer
taken was **strict**: never coerce. What that means in practice:

- **Where a type declares a unit, the checker converts.** A `let`/assignment
  annotation, an argument, a return, a record field, a space dimension's bounds,
  and both sides of a comparison insert exactly one multiplication by a
  compile-time constant — a `Convert` node in the tree, `factor =
  from.scale/to.scale` from `src/units.mjs`'s table (`m=1, km=1e3, s=1, min=60,
  kg=1, g=1e-3, N=J=W=A=V=1`). `real<J>` and `real<N*m>` share a scale and insert
  nothing, so a spelling difference with no scale difference costs zero.
- **Where it does not — `+` and `-` — the program is refused**, with the fix in
  the message: `cannot combine real<km> and real<m> — same dimension, different
  units; convert one of them first, e.g. 'let b_in_km: real<km> = b'`. Exactly one
  unit normally survives a sum; picking it silently is a guess about intent.
- **A unit with no known factor is refused** (`cannot convert real<L> to
  real<m> — no known conversion factor for 'L'`), never treated as 1. An `int`
  target refuses a scaling conversion rather than truncating.
- **One multiplication, four lowerings**: the interpreter
  (`Number(x) * factor`), ESIR (`{k:'convert', factor, from, to}`), Rust
  (`((a) * 1000.0f64)`), and the certified search, which scales each converted
  interval *outward* (`nextDown(lo·k)`, `nextUp(hi·k)`, swapped for `k < 0`) so a
  constraint written in `km/min` is still enclosed soundly rather than declared
  un-enclosable. Evidence prints the check as authored (`cfg.x / cfg.t >= 1
  km/min`), because the AST keeps the source text.

**Two silent unit bugs found on the way, both fixed here.** `parseUnit`'s
group branch lost signs and exponents — `(km/s)^2` parsed as `L*T*^*2`, a
dimension named `^`, and `m*(km/s)` flipped the time exponent. And unit
*strings* were composed by concatenation, so `km/s` divided by `km` was spelled
`km/s*km` (1e6) instead of `1/s`. Composition now rebuilds from factor/exponent
pairs and cancels; when the flat grammar cannot express the result
(`1/(kg*m/s^2)`) the spelling is `null` and the scale — all the conversion code
uses — stays exact. Both are pinned by tests in `tests/units.test.mjs` (20
tests), alongside byte-identical interpreter/native output for converted values,
a unit-typed search compiled natively, and a `certify` run over a converted
constraint (`certified_optimal`, gap 0).

**Measured.** `examples/units_and_conversion.es` — a space whose dimensions are
declared in `km` and `min`, one constraint compared against `1 km/min`, one
against `600 m` — returns the same configuration, objective and evidence record
from the interpreter and from its compiled binary (289 configurations, 241
admissible, `{"distance":0.6875,"time":0.1}`, objective `0.1`); its golden Rust
snapshot shows the conversions as literal multiplications. Under `strategy
certify 0.001` the same space is `certified_optimal` with gap 0 in one box.
`examples/units_mixed_refused.es` shows the refusal.

Suite: 189/189 (was 169). Fuzz seeds 1-250 across thirteen shapes: 0
divergences. Crucible PASS.

**Not built, and written down rather than implied:** offset units (`degC` has no
multiplicative identity in this model), a conversion *function* to call
explicitly (a conversion exists only where a type declares one), unit inference
for printing, and any implicit rescaling anywhere. One parser ambiguity is
documented rather than solved: after a unit-suffixed literal, a known unit name
after `/` or `*` continues the unit, so a variable named exactly `s`, `m`, `g`,
`N`, `A`, `V`, `W` or `J` in that one position is read as a unit.
`tests/units.test.mjs` pins the rule and `SYNTAX-v0.2` §3 states it.

### 2026-12-29 — lineage: a result knows what it is a function of

`Dependency` was the last entity in ESIR v0.1 §3.1 marked *partial: no graph, no
invalidation*, and it was the next horizon item for a practical reason: without
it, "reuse this result" is a promise nobody can check.

**A digest per declaration, a digest per closure.** `src/lineage.mjs` hashes a
canonical projection of each declaration — checker annotations and
checker-inserted `Cast`/`Convert` wrappers removed, checker-resolved fields
(the default strategy, the resolved cost model) removed, keys sorted — and folds
each declaration's digest into the digests of everything it references, computed
over strongly connected components so recursion terminates. Two properties are
load-bearing, and each has a test that the obvious implementation would fail:

- **transitive** — changing a leaf three edges from the search (`gain`, called by
  `scorer`, called by `within`) moves the search's key;
- **not "the whole file"** — changing `main`, which no search reaches, does not.

The second is the one that makes the cache worth having: a key that hashed the
file would pass the first test and quietly recompute everything forever.

**Reuse is exact; a miss explains itself.** `src/cache.mjs` stores each search's
result under the digest of *(closure, resolution, tool identity)* and reuses it
only on equality — no time-based staleness, no filename heuristic, no "probably
unchanged", because each of those returns a number that was true of a different
program. Because the entry keeps the per-declaration digests it was computed
from, a miss is reported in the author's vocabulary, not as "stale":

```
cache: 0 reused, 1 computed (/tmp/cache)
  orbital#0: profile workstation changed
  orbital#0: resolution changed (16 → 8)
```

A cache entry that will not parse, or whose contents disagree with its own
filename, is an error (`CacheError`, exit 1) rather than a silent recompute —
a corrupt cache is exactly where "just compute it again" hides a bug in the
cache. A `CacheError` also stops the run instead of being collected with search
failures: the reuse decision itself is what became untrustworthy.

**A bug this gate caught in itself.** Digests were first taken over the tree the
checker hands back, which meant the same file keyed one way through the CLI
(which checks first) and another way when solved directly — the cache simply
missed. `sourceShape` now removes exactly what the checker adds (annotations,
`Cast`/`Convert`, resolved defaults), and a test requires a checked and an
unchecked parse to key identically.

**Measured.** `tests/lineage.test.mjs` (20 tests): formatting/comment stability,
leaf and profile invalidation naming the declaration, resolution invalidation
naming both values, reuse when an unreferenced function changes, identical
content at another path reusing (the path is not part of the digest; provenance
is relabelled to the file being run), corrupt and tampered entries both refused,
two searches in one file invalidating independently, and a reused result
byte-identical to the computed one once the `cache` block is stripped.

Suite: 209/209 (was 189).

**Not built, and stated in ESIR-v0.2 §1.15:** *candidate* lineage in ESIR's
sense (parent candidate, transformation history, promotion state) — what exists
is declaration lineage; a per-module graph (the language has no imports); and
pruning (content-keyed entries are forgotten by deleting the directory).
Lineage inside the evidence record landed afterwards and is described below.

**Lineage in the evidence record (same day, after the store layer).** Each search
record now carries the block the cache keys off, so a run's JSON answers *what is
this result a function of*: `lineage` holds the key, the search's own closure
digest, and every declaration that digest folds in with its own digest. The
resolution is the only part added when the record is produced — everything else
comes from the IR, which is what lets the compiler bake the identical block into
the binary instead of shipping a digest implementation. `tests/lineage.test.mjs`
asserts the recorded key *equals* `searchKey` (the cache key), that a leaf three
edges away moves it while an unreferenced function does not, that a reused result
carries the same block as the computed one, and that the IR/record split holds.
`tests/differential.test.mjs` compares the field across both engines, and the
golden Rust snapshots pin it. Suite: 368/368.

**Bugs found by hunting (same day, after the lineage slice).** Seven, each with the
test that keeps it found:

1. `compile --out tool.v2` failed inside rustc — the crate name is taken from the
   scratch source's file stem, and the stem kept the dot (`invalid character '.'
   in crate name`). The stem is now an identifier; a leading digit too.
2. `compile --out` into a directory that does not exist reported rustc's
   *"couldn't create a temp dir"* — a sentence about the compiler's scratch space.
   It now names the output path and the missing directory, before rustc runs.
3. A store directory the file system refuses (`--store` naming a file, a log path
   that is a directory) reached the user as a Node exception **with a stack
   trace**, from inside `mkdirSync`. Both engines now exit 1 with one sentence
   naming the store and the path; only the trailing reason is the host's.
4. **A lowered budget reused a cached result** computed under a higher one, and
   reported a winner for a run that is refused as a budget crossing. A budget is
   program-wide, so it belongs to every search's closure — it was in none.
5. `replay log` inside a constraint did not put `Store:log` in the search's
   closure, so a store edit could not invalidate a result that reads its head.
6. `solve` printed *"(no eigenstate directives found)"* when a search failed,
   telling the author there is no search in a file that has one.
7. Generated Rust warned `non_upper_case_globals` for every lowercase store name
   (`EIG_STORE_log`); the crate-level allow covers it now, because the name is
   generated rather than written.

Suite: 368 → 375, fuzz re-run at 400 seeds with 0 divergences.

### 2026-12-29 — `scope` runs, and authority narrows instead of being written down

`capability` gave the language a static property of the call graph, and `scope`
was the construct that could have made it a *runtime* one. It was refused
because running a body while ignoring its capabilities would have implied an
enforcement that did not exist. The fix was not a sandbox: it was to make the
grant load-bearing.

**What the checker does now.** A `scope` holds exactly the capabilities its
grant names — never more, even when the program holds more — so a gated call
inside it is refused unless the grant covers what the callee requires, with the
scope named in the message and the fix spelled out:

```
service 'db' method 'get' requires capability 'net', which scope 'narrow' does
not hold; add 'requires [net]' or widen the enclosing 'requires' list
```

The body is type-checked with `held` narrowed to the grant; the surrounding
authority is restored afterwards. Structure closes the widening holes: a scope
cannot nest inside a scope or a function body, so there is no inner grant to
widen outward, and a grant may only name a capability the program declares, so
there is no authority to manufacture.

**What the interpreter does now.** `evaluateProgram` runs top-level scope bodies
in source order after every declaration is registered, against a service
registry built from the grant: a service is present iff all of its required
capabilities are granted. An unchecked AST therefore gets
`Unbound identifier 'db'` where the checker would have reported the same call —
skipping the checker may change whether a program runs, never what it means.

**What the report says.** `module.scopes` carries the grant and the body's size,
and the declaration prints `statically_checked` rather than `registered` — the
old status would have described a body that was checked as one that was parsed
and ignored. `examples/capability_scope.es` is the program the docs point at, and
`tests/examples.test.mjs` pins it as *not* lowerable, because both native
backends refuse `scope` by name.

**Found while writing the tests:** `codeFor` mapped the new attenuation message
to `ES0601` ("no engine executes it") only because the old refusal text matched
first; with the refusal gone the same sentence is `ES0502`, the authority family
it always belonged to. The test now asserts that equality instead of a literal
code, so the two gate messages cannot drift apart again.

Still absent, and named in ESIR-v0.2 §3 and SYNTAX §4.6b: delegation by value, a
grant passed as an argument, revocation, and any backend that emits a scope body.

Suite: 408/408, fuzz 5/5, Crucible PASS (native 4.07 ms vs interpreter 2.10 s).

### 2026-12-29 (later) — HC4 inverse constraint propagation

The earlier box-consistency item is now implemented in both engines for the
bounded arithmetic comparison subset in `src/hc4.mjs`: numeric `cfg` variables,
constants, unary minus, `+`, `-`, `*`, `/`, and squares. Unsupported boolean,
profile, and builtin forms stay on the forward path. `narrowed` still counts
bisection halvings; `revised` counts inverse coordinate tightenings. The current
beam run is 55 boxes, 173 exact evaluations, 13 revisions, and a proven gap of
0.000009114583333334064; `tests/certified_parity.test.mjs` requires the
interpreter and emitted Rust certificates to agree exactly. The same bowl with
budget 4 reports `certified_gap` 0.3125 with incumbent 0.3125; `x > 2` over
`[0, 1]` remains `proven_infeasible` in one box. This is a pruning improvement,
not a measured wall-clock speedup or a general proof for arbitrary expressions.
The next inverse-rule extensions are additional builtin enclosures. The shared
native transcendental enclosure is recorded in the following entry, not treated
as a claim of open-ended evolution.

### 2026-12-29 — native transcendental scalar and certificate parity

The emitted Rust backend now lowers `exp`, `log`, `sin` and `cos` in both exact
evaluation and certified interval enclosures. `src/codegen/fdlibm.mjs` embeds the
V8 fdlibm translation used by the interpreter rather than relying on the host
Rust libm; the trigonometric phase test is conservative when a critical point
cannot be placed unambiguously. `tests/native_parity.test.mjs` covers the
known one-ulp scalar cases, `tests/certified_parity.test.mjs` compares complete
certificates for all four builtins, and `tests/certified_search.test.mjs` adds
critical-point edge containment checks. This closes the native transcendental
asymmetry; it does not advance the M5 representation-evolution or I4/I7 gates.

## Working order

**Now:** M0 and the pilot-scoped M1 contract are complete. Typed per-candidate, per-case, aggregate, and input outcomes are covered, and a direct Rust-only control has begun with one parity-checked Kepler case. The Rust 1.83 CI parity/provenance gate is green on this branch; assess what the declaration/report workflow actually improves versus ordinary Rust before broadening the orbital suite or adding the Helicity frame ladder. Keep frame/profile/Pareto work tied to existing transforms and real comparable measurements. The unimplemented 4,000-light-year path (M5), extra backends (M6), and governed evolution (M7) remain later work.

**v0.2 track (2026-12-29):** checker + native compile gate, the
incremental (memo) gate, the profiles/Pareto gate, the H0 soundness /
evidence consolidation, ESIR v0.2 construction, certified search, unit
conversion, and declaration lineage with exact-digest reuse all landed the same
day, followed by the persisted store and by lineage inside the evidence record —
so the compiled binary's JSON carries what each result is a function of, not the
interpreter alone. Next, in dependency order: (a) branch and bound outside the
interpreter, so the one guarantee in the system is not interpreter-only, plus
constraint propagation and enclosures for the rest of the builtin surface
(`exp`, `sin`, `cos`, `log`) — **the first two are done**: the emitted backend
runs branch and bound and proves the same bound (`certified_parity.test.mjs`),
and both engines enclose `exp`/`log`/`sin`/`cos` through the embedded V8 fdlibm
scalar translation and matching outward-rounding rules; constraints now narrow
boxes as well as pruning them (box consistency, both engines, reported as
`narrowed`) — HC4
inverse propagation is now implemented for the supported arithmetic subset in
both engines, with unsupported forms still on the forward path; (b) a
backend that is not Rust, now that the IR is actually sufficient — **the first
one exists**: `src/codegen/c.mjs` emits C99 for the grid path from `ir.module`
alone and refuses the rest by name, with `tests/backend_conformance.test.mjs` as
the kit a third backend must pass; (c) `scope`, the last construct whose
capabilities were *recorded* rather than enforced — **done**: a scope runs in the
interpreter with its grant as the authority, the checker refuses a gated call the
grant does not cover, and the report prints `statically_checked` instead of
`registered` (`examples/capability_scope.es`, ESIR-v0.2 §3). Delegation by value
and revocation stay named as absent. The offline candidate/witness/promotion
journal is now the next foundation slice; its executable representation verifier
and real-workload admission evidence remain before any structural M5 claim.
MLIR/LLVM investigation comes after those semantic foundations, not before,
since a downstream backend cannot compensate for a missing semantic layer.
