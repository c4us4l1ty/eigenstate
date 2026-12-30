# Eigenstate — thesis coverage audit

**Date:** 2026-12-29 · **Audited brief:** "EIGENSTATE — Designing a New
Computational Substrate" (the thesis). **Method:** every element of the thesis
mapped to this repository; verified by command where verification is possible;
dispositioned as **done / partial / spec'd-not-built / missing→now-dispositioned
/ deferred-with-trigger** where it is not. Evidence is cited as file, test, or
command output measured on this checkout — not paraphrased.

The engineering commitments themselves live in `docs/ARCHITECTURE-v1.md`
("ARCHITECTURE-v1" below). This document audits that they cover the thesis,
records the coverage gaps that existed, and lists the remaining work queue.
It answers the thesis's closing task: *"turn this architecture into a rigorous,
implementation-level specification for your actual Eigenstate repository,
identifying precisely what to retain, replace, introduce and defer."*

---

## 0. Verification log (this checkout, today)

| Command | Result |
|---|---|
| `npm ci --ignore-scripts` | 3 packages (`@rustbin` Cargo 1.88.0 + rustc 1.88.0 + rust-std), 0 vulnerabilities |
| `npm test` (full suite, native parity included) | **500/500 pass** in ~137 s |
| `npm run test:fast` (no toolchain path) | **346/346 pass** in ~30 s |
| `node --test tests/certified_search.test.mjs tests/certified_parity.test.mjs` | **23/23 + 15/15 pass**, including HC4 feasible-point preservation and exact native certificate parity |
| `npm run --silent cargo -- test --locked --manifest-path legacy/orbit-lab/Cargo.toml` | **22/22 pass** using npm `@rustbin` Cargo 1.88.0 |
| `npm run crucible` | **PASS** — result parity: interpreter = Eigenstate native = hand-written Rust counterpart; memo parity (per-function hits/misses identical across engines). Representative machine-specific run (2026-12-29): interpreter 3076.4 ms; Eigenstate native 4.17 ms and hand-written Rust 4.12 ms, both including process startup; propagator executions 117 → 18 with `@derive Memo` (interpreter A/B: 5770 → 3076 ms). Timings vary and are observations, not a speedup claim |
| `node bin/eigenstate.mjs doctor` | interpreter ready, ESIR v0.2.0, C backend ready (cc), native backend ready via `@rustbin`; lowered/refused lists printed from the IR |
| CI (`.github/workflows/eigenstate.yml`) | Rust 1.83 fmt/clippy/`cargo test` + report-provenance assertions; Node 22 `npm ci && npm test`; dimension-refusal and orbital compile-and-run checks; Rust-only-baseline comparison |
| GitHub Actions PR #25 | Both the Node-native and Rust 1.83 jobs pass on the push and pull-request runs, including report provenance and the Rust-only baseline comparison |

Numbers move with the suites; re-run before quoting. Nothing here claims a
speedup over optimized Rust: the Crucible's Rust counterpart is rustc output of
both, so the measured claim is **parity**, not advantage (ARCHITECTURE-v1 §16).

---

## 1. Coverage map

Status vocabulary: **done** = implemented and tested; **partial** = some slices
done, remainder tracked; **spec'd** = fully specified in ARCHITECTURE-v1 with
consumer and exit test, not yet implemented; **deferred** = has a trigger row in
ARCHITECTURE-v1 §9.

