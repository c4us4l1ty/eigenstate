# ESIR v0.1 — Eigenstate Semantic Intermediate Representation

**Status:** specification, not implementation. **Date:** 2026-12-29.
**Normative for:** future compiler work. **Not normative for:** the current
v0.2 pipeline, which is specified by [`SYNTAX-v0.2.md`](SYNTAX-v0.2.md).

This document defines the semantic layer that Eigenstate compiles *through*,
rather than *from syntax*. It exists because the current implementation has no
such layer: `src/check.mjs` annotates the parser's AST with `_type` and inserts
`Cast` nodes, and `src/codegen/rust.mjs` consumes that mutated AST directly.
That is a defensible bootstrap, and it is what ships today. It is not a
foundation on which algorithm selection, computational elimination, or
governed evolution can be built, because an AST records how a program is
*written*, not what its computation *means*.

Nothing in this document is claimed as built. §12 maps every entity to its
actual status in this repository, and §13 states what would have to be true
before any of it could be described as implemented.

---

## 0. Scope and vocabulary

An ESIR program is a **typed graph of state transformations with attached
obligations, costs, and evidence references**. The source language is one way
to *construct* such a graph; the graph is what the optimizer, the verifier, the
search engine, and the backends consume.

Three terms are used precisely throughout:

| Term | Meaning | Not |
| --- | --- | --- |
| **Declared** | Present in the program text and registered by the frontend | enforced |
| **Established** | Checked, proven, or measured by a named mechanism, with its class recorded | assumed |
| **Representable** | Has a defined serialization in the evidence record | approximate |

The distinction between *declared* and *established* is the single most
important rule in this document (§2). Eigenstate's own syntax history is the
motivating case: `law`, `contract`, `budget`, and `capability` are parsed,
registered, and displayed by `eigenstate check` today, while enforcing nothing.
A user reading `law conservation { energy_is_conserved }` may reasonably
conclude the compiler understands energy conservation. It does not.

## 1. Design commitments

1. **Semantics before syntax.** No ESIR entity may be defined by how it is
   spelled. Every entity has a mathematical reading given below.
2. **Every claim carries its class.** A property is never "true"; it is
   statically checked, proven, runtime-checked, measured, assumed, or unknown.
3. **Refusal over silence.** A construct the pipeline cannot honour is
   rejected by name. The native backend already does this (`admit`, `race`,
   `service`, indexing, …) and it is the model for the whole system.
4. **Determinism is part of semantics.** Same program, same parameters, same
   toolchain ⇒ same candidate enumeration, same selection, same evidence —
   modulo explicitly declared divergences.
5. **The report is part of the language.** If the evidence cannot represent a
   result, the computation is refused, not reported as `null` (§7.4).

## 2. Implementation status taxonomy

Every declaration in an ESIR program carries a status from this lattice:

```text
Declared ──▶ Registered  (parsed, named, visible to the checker)
   │
   ├──▶ Unchecked          (known, no analysis attempted)
   ├──▶ RuntimeChecked     (predicate evaluated on executed values)
   ├──▶ StaticallyChecked  (discharged by the checker's type/dimension rules)
   ├──▶ FormallyProven     (discharged by an external prover; proof object kept)
   └──▶ EmpiricallyValidated (tested against independent references; method recorded)
```

Rules:

- **S1.** A declaration's status is part of its evidence record and is printed
  by `eigenstate check`, so a user can see that `contract` is `Registered`/
  `Unchecked` rather than `FormallyProven`. (`law` was the example this
  paragraph used; it is now `runtime_checked` with an open `proof` obligation —
  see `docs/ESIR-v0.2.md` §1.19.)
- **S2.** For native compilation there are exactly two honest options per
  declaration: *implement its semantics* or *refuse the program by name*.
  Emitting code that ignores a declared obligation is forbidden.
- **S3.** Status never moves up without a named mechanism recorded in the
  evidence. "No error was reported" is not a mechanism.
