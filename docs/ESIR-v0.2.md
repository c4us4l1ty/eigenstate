# ESIR v0.2 — implementation status

`docs/ESIR-v0.1.md` is the *ambition*: what a semantic layer for Eigenstate
would have to contain. This document is the *ledger*: what of it exists in the
tree today, what is partial, and what is still only written down.

Version `0.2.0` is emitted by `src/esir.mjs` and stamped into every evidence
record by both engines (`provenance.esir`).

---

## 1. What is built

### 1.1 Construction (`src/esir.mjs`)

`buildEsir(ast, { source, checked })` projects the **checked** AST into a
deterministic IR:

| Field | Contents |
|---|---|
| `module.records` | name + fields with resolved types |
| `module.spaces` | dimensions with kind (`int`/`real`/`bool`/`enum`), bounds or enumerated values, dimension vector |
| `module.profiles` | fields with type and value |
| `module.transforms` | parameters, return type, `memoized`, `calls`, `effects`, `serviceCalls`, `status` |
| `module.constraints` | per-constraint `cfgReads`, `profileReads`, check count, `status` |
| `module.searches` | space, profile, constraints, objectives (with cost model), mode, limit, evidence granularity, `strategy`, `guarantee` |
| `module.costModels` | declared cost models |
| `module.inert` | declarations with **no executable semantics** (`law`, `contract`, `budget`, `capability`, `quantity`, `store`, `scope`) |
| `dependencies` | `from → to` edges over user transforms, from the call graph |
| `obligations` | every check the program claims, with a status and a discharger |
| `status` | declaration → status, sorted for deterministic serialisation |
| `summary` | counts, including `unenforcedDeclarations` |

### 1.2 Totality (spec rule S2)

Construction is **total on declarations and statements**: an unmapped node kind
throws `ESIR: no mapping for …` instead of being skipped. Two tests assert this
by injecting a synthetic `SomethingNew` statement and a `QuantumLiteral`
expression. This is the mechanism that would have caught the earlier bug where
`admit` reached the Rust backend as a comment.

Expressions are traversed generically for facts (calls, effects, `cfg`/`profile`
reads); their *typing* is not re-derived — the checker owns that.

### 1.3 Status lattice printed by `eigenstate check` (spec rule S1)

```
  Record         OrbitState                   statically_checked
  Constraint     energy_fidelity              runtime_checked
  Eigenstate                                  runtime_checked
  Fn             main                         statically_checked
  ESIR v0.2.0: 15 transform(s), 31 dependency edge(s),
  obligations: 36 statically_checked, 5 runtime_checked
```

A `law`, `contract`, `budget`, `capability`, `quantity`, `store` or `scope`
prints `registered`, and each produces a `declared_semantics` obligation whose
`discharger` is `none`. A reader can therefore see from the CLI that the
language parses these constructs without enforcing them; the earlier
documentation-only confession is now a machine-readable field.

The lattice (weakest first): `registered` < `unchecked` < `runtime_checked` <
`statically_checked` < `formally_proven` < `empirically_validated`.

### 1.4 Evidence classification and provenance (spec §7, S-1)

Every returned eigenstate now carries, in **both** engines:

```json
"classification": { "energy_fidelity": "runtime_check", ... }
```

and every search record carries:

```json
"strategy": "exhaustive_enumeration",
"guarantee": "optimal_over_sampled_points",
"provenance": { "backend": "interpreter|native", "esir": "0.2.0",
                "resolution": 16, "profile": "workstation",
                "source": "examples/orbital_design.es" }
```

`guarantee` names what the search actually establishes. It is
`optimal_over_sampled_points`: the returned point is minimal **on the sampled
grid**, a claim that is true and checkable, rather than an optimality claim over
the mathematical space, which the engine does not establish.

### 1.5 Cost-model typing (spec §9 C-3)

New surface syntax:

```
cost work_model {
    unit: "newton_iteration_equivalent"
    calibration: "none"
}

eigenstate {
    space orbital
    cost work_model
    minimize work(cfg.solver, cfg.steps) as work
    ...
}
```

- A `cost` declaration requires non-empty `unit` and `calibration` strings.
- A search that names an undeclared model is a checker error.
- Both engines report the resolved model as `cost_model` at search level, and
  ESIR attaches `unit`/`calibration`/`costModel` to each objective.