### 1.1 Thesis preamble and corrections

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Three ambitions separated, never confused | done | ARCHITECTURE-v1 §3: evidence regimes A (performance/Crucible), B (expressiveness/programs), C (emergence/promotion records); frozen decision #8 forbids mixing | regime C has no measurements yet (M7) |
| Binary size ≠ efficiency; target is the Pareto set over `C = f(T,M,E,B,I,V,P)`, never one score | done | ARCHITECTURE-v1 §2 (correction adopted), §12 (four binary-size definitions, per-class budgets); Crucible reports time and bytes separately, never a score | footprint budgets unmeasured (M2 slices) |
| Landauer = erasure bound / accounting, not a speedup claim | done | ARCHITECTURE-v1 §2; `src/thermo.mjs` (floor `k_BT ln2` per bit, efficiency, gap factor); `docs/RESEARCH-LANDAUER.md` | erasure accounting not yet wired into a calibrated cost model (I5) |
| No universal solver → discover and exploit structure; no perfect simulator → explicit fidelity `(L, I, B, A, ε)` | done | ARCHITECTURE-v1 §2 and the never-claimed list §16 | — |
| Preserve existing semantic work; do not restart syntax | done | Appendix A retain table; grammar frozen (`src/lexer.mjs`, `src/parser.mjs` retained; new syntax only with enforcement) | — |
| Central thesis banner at the top of the design document | done | ARCHITECTURE-v1 §0 now opens with the brief's verbatim banner ("Computation without fixed representations…"), followed by the sharpened two-clause form | — |