- **S4.** A backend may refuse a declaration that the interpreter accepts
  (this is today's split, and it is legitimate) but must say so.

Today's statuses are listed in §12.

## 3. Data model

The graph is `G = (V, E)` with typed nodes `V` and dependency edges `E`.
Serialized form is JSON with sorted keys; numeric fields are binary64.

### 3.1 Foundation entities

| Entity | Definition | Invariant |
| --- | --- | --- |
| `Dimension` | Vector `ℤ⁴` over base dimensions `(M, L, T, Q)` | Exponents bounded; overflow is refused, never wrapped |
| `Unit` | Named dimension multiple with a scale factor | `km` and `m` share a dimension and differ in scale — **see §4.4** |
| `Type` | `base × dimension × structure` where base ∈ {`int`, `real`, `bool`, `string`, `record`, `enum`} | Well-formed types only; no implicit `any` in executable position |
| `Quantity` | `(value: ℝ, unit: Unit)` | Conversions are explicit operations, never implicit relabeling |
| `State` | Named, typed product of fields | Field set is fixed at declaration; no open records |
| `Transform` | Typed map `S_in → S_out` with `θ` parameters | §5 |
| `Dependency` | Edge `u → v` meaning "v's value is a function of u" | Acyclic for pure computations (§6.4) |
| `Invariant` | Predicate over `(S_in, S_out)` | Must be total over the declared domain, or declared partial |
| `Obligation` | A property to be discharged, with a class and a discharger | Un-discharged obligations never become "proofs" |
| `Effect` | Named capability required by a transform (`print`, `store`, `service`, …) | Effects are part of the transform's type |
| `Approximation` | `(model, ε, domain)` — permitted error on a named observable | Error propagation is explicit or refused |
| `TargetProfile` | Finite map `name → constant` | Constants only; no computation, no measurement at declaration time |
| `Candidate` | `(transform set, parameters, profile, evidence)` | Immutable once recorded |
| `Objective` | `(name, direction, expression, unit)` | Unit required if the objective is a physical quantity (§9) |
| `Evidence` | Record of what was established, by what, at what status | Append-only |
| `Lineage` | Parent candidate, transformation history, promotion state | Never rewritten |

### 3.2 Minimal ESIR node set (v0.1)

```text
Module      ::= { decl* }
Decl        ::= Space | Profile | Record | Fn | Transform | Constraint
              | Objective | EigenstateDecl | Obligation | Contract
              | Law | Budget | Capability | Quantity | Store | Service
Transform   ::= { params, S_in, S_out, body, pre, post, inv, effects,
                  cost, approximation }
Body        ::= Stmt*
Stmt        ::= Let | Assign | If | While | For | Return | Print
              | Call | Observe | Admit | Refuse
Expr        ::= Literal | Ident | Field | RecordLit | Call | Unary | Binary
              | Index | Cast
```

This is deliberately the *existing* surface. ESIR v0.1 does not add syntax; it
reinterprets the existing one as meaning-carrying structure.

## 4. Type rules

### 4.1 Three-valued internal lattice

The checker's internal type domain is

```text
Known(T)      — fully determined type
Unknown(τ)    — not yet determined, may become Known within one pass
Error(T)      — a definite error was detected
```

**Fail-closed rule (T1).** `Error` is absorbing: any expression composed with
an `Error` operand is `Error`, and an `Error` reaching a *checked* position
(return, argument, assignment, condition, constraint body, objective) is a
checker failure. `Unknown` may never be silently converted into a valid
executable type.

This rule is the fix for a live defect. Before H0, `checkBuiltinCall` in
`src/check.mjs` mapped a non-numeric argument to `{base:'any'}` **without
emitting a diagnostic**, so `abs("hello")`, `sqrt(true)`, `floor("x")`,
`sin("x")` and `pow("x", 2)` passed `eigenstate check` and died later inside
`rustc`. T1 is implemented for numeric builtins; §12 records the rest.

**T2.** `any` (the current spelling of `Unknown` in executable positions)
survives only where the checker genuinely cannot decide — indexing and opaque
declaration bodies. It is never produced by a *failed* check.

### 4.2 Dimensional algebra

- `+`, `-`, comparison: operands must share a dimension vector (T3).
- `*`, `/`: vectors add / subtract; result base is `real` (T4).
- `%`: integral operands, equal dimensions (T5).
- `sqrt`: every exponent even, else refused (T6) — fractional dimensions are
  not representable here, and rounding them is forbidden.
- A dimensionless numeric literal *adopts* the dimension of its expected
  context (T7); a bound variable never does.
- Promotion `int → real` is explicit: the checker **inserts a `Cast` node**
  that both engines execute (T8). There are no implicit coercions downstream.

### 4.3 Records

Declared before use; name begins uppercase; literal must name every field
exactly once; field access and assignment checked per field; native calls
clone record arguments (value semantics) (T9).

### 4.4 Units are not yet a conversion system — stated limit

Dimensions are `ℤ⁴` vectors. `real<km>` and `real<m>` have the **same**
dimension `L`, so a program may pass a value computed in kilometres where
metres are expected. That is dimensionally sound and numerically wrong, and
v0.2 does not prevent it.

ESIR v0.1 records the intended fix without claiming it: a `Quantity` is
`(value, unit)`; arithmetic on quantities must reconcile scale factors; a bare
`real<km>` is a *dimensioned number* with an implicit unit annotation, not a
quantity. As of the 2026-12-29 units gate the implemented language does reconcile
scale factors — explicitly, at the points where a type declares a unit, and by
refusing `+`/`-` across units rather than guessing — so the statement below is
history, kept because the spec is a record of what was true when it was written.
See `docs/ESIR-v0.2.md` §1.14 for the implemented rule, the `Convert` node and
what is still absent (offset units, an explicit conversion function):

> **Dimension checking in v0.2 detects dimensional inconsistency, not unit
> mismatch** *(as of ESIR v0.1; superseded by ESIR-v0.2 §1.14)*. `km` vs `m` is
> undetected. Do not rely on it for magnitude correctness.

## 5. Transformation semantics

### 5.1 Shape

A transform `T` is

```text
T : S_in → S_out
    Pre(S_in)
    Inv(S_in, S_out)
    Post(S_in, S_out)
    Effects(T) ⊆ E
    Cost(T, p)        (p = target profile; §9)
```

`Inv` must hold of every pair `(s, T(s))` for `s` satisfying `Pre`. A
constraint in a search is **not** an `Inv` of a transform: a constraint is a
predicate over *candidate parameters* evaluated at search time, whereas an
invariant is a statement about the transform's action.

### 5.2 Composition

`T₂ ∘ T₁` is a transform `S₁ → S₃` when the codomain of `T₁` matches the domain
of `T₂`. Composition is the primary optimization opportunity ESIR exists to
expose: fusion, elimination of an intermediate representation, and
recomputation avoidance are all rewrites of a composition.

An obligation of a composition is discharged from the obligations of its
parts when their contracts compose (post₁ ⇒ pre₂, and inv₁, inv₂ hold). When
they do not compose, the composition is a *new* obligation, not a free pass.

### 5.3 Equivalence

Two transforms are equivalent over a domain `D`,

```text
Iᵢ ~_D Iⱼ  ⟺  ∀ s ∈ D : Pre(s) ⇒ Observables(Iᵢ(s)) = Observables(Iⱼ(s)) ± ε
```

with `Observables` and `ε` **declared**, not inferred. Approximate,
probabilistic, and domain-restricted equivalences are distinct relations and
must not be merged into one `isomorphic` operator. An "isomorphism" primitive
that does not state which structure it preserves is not a specification; it is
a wish. `~_D` is what the search engine may use to treat two candidates as
interchangeable, and only for the declared `D`, `Observables`, and `ε`.

### 5.4 What composition buys, concretely

An earlier memoization run reported 120 propagator executions reduced to 18;
the current recorded Crucible run reports 117 (33 RK4 integrations + 84 Kepler
solves) reduced to 18 (`docs/ROADMAP.md`, 2026-12-29). Both describe
argument-keyed caching at call-graph granularity. The measurement is real, but
it is **not** §5.2 composition elimination: no intermediate state was removed
and no rewrite was applied. ESIR distinguishes the two so the claim stays
honest:

| Mechanism | Status | Claim |
| --- | --- | --- |
| Argument-keyed memoization | implemented | identical results, fewer executions |
| Purity analysis for `@derive Memo` | implemented (call graph) | impure functions cannot be memoized |
| Dependency-graph invalidation | not implemented | — |
| Composition rewrite (fusion/elimination) | not implemented | — |

## 6. Execution semantics

### 6.1 Numerical semantics

Both engines compute `real` in IEEE-754 binary64. Guaranteed agreement:

- identical operation order for design-space sampling (§6.3);
- explicit `Cast` nodes for every promotion;
- objectives must be **finite** (§7.4);
- shortest round-trip formatting for f64 in native JSON.

Declared divergences (outside the contract): `min`/`max` with NaN operands;
`i64` overflow in optimized native builds vs f64 integers in the interpreter;
signed-zero memo keys. A program whose *result or selection* depends on one of
these is outside the v0.2 contract.

`print` is no longer on that list. Printing is observable output, so it is
specified: Rust's `Display` for f64, always positional, with `-0`, `inf`,
`-inf`, `NaN`, and the interpreter implements the same function. The
divergences that used to live there (`1e+21` vs `1000000000000000000000`,
`Infinity` vs `inf`, `0` vs `-0`) were real disagreements about a program's
output, not cosmetic formatting.

### 6.2 Errors are values with classes

`PARSE`, `CHECK`, `REFUSED`, `RUNTIME`, `NONFINITE_OBJECTIVE`, `NO_ADMISSIBLE`,
`TOOLCHAIN`. Each is reported with the construct that produced it. A search
error never silently degrades to an empty winner set.

### 6.3 Enumeration determinism

Sampling is specified, not incidental: dimensions expand in declaration order,
first dimension slowest; `bool → [false, true]`; `enum →` declaration order;
`real ∈ [lo, hi] → resolution+1` evenly spaced values with endpoints included;
`int` enumerates every integer when the count ≤ resolution, else resolution+1
evenly spaced integers with half-up rounding and deduplication. Bounds and
limits are compile-time constants. Both engines implement this identically,
and parity tests assert it.

### 6.4 Dependency edges (specified, not implemented)

For a pure computation, `Dependency` edges form a DAG. An invalidation of `v`
affects its transitive descendants `{u : v ⇝ u}`. ESIR v0.1 specifies the
representation, not an engine:

```text
Node  ::= (key, transform, arg_keys[], result, validity)
key   ::= H(transform_id, arg_keys, profile, semantic_version)
```

**Validity is part of the key.** A cached result derived under profile `phone`
or under a different numerical model must not be reused for `workstation`.
This is stricter than today's memo cache, which keys on arguments only.

## 7. Evidence model

### 7.1 Epistemic classes

| Class | Established by | May be reported as |
| --- | --- | --- |
| `assumption` | the programmer | nothing more than an assumption |
| `static_check` | checker (types, dimensions, names, purity) | "checked" |
| `formal_proof` | external prover, proof object retained | "proven", with the prover identified |
| `property_test` | generated cases | "tested" |
| `differential_test` | comparison to another implementation | "agrees with X" |
| `independent_reference` | justified independently of the implementation | "validated" |
| `measurement` | hardware, with method and uncertainty | "measured" |
| `estimate` | model/calibration | "estimated", never "measured" |

### 7.2 Per-candidate evidence record

```json
{
  "candidate": { "config": {...}, "profile": "workstation" },
  "objectives": { "work": 5.0 },
  "constraint_results": [
    { "constraint": "energy_fidelity", "satisfied": true,
      "evidenceKind": "runtime_check" }
  ],
  "classification": {
    "energy_fidelity": "differential_test",
    "trajectory_fidelity": "differential_test",
    "dimensions": "static_check"
  },
  "provenance": {
    "source": "<path>", "source_hash": "…", "toolchain": "…",
    "backend": "rust@1.88.0", "resolution": 16,
    "profile": "workstation", "esir_version": "0.1"
  }
}
```

`classification` is where honesty is enforced. The orbital example's
`trajectory_fidelity` compares RK4 against **the program's own** `analytic_state`
— a `differential_test`, useful and weak. It is not an
`independent_reference` and must never be labelled one: if `analytic_state` is
wrong, the constraint still passes.

### 7.3 Naming: `constraint_results`, never `proofs`

A constraint that returned `true` for a sampled configuration is a runtime
result for that run. Calling it a proof asserts an epistemic status the engine
does not establish — and the same repository already said so in
`SYNTAX-v0.1.md` ("run observations… not formal proofs"). The field was
therefore renamed from `proofs` to `constraint_results` in both engines.
Evidence for each entry carries `evidenceKind: "runtime_check"`.

### 7.4 Representability: refusing non-finite objectives

JSON has no NaN or ±Infinity. Before H0, an accepted `Infinity` objective
under `maximize` was serialized as `"objective": null` — a candidate could win
on a score the report could not show. The rule now:

> A search whose objective value is non-finite for any admissible candidate is
> **refused**: no winner is returned; the message is
> `non-finite objective value for objective '<name>' at configuration index <N>; search refused`,
> byte-identical in both engines; the native binary emits
> `{"space":…,"error":…}` and exits 1.

This applies in every mode, including `all` (the evidence record has the same
problem). Programs that want to test a partial objective must constrain its
domain.

### 7.5 Uncertainty

v0.2 records no uncertainty. ESIR v0.1 requires the *shape*: a measurement is
`(value, samples, method, machine, dispersion)`; a report of `10 ms` without
those fields is an anecdote, and two candidates whose measured distributions
overlap have not been shown to differ.

## 8. Search strategies

### 8.1 The interface

```text
S : (D, C, O, E) → (candidates, guarantee)
    D = space (dimensions, domains)
    C = hard constraints
    O = objectives
    E = prior evidence
```

### 8.2 Guarantees are part of the result

| Strategy | Guarantee it may claim |
| --- | --- |
| Exhaustive enumeration | optimal over `D_sampled` — **not** over `D` |
| Branch-and-bound | optimal over `D` only with *valid* bounds for `C` and `O` |
| Adaptive sampling | no optimality claim; a feasibility *observation* |
| Bayesian optimization | probabilistic guidance; no global proof |
| Evolutionary | none until a finished candidate passes the standing gates |

**S-1.** No strategy may report `x*_global` when it only searched `x*_sampled`.
Today's engine is exhaustive enumeration at a declared resolution: it reports
the best sampled point, the resolution is recorded, and the docs must not
imply more. The orbital example shows the practical consequence — RK4 becomes
admissible at 344 sampled steps, and no claim is made about 343.9.

**S-2.** Strategies exist behind the interface; nothing may silently reduce to
grid search while wearing another strategy's name.

**S-3.** Results carry the strategy name and its guarantee in evidence.

### 8.3 Structural search spaces (specified limit)

A space whose dimension is irrelevant to some candidates inflates the space
without changing results. In `examples/orbital_design.es`, `steps` is
enumerated for `solver == analytic`, where `work()` ignores it — 17 analytic
configurations are identical computations, and the winner's `steps = 100` is an
artefact of enumeration order, not a decision. ESIR v0.1 records the intended
remedy (conditional domains: `D_analytic = {analytic}`,
`D_rk4 = {rk4} × N_steps`, derived from a dependency analysis of the objective
and constraints) without implementing it. Until then, the example's `steps`
field must not be read as meaningful for the analytic solver.

## 9. Cost models

**C-1.** A cost is a *vector*, not a scalar:
`(adds, muls, divs, sqrts, transcendentals, loads, stores, bytes_moved,
measured_time, measured_energy)`.

**C-2.** Three layers are never mixed:

| Layer | Content | May be called |
| --- | --- | --- |
| A. Logical | operation counts derived from the program | "counted" |
| B. Estimated | calibrated `Σ nᵢcᵢ` for a profile | "estimated for profile p" |
| C. Measured | wall time, memory, energy on named hardware | "measured" |

**C-3.** Any composite objective over unlike counters must declare its
equivalence. This is the live defect in the reference example: `work()` charges
1 unit per Newton iteration of the Kepler solver and 4 units per RK4 step, then
minimizes the sum. That asserts "one Newton iteration ≈ one acceleration
evaluation" — an equivalence nowhere established. The selection (`analytic`,
work 5) is therefore the winner *under a declared, uncalibrated work model*,
not evidence that the analytic solver is cheaper in wall time. The example's
header and the Crucible output should say exactly that, and ESIR requires the
`Objective` node to carry the unit and the calibration status (§3.1).