- With no `cost` clause the objective is reported as
  `unit: "uncalibrated", calibration: "none"` rather than left ambiguous.

`examples/orbital_design.es` now declares `work_model` with
`calibration: "none"`, so every report of the flagship search states that its
objective counts Newton-iteration equivalents and has **not** been calibrated
against measured time or energy.

### 1.6 Differential testing in the repository

`tests/differential.test.mjs` generates legal programs from a seed (int/real/
bool dimensions, profiles, constraints reading `cfg` and `profile`, one or two
objectives, `one`/`all`/`pareto` modes, limits, optional cost model) and
compares interpreter against the compiled native binary on: totals, every
objective value, the complete constraint-evidence record, classification, and
search metadata.

- `npm test` runs seeds 1-12 as part of the suite.
- `npm run fuzz` runs 200 seeds.
- A failure prints the seed and the generated program, so it reproduces.

This replaces the `/tmp` harnesses that produced the H0b findings: those
findings became regression tests, but the *capability* to find new ones lived
outside the repository and died with the sandbox.

## 2. A divergence this gate found and fixed

The first run of the differential suite failed on evidence shape, not on any
number: the interpreter emitted one entry per **constraint** with a nested
`checks[]`, `allSatisfied` and `evidenceKind`, while the native backend emitted
one entry per **check**, flat. Chosen configurations, counts and objective
values all agreed — so no earlier test noticed.

Fixed by making the native backend emit the interpreter's record exactly:
one predicate function per check, evaluated once per returned eigenstate, with
`allSatisfied` derived from those results (deriving it by calling the
conjunction *as well* doubled predicate evaluation and broke memo hit counts —
caught immediately by the memo-parity test). Both engines now produce
byte-equivalent evidence, and the differential suite compares the whole record.

## 3. What is *not* built (and is not claimed)

| §13 gate | Status |
|---|---|
| 1. ESIR construction | **Partial.** Construction exists, is total, tested. The exit condition — the Rust backend consuming ESIR nodes with byte-identical output — is **not met**: the backend still walks the AST. ESIR is a projection, not yet the lowering source. |
| 2. Status lattice | **Done** for printing and refusal-by-name; the native backend still refuses interpreter-only constructs by name rather than by consulting status. |
| 3. Evidence classification | **Done** for constraints and searches (classification, strategy, guarantee, provenance, both engines, compared by the differential suite). Independent-reference measurement does not exist, so no `independent_reference` class is emitted. |
| 4. Cost-model typing (C-3) | **Done** syntactically and in evidence; the Crucible still reports counts and times separately without a calibre. No objective is calibrated against measurement anywhere in the repo, and none is labelled as if it were. |
| 5. Search interface (S-1..S-3) | **Partial.** Strategy and guarantee are named and reported. Only one strategy exists (exhaustive enumeration); there is no branch-and-bound, no adaptive sampling, no gradient method. Pareto is still O(n²·m) over a materialised space. |
| 6. Differential testing | **Done** for values, evidence and metadata over the generator's grammar; the generator does not yet emit records, recursion, string formatting, dimensional arithmetic or error paths. |

Also still absent, unchanged from v0.1 and listed so it is not forgotten:
unit conversion (`km` vs `m` share dimension `L`), a dependency-graph execution
engine with lineage and incremental invalidation, proof discharging (obligations
are recorded, never consumed by a checker), and any non-enumerative search.

`tests/differential.test.mjs` currently covers the numeric/search core. The
remaining generator surface is the next gate, because a differential harness
that never emits a record literal cannot find a record bug — and H0b found
three.

## 4. Reproducing

```bash
node --test tests/eigenstate.test.mjs tests/checker.test.mjs \
            tests/native_parity.test.mjs tests/esir.test.mjs \
            tests/differential.test.mjs        # 117 tests
node tests/differential.test.mjs --fuzz 200    # ~90 s, 0 divergences
node bench/crucible_orbital.mjs                # PASS, memo parity
node bin/eigenstate.mjs esir examples/orbital_design.es
node bin/eigenstate.mjs check examples/orbital_design.es
```

Measured on this machine at the time of writing: **117/117 tests**, 200 fuzz
seeds with no divergence, Crucible PASS with `RESULT PARITY` and
`MEMO PARITY`. Those numbers are what this document claims; nothing here claims
a speedup.