### 1.2 §1 — what Blood, Rattle and Rust contribute

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Effects as explicit, analyzable dependencies (Blood) | partial | ESIR records `effects` per transform (`eigenstate esir` prints them); services declare capabilities and the gate is `statically_checked` (`tests/` capability gating, `docs/ESIR-v0.2.md` §1.11) | program-wide effect analysis across modules (no imports yet) |
| Correctness evidence survives transformation (Rattle) | partial | numeric contract (frozen decision #4); certified search proven in **both** engines with identical certificates (`tests/certified_parity.test.mjs`); differential suite, 15 program shapes + 200-seed fuzz (`tests/differential.test.mjs`); 14 golden codegen snapshots | translation validation as an explicit pass over lowering; `formally_proven` deliberately unused (honest-status rule) |
| Resource questions beyond ownership (which particles interact, what invalidates what, reorder/approximate/distribute) (Rust) | partial | constraint read-sets (`cfgReads`/`profileReads`) in ESIR; dependency-sensitive cache reuse (`tests/lineage.test.mjs`); records cloned at call sites; fixed arrays with parity-checked bounds; native AoS/SoA layout witness | element-level invalidation is I2, not per-search cache |

### 1.3 §2 — retain the existing foundation

| Thesis element | Status | Evidence |
|---|---|---|
| All ten "retain" mechanisms (dimensional types, unit conversion, ESIR, design-space search, certified interval search, lineage, capabilities, Pareto, differential testing, honest refusal of unsupported semantics) | done | each has a suite: `tests/units.test.mjs`, `tests/esir*.test.mjs`, `tests/certified_search.test.mjs`, `tests/lineage.test.mjs`, capability gating in ESIR §1.11, `pareto` mode in both engines, `tests/differential.test.mjs`, refusal-by-name via `BACKEND_SUPPORT` |

### 1.4 §3 — ECF and the Semantic State Graph

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| ECF as a persistent computational model; compilation is not the central abstraction | done as spec (amended) | ARCHITECTURE-v1 §0/§4: the SSG is a **build-time semantic artifact**, never a runtime interpreter (frozen decision #1); the "fabrics" map onto existing subsystems — proof fabric = obligations + `src/discharge.mjs`, resource fabric = cost/thermo, dependency fabric = `src/lineage.mjs` + cache, discovery fabric = `src/solver.mjs` + `src/certify.mjs` | adaptive/evolution fabrics = I7 (M6) |
| SSG node kinds (value, transition, relation, law, constraint, resource, dependency, obligation, strategy, observation, proposed transformation) | done | ESIR module records carry exactly these roles: transforms, spaces, constraints, laws, contracts, budgets, quantities, services, stores, proofs, obligations, searches (`src/esir.mjs`, serialized by `serializeEsir`) | — |
| Five edge kinds with distinct semantics (`E_data ∪ E_causal ∪ E_proof ∪ E_resource ∪ E_temporal`) | partial | frozen decision #3: an edge kind enters only with a consuming pass and a test. `data` shipped (dependency records + lineage digests); `proof` shipped (obligations with status and provenance); `causal` → I2 slices; `resource` → I5; `temporal` deferred with trigger | I2 causal edges; I5 resource edges |
| Biology analogy (homeostasis, selection, evolution) | done as metaphor | mapped to invariants, I7 admission gate, candidate generation; no literal "biological" features claimed | — |

### 1.5 §4 — the five research directions

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| 4.1 Universal incremental execution (Adapton-class) | slice 1 implemented experimentally; architectural gate open | Constraint reuse is implemented in the interpreter, Rust, and C with projected read-set keys and `constraint_results[].reused` evidence (`tests/constraint_reuse.test.mjs`). `npm run measure:constraint-reuse` records 32× on the explicitly derived objective-free damping feasibility workload, but only 1.00–1.49× on the selected unmodified canonical controls; the pre-registered <2×/two-workload falsifier is therefore triggered for those controls. Declaration-level `--cache` and `@derive Memo` foundations retain their own parity evidence | slice 2: node-level memo; slice 3: cross-workload harness. Do not claim a general ≥10× or wall-clock speedup; M3 is not complete |
| 4.2 Equality saturation (egg) | spec'd, gated | I3 restricts rewrites to the declared numeric contract (`exact` vs `tolerance ε`) so bit-identical parity is never silently broken; exit test written | the e-graph itself is not built; the contract prover (`src/discharge.mjs`) covers branched arithmetic bodies path-sensitively (loops and calls still refused by name) |
| 4.3 Thermodynamic computation (TEM) | partial | `src/thermo.mjs` (Landauer floor, efficiency, gap factor) + `docs/RESEARCH-LANDAUER.md`; reversible lowering **deferred with trigger** (§9: erasure accounting exists and a workload shows erasure dominating cost) | I5 calibrated cost/thermo accounting; declared resource-profile syntax (defer row added by this audit) |
| 4.4 Proof-guided discovery (CEGIS) | missing → now dispositioned | adjacent pieces exist and are tested: refutation as first-class evidence (`ES0406`, "this can never hold"), certified gaps when a budget expires, candidate rejection records | **defer row added to §9** (below): the refine loop needs I4 candidates-with-witnesses so a refutation can narrow the next candidate space |
| 4.5 Information-directed scheduling `U(c)=E[ΔI]/(αT+βM+γE)` | missing → now dispositioned | nothing consumes it yet — honestly so | **defer row added to §9**: requires I5 (calibrated T/M/E) and I6 (measurable ΔI) on one workload |

### 1.6 §5 — Representation Evolution

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Level 1 — algorithmic variation | done | spaces vary solver (`analytic` vs `rk4` vs `dormand_prince54`), steps, tolerances, sampling; certified branch-and-bound runs in **both** engines with exact certificate parity; subsample decodes positions instead of materializing (17^8 points, both engines) | — |
| Level 2 — structural variation | spec'd; foundation only | first structural candidate named (spatial partitioning, M5 gate c); falsifier pre-registered (no structural discovery on three workloads → demote I4); offline witness schema, I7 journal, executable rollback fixtures, and an executable verifier for the Appendix B representation pair are implemented | the structural candidate itself; an executable verifier exists only for the Appendix B pair (`orbital-elements`), and real-workload Crucible *runner* integration (as opposed to the machine-readable results file) remains open |
| Level 3 — representational invention | research frontier, bounded | ARCHITECTURE-v1 §16 states it as a direction, never a promise; M7 carries no completion date | — |
| Realization search vs representation change split; witness `(R1→R2, φ, D, ε)` | done as spec; foundation implemented | ARCHITECTURE-v1 §2 and §8 I4; **Appendix B** is the worked example; `src/promotion.mjs` records canonical maps/domain/differential/bound evidence and origin/lineage, with an executable-verifier gate and offline promotion/rollback journal; the shipped `orbital-elements` verifier (CLI `--witness-verifier`) recomputes the Appendix B witness — domain samples, φ round-trip, bound — and executes the retained payload | verifiers for other representation pairs, and the structural candidate; I4 exit test remains open |
| Representation changes require evidence, not marketing | done as spec | Appendix B closing rule: `representation_changed: Cartesian → elements, φ digest, max error 3.1e-9 km over D` — "a sentence a physicist can audit" | — |

### 1.7 §6 — law-oriented types

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| `law` is enforced, not inert | done | `tests/laws.test.mjs`: `runtime_checked`; the invariant becomes a constraint of every search that names it and a proof obligation for steppers; ESIR §1.19; "six of the six kinds have flipped" (quantity, budget, law, contract, store, scope) | the flagship's `energy_conservation` law now drives its search in both engines; its proof obligation stays `open` because the invariant calls a user function — call-graph discharge is the prover's remaining open work |
| Exact laws vs numerical tolerances distinguished | done | frozen decision #4 (numeric contract per program); the interval prover encloses *the floats the binary evaluates* (twoSum/twoProd, outward rounding), so an exact boundary is decidable | call-graph discharge (the path-sensitive prover over branched bodies is built) |
| Laws constrain optimization rather than post-hoc checks | done for the mechanism | law → search constraint is implemented and tested; optimizers may not choose configurations violating an enforced invariant | demonstrated on more workloads |
| Authority classification (assumption / specification / static theorem / runtime invariant / empirical / approximation / heuristic) | partial → now dispositioned | the status lattice + evidence classes + numeric contract cover most of the projection (runtime invariant = `runtime_checked`; static theorem = `statically_checked`; approximation = `tolerance ε`) | **defer row added to §9** (below) |

### 1.8 §7 — epistemic types

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| `measured<T, σ>` minimal family with propagation and decision rules (I6) | spec'd, not built | I6 defines the minimal slice and its consumers; the interval machinery (`src/interval.mjs`, `src/discharge.mjs`) is reusable for propagation | needs the owner decision recorded in ARCHITECTURE-v1 §17 (which workload first) |
| Full `Knowledge(T)` lattice (Exact/Measured/Estimated/Derived/Unknown/Disputed) | deferred with trigger | §9 row predates this audit: "one workload (2501) proves each variant is needed" | — |
| The system cannot promote an observation into a proof | done | evidence-class separation is frozen decision #8; `independent_reference` is not emitted because none exists (`docs/ESIR-v0.2.md` §3) | — |

### 1.9 §8 — execution architecture

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Three timescales; pay for intelligence at construction, not execution; the graph is never a hot-path interpreter | done | backends emit standalone binaries from the IR; Crucible verifies result and memo parity, with the latest machine-specific timings recorded in §0 rather than treated as a universal speedup; ARCHITECTURE-v1 §10 | evolution-time loop (I7) |
| Tier A static / Tier B adaptive / Tier C exploratory | partial | Tier A shipped (two native backends); Tier C exists offline as the search itself; Tier B ("adaptive only among pre-admitted") is I7 | I7 promotion gate |
| Multiple mechanisms, one semantic identity | partial | interpreter + Rust + C99 all consume one IR; `tests/backend_conformance.test.mjs` runs one obligation table against every backend (record equality, refusal-by-name, two-run byte equality, non-finite refusal) — "a third backend joins by adding a line" | GPU / distributed / quantum / reversible deferred with triggers; discrete-event and graph-oriented execution (defer row added by this audit) |

### 1.10 §9 — the KiB binary ambition

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Four binary-size definitions distinguished; per-workload-class budgets; never sacrifice time for size | done as spec | ARCHITECTURE-v1 §12 defines all four and assigns budgets per class | whole-program measurement driver (T, observed RSS, B per definition) and Rust/C profiles implemented; benchmark-local orbital calibration exists, but per-class budgets and a canonical calibrated orbital model remain open |
| B measured | partial | Crucible prints native bytes every run (the recorded run records 3,816,872 B for the orbital binary in the default `opt-level=2`, no-strip profile) | profile matrix |

### 1.11 §10 — the seven ambitions

All seven are dispositioned with explicit obstacles (thesis's own table),
carried by ARCHITECTURE-v1 §0/§3/§16:

| Ambition | Disposition |
|---|---|
| Open-ended digital evolution | M7; "no completion date promised" is written into the roadmap table; trigger: I7 + capability isolation + a fixed novelty measure |
| Autonomous computational invention | I4 (witnessed representation change) + I7 (gated admission); CEGIS loop deferred (new row) |
| Perfect reality simulator | reframed: explicit fidelity `(L, I, B, A, ε)`; epistemic statuses keep model/measure/derived apart |
| Autonomous cognition (2501) | laboratory project (§14); deferred until the substrate gates open |
| Universal practical solver | reframed in §2: structure discovery + expanding the set of tractable, verified classes; never a universal-solver claim (§16) |
| Computational world creation | M7 |
| Systems transcending original design | I7: promotion is gated, logged, reversible; exploration is offline (frozen decision #7) |

### 1.12 §11 — the Crucible

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Permanent comparative infrastructure; dimensions reported separately | partial | `bench/crucible_orbital.mjs`: three engines on identical declared physics, result parity, memo parity, binary bytes, medians of N runs, no collapsed score | corpus is 1 of the 12+ categories in ARCHITECTURE-v1 §13; the `--out` JSON results record reports T/B/V/P as separate dimensions with M/E explicitly `null` (not measured by this driver — RSS is `eigenstate measure`'s whole-program record); cold/incremental build timing remains unmeasured (M2 slices) |
| Identical semantics/inputs/precision for every engine; honest configuration labeling | done | the Crucible compares interpreter vs Eigenstate-native vs hand-written Rust at the same resolution; "no speedup claim is made against the Rust counterpart" is stated in the script header | — |
| Orders-of-magnitude targets, falsifiable | done as spec | §13 pre-registered table: each target carries its falsifier | measurements to test them |
| Discovery metric ("find an implementation unavailable in the original candidate set") | spec'd | §13 discovery row + M5 gate; probe in the Crucible already reports the admissible-RK4 threshold (smallest admissible step count 344 at resolution 16) | the structural candidate that would demonstrate it |

### 1.13 §12 — the v1 restructure

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| 12.1 retain list | done | Appendix A (file-by-file verdicts) | — |
| 12.2 dual-language problem: one canonical `.es` grammar | **done** — the structural Replace decision is executed | the frozen crate and historical corpus live under `legacy/orbit-lab/`; the README, CI working directory, browser evaluator, and diagnostics point there; canonical `examples/` and `tests/fixtures/` contain only v0.2 programs, and `tests/support_matrix.test.mjs` enforces the reservation | no further migration work; `.eigenstate` remains the recommended suffix outside a controlled workspace |
| 12.2 inert declarations must not grow | done | all six kinds enforced: `quantity` (type-checked constants), `budget` (counted identically in both engines, one sentence, `tests/budgets.test.mjs` ES0403), `law` (ES0404), `contract` (ES0405), `store` (byte-identical logs both engines, `tests/persistence.test.mjs`), `scope` (grant is load-bearing, `statically_checked`); `capability`/`cost` inert *for codegen* with the status printed | — |
| 12.2 interpreter/native divergence → formal support matrix | done | `BACKEND_SUPPORT` records declare one unambiguous disposition per kind for each backend, including explicit expression/structural lists; the shared classifier drives both the refusal walk and generated matrix, so grammar membership alone cannot pass an unclassified kind (M0 slice b); `docs/SUPPORT-MATRIX.md` is generated from `GRAMMAR_KINDS` + the records, and `tests/support_matrix.test.mjs` asserts byte equality, forbids dead/conflicting/misplaced keys, and synthetic future expression/structural kinds fail closed with `UNCLASSIFIED` rows (CI equality, M0 slice c); `compile --support` answers without a toolchain; conformance suite enforces refusal-by-name | per-module graph still blocked on imports existing |
| 12.2 independent machine-code backend, Rust demoted to bootstrap | deferred correctly | §9 trigger: support matrix generated from IR (done) + footprint profiles measured (open) + a `Backend` interface exercised by a second in-tree backend (the C backend exists; the interface extraction is done — `src/codegen/backend.mjs` descriptors consumed by the CLI and the conformance kit) | per-class footprint measurement |
| 12.2 semantic foundation: ESIR independent of AST and backend, versioned, canonical, serializable | done | construction totality (S2) enforced — an unmapped kind throws; backends consume the IR alone (byte-identical output with the AST stripped, `tests/esir_expr.test.mjs`); serializer + lineage digests; golden snapshots | status-derived refusals; per-module graph (blocked on imports existing) |

### 1.14 §13 — roadmap M0–M7

| Thesis element | Status | Evidence |
|---|---|---|
| Roadmap with exit criteria, no skipped gates, no syntax-without-enforcement | done as mapping | ARCHITECTURE-v1 §15: gate table with exit evidence and first three slices per gate; two roadmap rules stated explicitly |
| M0 semantics frozen | done | serializer + golden files; refusals-from-status with explicit per-backend expression/structural classifications and fail-closed synthetic-kind regressions; support-matrix generator + CI equality on `docs/SUPPORT-MATRIX.md`; `.es` reserved for the canonical v0.2 corpus with the v0.1 crate/corpus frozen under `legacy/orbit-lab/` |
| M1 realization core | layout slice implemented | arrays/indexing in IR and both engines with parity (`tests/arrays.test.mjs`); native AoS/SoA layout, sparse subsample rows, interpreter/native parity and runtime witness (`tests/layout.test.mjs`) |
| M2 resource-aware execution | measurement, benchmark-local calibration, and calibrated-cost provenance slices implemented; canonical model adoption and per-class budgets open | `eigenstate measure` records whole-program T, observed RSS and four B definitions; Rust/C footprint profiles exist; `bench/orbital_calibration.mjs` records per-candidate samples and uncertainty and checks an affine model on disjoint candidates and later rounds; the canonical orbital cost model still has `calibration: none` (deliberately); the language now enforces measurement provenance (`measured_on`/`method`/`samples`/`uncertainty`, `ES0408`) on any calibrated declaration |
| M3 universal incremental | slice 1 implemented experimentally; architectural gate open | I2 slice 1 has projected per-search caches, evidence, and counters; slices 2–3 remain node-level memo and the broader cross-workload harness. The canonical-control falsifier remains triggered |
| M4 laws and obligations | **all three slices done** | quantity/budget/law enforced with proof obligation recorded and undischarged; contract runtime-checked; static discharge for the arithmetic fragment shipped (`src/discharge.mjs`, `tests/proofs.test.mjs` witness-checks every proved clause) |
| M5 representation evolution | foundation + Appendix B worked example done; exit gate open | witness schema, offline promotion gate/journal, origin/lineage records, and the executable `orbital-elements` verifier for the Appendix B pair exist (`examples/representation_*.es`, `tests/representation.test.mjs`); no structural candidate yet — the gate is deliberately unclaimed |
| M6 adaptive systems | not started | behind I7 + I5 + Crucible driver |
| M7 open-ended evolution | not started | "no completion date promised" |

### 1.15 §14 — projects as laboratories

| Thesis element | Status | Evidence | What remains |
|---|---|---|---|
| Orbital propagation as first workload | done | `examples/orbital_design.es` is the flagship; Crucible + CI compile it and compare against a hand-written Rust counterpart and a Rust-only baseline (`legacy/orbit-lab/src/bin/rust_only_baseline.rs` in CI) | — |
| 2501-shaped reasoning/memory workload | spec'd | listed in the Crucible v2 corpus (§13) | build it |
| Odderon electronic-structure workload | spec'd | listed in the Crucible v2 corpus (§13) | build it |
| Port kernels, not applications; stable core first | done as policy | ARCHITECTURE-v1 §17 open question records the porting order as an owner decision | owner decision |

### 1.16 §15–§17 — reading list, eight decisions, ambition levels

| Thesis element | Status | Evidence |
|---|---|---|
| Reading list integrated (not collected) | done as references | egg, Adapton/self-adjusting computation, CEGIS, reversible computing, translation validation are each cited where they shape a decision (ARCHITECTURE-v1 §8 I3/I2, `docs/RESEARCH-LANDAUER.md`) |
| §16 "Eigenstate Architecture Specification v0.1" resolving the eight decisions (semantic foundation, type system, semantic graph, execution, memory, verification, optimization, evolution) | **done** | ARCHITECTURE-v1 is that specification: §14 freezes all eight decisions with rejected alternatives; §4/§10/§11/§13 carry the remaining detail (memory: ownership/regions/layout-as-space-dimension, arrays delivered; type system: dimensional types retained, laws/epistemic = I1/I6) |
| Define Eigenstate as a computational system, not a language with an optimizer | done | §0 two-clause thesis, decision #1 |
| Levels I / II / III strategy (Level I as a consequence of Level II foundations) | done as strategy | §0; the falsifiers in §16 are what keep the levels from being confused in claims |

---

## 2. Dispositions this audit adds to ARCHITECTURE-v1 §9

The thesis's §16 requires the specification to state *precisely* what is
deferred and why. Five thesis elements had no row. Each now has one, with a
trigger that is a gate already in this repository:

| Deferred | Trigger |
|---|---|
| Information-directed scheduling `E[ΔI(c)] / (αT+βM+γE)` | calibrated cost models (I5) + uncertainty measure (I6) on one workload — numerator and denominator measured, not guessed |
| CEGIS counterexample-guided candidate refinement | I4 candidates-with-witnesses exist, so an `ES0406` refutation becomes a constraint narrowing the next candidate space |
| Law authority classification (7-way table) | the lattice + numeric contract + evidence classes are documented as their projection, and a workload needs a distinction the lattice lacks |
| Declared resource profiles (`resource_profile` syntax) | the M2 measurement driver exists, giving a declared profile something to calibrate against |
| Discrete-event and graph-oriented execution | a hua/odderon/Holonomy-shaped workload shows a measured bottleneck a specialized executor addresses |

No frozen decision was changed; these rows complete the defer table the frozen
decisions already presuppose.

## 3. Drift found by this audit, and fixed

| Finding | Fix |
|---|---|
| ARCHITECTURE-v1 §1 claimed "317/317 pass" — stale (suite grew to 408; README already said 408) | §1 re-measured today: **408/408**, with the history kept ("274 before the budget, law and contract suites; 317 when this specification was first written") |
| `src/esir.mjs` header comment enumerated `contract`/`store` as `registered` — stale since those kinds flipped to enforced | comment now points at the printed status instead of restating a per-kind enumeration that moves |
| `docs/ROADMAP.md` and `docs/VISION.md` carried no reconciliation pointer (Appendix A verdict: "retain; reconcile with §3 and §15") | both now open with a reconciliation block: ROADMAP marked as the v0 orbit-lab plan (its DONE markers are v0 gates, not v1 gates), VISION marked authoritative for intent with ARCHITECTURE-v1 §14 governing engineering commitments |
| The backend refusal tables carried two **dead rows**: `Derive` (a `@derive` is a declaration property, never a node kind) and capitalized `Race`/`Par` keys (the parser produces lowercase kinds) — so a checker-admitted `race`/`par` statement crashed IR construction (`no mapping for statement kind 'race'`) instead of being refused by name, while SYNTAX §6 already claimed it was refused | fixed in the M0(b) work: the IR maps race/par (`src/esir-expr.mjs`), both backends refuse them by name, the reference interpreter now executes what it admits (`runRace`/`runPar` existed but were case-unreachable), and `tests/support_matrix.test.mjs` forbids dead keys |
| Refusal membership was a private negative table, not a per-backend capability record with a completeness guarantee | M0(b): positive `lowersKinds`/`inertKinds`/`unreachedKinds` per backend, fail-closed default refusal for unclassified kinds, the probation rule reading the S1 status lattice, and `docs/SUPPORT-MATRIX.md` generated + CI-equality-checked (M0(c)) |

## 4. Remaining work — the long-horizon queue

Priority order; each item is PR-sized unless marked *project*. §15's rules
apply: a gate opens only when its exit evidence is in the repository, and no
gate is skipped by adding syntax.

1. **M0 residual** (the "semantics frozen" gate): `.es` reserved for one
   grammar — move the orbit-lab crate to `legacy/orbit-lab/` (CI kept), rewrite
   the README section. This is the only unexecuted structural Replace decision;
   the other M0 slices (status-derived refusals, fail-closed classification,
   support-matrix generator + CI equality) are done and tested
   (`tests/support_matrix.test.mjs`).
2. **M2 residual**: the whole-program measurement driver (T, observed RSS, B
   under §12's four definitions), Rust/C footprint profiles, and a
   benchmark-local orbital affine calibration with disjoint candidate/round
   holdout are implemented (`bench/orbital_calibration.mjs`). The next canonical
   exit evidence is a calibrated cost model replacing `calibration: none` on the
   orbital example; per-class footprint budgets remain separate work.
3. **M3 = I2 slice 1**: constraint pruning by read-set with
   `constraint_results[].reused` evidence is implemented and tested in all
   three execution paths. The measured canonical controls trigger the
   registered falsifier, so the architectural gate remains open; node-level
   memo and the broader cross-workload harness are still separate work. The
   reproducible report is `npm run measure:constraint-reuse`.
4. **M4 residual** (*project*): a call graph (proved callees discharge
   callers) — path-sensitive discharge over branched bodies is built
   (`src/discharge.mjs`, `tests/proofs.test.mjs`). The machine-checked kernel
   (`formally_proven`) stays unused until a prover is chosen — by design.
5. **M5 = I4** (*project*): witness schema, promotion gate (I7), and the
   Appendix B worked pair with its executable verifier are done; the first
   *structural* candidate (spatial partition) and the three-workload exit
   gate remain open — unclaimed, per the falsifier.
6. **Crucible v2**: machine-readable results file (done — `--out` JSON with
   T/B/V/P separate and M/E explicitly not measured); corpus growth toward the §13
   list (matrix multiply, sparse linear algebra, graph traversal, compression,
   a crypto primitive, N-body, ray tracing, large dependency graph with
   incremental updates, a 2501-shaped workload, a dynamic world step); energy
   where measurable.
7. **I6 minimal slice** (`measured<T, σ>` with propagation): needs the §17
   owner decisions (first workload; numeric-contract default; `.es` question;
   porting order) — ask, then build.
8. **M6/M7**: behind their triggers (I5, I7, capability isolation, novelty
   measure). No dates promised.

## 5. What this repository still does not claim

Unchanged from ARCHITECTURE-v1 §16, and re-verified by this audit: no speedup
claim against optimized Rust (parity is the measured result); no
`formally_proven` status; no universal solver; no perfect simulator; no
open-ended-evolution guarantee; regime A/B/C evidence never mixed. The thesis's
honesty requirement — distinguishing implemented capability from aspiration —
is itself satisfied: every gap above is stated in the repository's own
documents, not discovered by reading between the lines.