**C-4.** No wall-clock claim is derived from operation counts, and no
operation-count claim is derived from wall-clock measurements.

## 10. Compiler interfaces

### 10.1 Frontend → ESIR

`parse → check → ESIR construction`. Construction is *total on checked
programs*: every checked AST node maps to exactly one ESIR node, and any node
without a mapping is a compiler bug, not a fallback to `any`. The checker's
existing annotations (`_type`, inserted `Cast`, computed dimensions) are the
inputs; ESIR construction must not re-derive them.

### 10.2 Verification interface

```text
Obligation := { property, context, class, discharger }
Discharger  := type_checker | dimension_checker | purity_analysis
             | smt(solver, timeout) | validated_numerics
             | runtime_check | test(harness)
```

A discharger returns `Discharged(class, artifact)` or `Undetermined(reason)`.
`Undetermined` never becomes `Discharged`. An external prover (Z3, Lean, Why3)
is *a discharger*, replaceable, and identified in the evidence — not an
embedded religion.

### 10.3 ESIR → backend

A backend declares which entities it lowers and refuses the rest **by name**.
The Rust backend today refuses `admit`, `refuse`, `observe`, `fit`, `replay`,
`provide`, `scope`, `race`, `par`, `service`, `store`, indexing, `len`, `push`,
non-range `for`, and named non-record/enum types. That list is the model: a
backend's supported subset is data, printed by `eigenstate compile`, not a
prose promise.

### 10.4 Evidence sink

One JSON schema, one set of key names, for interpreter and native output.
Parity is asserted by executing both and comparing, not by documentation.
`tests/native_parity.test.mjs` is the existing instance of this obligation and
must grow into generated-program differential testing (§12, item 6).

## 11. Compatibility

| Dialect | Status | Spec |
| --- | --- | --- |
| orbit-lab v0.1 (Rust runner) | frozen pilot; regression baseline | `SYNTAX-v0.1.md` |
| general v0.2 (Node frontend + Rust backend) | normative, current | `SYNTAX-v0.2.md` |
| ESIR v0.1 | specified, not implemented | this document |

**K-1.** The two dialects do not share a frontend. That is tolerated *only*
while v0.1 is frozen and its role is a regression baseline. New capability
lands in v0.2/ESIR; v0.1 is not extended.

**K-2.** `.es` collides with JavaScript and Erlang tooling. The recommended
unambiguous suffix for files distributed outside this workspace is
`.eigenstate`; the migration is not done, and this document does not pretend
otherwise.

**K-3.** ESIR is versioned separately from the surface language. A semantic IR
change that alters a guarantee requires a version bump and a migration note.

## 12. Status of every entity in this repository

Honest mapping, this commit:

| ESIR entity | Where | Status |
| --- | --- | --- |
| `Module`, `Decl` | `src/parser.mjs` | registered (AST only) |
| `Type` (base, records, enums) | `src/check.mjs` | **statically checked** |
| `Dimension` | `src/units.mjs`, checker | **statically checked** |
| `Unit` (scale/conversion) | — | dimension only; **no conversion** (§4.4) |
| `State` (`record`) | parser/runtime/codegen | implemented, value semantics |
| `Transform` | — | **not represented**; functions are procedures |
| `Dependency` | `src/lineage.mjs` (closure digests), `src/cache.mjs` | **implemented** for searches: declaration graph, content digests, exact-digest reuse, named invalidation (ESIR-v0.2 §1.15). No multi-file graph |
| `Invariant` | — | **not represented** |
| `Obligation` | — | **not represented** |
| `Effect` | interpreter (`admit`, `race`, …) | runtime-only; refused by native |
| `Approximation` | fidelity constraints in examples | expressed as predicates, not as a type |
| `TargetProfile` | `profile` decls | implemented (compile-time constants) |
| `Candidate` | `src/solver.mjs` | implemented (immutable per run) |
| `Objective` | `src/solver.mjs` | implemented; **no unit/calibration field** (§9 C-3) |
| `Evidence` | `src/solver.mjs`, `src/codegen/rust.mjs` | implemented; `constraint_results` renamed; **no classification field** (§7.2) |
| `Lineage` | — | **not implemented**: declaration lineage exists (§1.15), candidate/promotion lineage does not |
| Search strategy interface | `enumerateSpace` + mode reduction | exhaustive only; no interface (§8) |
| Cost model | `work()` in the example | scalar, uncalibrated (§9 C-3) |
| Declaration status | `eigenstate check` prints kinds | kinds printed; **status lattice not implemented** (§2) |

Everything marked **not represented** is future work, and no document in this
repository may describe it as present.

## 13. What would make ESIR v0.2

> **Implementation status (2026-12-29).** Gates 1, 2, 3, 4 and 6 are built and
> gate 5 is partial: the Rust backend now consumes ESIR alone — structure,
> metadata, types, dimension bounds, and expression/statement bodies — and a test
> compiles from the IR while the AST's declarations are emptied, so item 1's
> exit condition is met rather than approached. Gate 5 has three strategies, and
> one of them (`certify`, interval branch and bound) no longer attaches its
> guarantee to a sample: it reports a proven gap over the whole space, or an
> honest bound on how much is still missing. It runs in the interpreter only. The
> authoritative table, with what is *not* claimed, is `docs/ESIR-v0.2.md` §3.
> This section remains the ambition and is deliberately not edited to match the
> implementation.

In order, each with an exit condition:

1. **ESIR construction.** A `src/esir.mjs` that builds nodes from the checked
   AST, with a total mapping and a test that every construct round-trips.
   *Exit:* the Rust backend consumes ESIR nodes, not AST nodes, with
   byte-identical output to today on the existing suite.
2. **Status lattice.** `eigenstate check` prints each declaration's status;
   the native backend refuses declarations it does not honour.
   *Exit:* an adversarial fixture proves a `law` cannot be silently ignored.
3. **Evidence classification.** `classification` in the evidence record and a
   test that no `differential_test` is reported as `independent_reference`.
4. **Cost-model typing (C-3).** Objectives declare units and calibration;
   the orbital example's work model is labelled uncalibrated, or calibrated
   against measurement. *Exit:* the Crucible reports counts and times
   separately and no sentence implies the other.
5. **Search interface (S-1..S-3).** Strategy name and guarantee in evidence;
   at least one strategy that is not grid enumeration.
6. **Generated-program differential testing.** Random small programs over
   arithmetic, control flow, records, recursion, dimensions, boundaries,
   memoization, and search declarations; interpreter vs native must agree on
   values, errors, and evidence.

## 14. Non-goals for v0.1

- No new surface syntax.
- No theorem prover embedded in the compiler (only the discharger interface).
- No GPU/WASM lowering.
- No self-modifying or autonomous promotion (lineage is specified, not governed).
- No claim that ESIR makes the current system faster. Its purpose is to make
  future claims checkable.

## 15. The test this document must pass

Every future Eigenstate feature answers one question:

> Does this let Eigenstate **establish, discover, or eliminate** something that
> an ordinary compiler workflow would otherwise require a human to do by hand —
> and does it record honestly what was established?

If the answer is no, it is not a foundation. If the answer is yes but the
evidence record cannot show it, it is not finished.
