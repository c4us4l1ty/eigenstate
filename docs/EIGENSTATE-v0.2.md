# Eigenstate v0.2 — Design Brief

> "Evolve eigenstate into something more efficient and better than rattle and blood combined."

This document records the synthesis of the owner's six reference projects and the
two reference languages (rattle, blood), and the design of Eigenstate as a
**general-purpose programming language**. It supersedes the narrow "orbit-lab"
design-space evaluator in `EIGENSTATE.md` (v0.1). Rust remains only the
bootstrapping vehicle: it compiles the native backend. The canonical compiler
is implemented in Node.js (zero dependencies) and runs without installing any
toolchain.

## 0. Why these repos shape the language

Eigenstate is not an abstract PL experiment. It exists to build the owner's
projects — 2501 (non-von Neumann cognition), odderon/helicity (a physics
simulator), hua (deterministic voxel world), holonomy (secure documents),
henosis (capability workspace), spacetime (GR substrate) — *in `.es`*, with
Rust only as the toolchain. Every one of those projects already enforces the
same discipline. Eigenstate must make that discipline **native**, so that
switching from Rust to `.es` is dramatically faster because the language
already provides what each project currently hand-builds:

| Shared discipline | Where it appears today | Native Eigenstate construct |
| --- | --- | --- |
| Derive from laws, not author to look right | odderon: "one state, many readings"; chemistry = applied QED | `law` + `derive` |
| Admission is epistemology | 2501: every claim passes a gate; refusals recorded | `admit` / `refuse` with evidence |
| Units are part of meaning | 2501: dimensioned quantities; wrong dims can't form | `quantity` with dimensions, checked at compile time |
| Evidence for every number | odderon: closure tables pinned to published values | `evidence` (first-class provenance) |
| State is `replay(log)` | 2501: chained digests, head files, replay | `store` (append-only, chained, replayable) |
| Capability isolation | 2501: isolated training views; henosis: capability tokens | `capability` / `scope` |
| Resource bounds | 2501: 20M list-node budget | `budget` |
| Determinism / same bits everywhere | odderon: `no_std` kernel owning transcendentals | deterministic evaluator, golden hashes |
| Law-fitting search | 2501: `fit_laws` over exponent vectors | `search` over a declared space |
| Design-space extremality | eigenstate v0.1 orbit-lab | `eigenstate` (search + Pareto + evidence) |
| Structured concurrency | blood: `race`/`par` | `race` / `par` |
| Replaceable dependencies | blood: `needs`/`provide` | `service` / `provide` |
| Proof obligations | rattle: `requires`/`ensures` | `contract` |
| Compile-time codegen | blood: `@derive` | `@derive` |

## 1. What makes a programming language effective and efficient

Synthesis of independent PL research (compile time, binary quality,
correctness, ergonomics, scalability) and the two reference languages:

| Dimension | Why it matters | Rattle | Blood |
| --- | --- | --- | --- |
| Correctness | Bugs are the dominant project cost | Contracts→obligations, verified backends | Model checking, property testing |
| Compile speed | Edit→run latency gates iteration | 10× faster debug builds | Incremental checks (0.2 s / 3.6M LOC) |
| Binary quality | Runtime cost of the product | Verified O3 backend | Small WASM, native |
| Testability | Replaceable behavior, no scaffolding | — | `needs`/`provide` services |
| Concurrency | Correctness under cancellation | — | Structured `race`/`par` |
| Codegen | Zero-runtime boilerplate | — | `@derive` |
| Expressiveness | One program, many variants | dependent types | batteries-included |

**Key finding:** the biggest lever on *project completion time* is not raw
speed but **searching the space of correct programs** instead of
hand-writing and verifying one. Rattle verifies *a* program; Blood helps you
*build* one. Both still assume you write the program. Eigenstate's insight —
drawn from 2501's `fit_laws` and the orbit-lab — is to make the program a
**declared, searchable design space** and let the compiler **search it**,
returning each admissible eigenstate with **evidence**.

## 2. The novel core idea: design spaces, not programs

> A program is a **constrained design space**. You declare the dimensions of
> variation, the constraints any admissible configuration must satisfy, and an
> objective to optimize. The compiler **searches** the space and returns
> **eigenstates** — configurations that are extremal (satisfy all constraints
> and are optimal/Pareto-optimal against the objective) — each with
> **evidence** of how it was derived.

The "eigenstate" is the stationary, extremal point of the constraint landscape:
the natural generalization of "run my program" to "find the program that is
optimal under my constraints, and prove it." This is what pushes computation
beyond its original (orbital two-body) limits: the solver is **domain-agnostic**
and searches across the space of programs, returning a ranked, auditable set
rather than a single artifact.

### Why this beats rattle + blood combined

- **Beyond Rattle's verification:** Rattle proves *one* program correct.
  Eigenstate proves *which* programs in a whole space are admissible *and*
  optimal, returning a ranked set with evidence.
- **Beyond Blood's tooling:** Blood's model checking verifies a *fixed*
  program. Eigenstate searches *across* programs, so the checker runs over the
  design space and the result is a Pareto front, not a pass/fail.
- **Time-saving for building:** declare the space once; the compiler enumerates
  and ranks admissible variants. Completion time drops from
  O(variants × build × verify) to O(declare + search).

## 3. Novel language constructs (beyond variables / loops / if-else)

These are the constructs that make Eigenstate distinct. Each is drawn from a
mechanism the owner's repos already hand-build in Rust, promoted to a language
primitive.

1. **`space { … }` — declare a design space, not a program.**
   Dimensions are named, typed, bounded ranges (`real in [lo, hi]`, `int in
   [lo, hi]`, `enum { … }`, `bool`). The space is a product of dimensions.

2. **`constraint { … }` — first-class, checkable properties.**
   Named, composable constraints run over a configuration. They are the bridge
   between Blood's model checking and Rattle's contracts: a constraint is a
   property checkable **exhaustively over a finite space** or **witnessed**
   over an infinite one.

3. **`eigenstate { … }` — the search/solve directive.**
   "Search this space subject to these constraints, optimize this objective,
   return up to N eigenstates with evidence." The central primitive. Modes:
   `all`, `one`, `pareto`, `limit N`.

4. **`evidence` — provenance on every result.**
   Every eigenstate carries how it was derived: constraint results satisfied,
   objective value measured, search path taken. First-class; demanded
   (`evidence full`) or minimal. This is the auditability the owner's repos
   depend on.

5. **`contract` (`requires`/`ensures`) — Rattle-style proof obligations.**
   Checked at the call site and, over finite domains, exhaustively verified.

6. **`service` / `provide` — Blood-style replaceable dependencies.**
   A function declares the services it `needs`; tests `provide` a fake. Real
   composition is by capability, not global state.

7. **`race` / `par` — structured concurrency.**
   `race` returns the first success and cancels the rest; `par` runs all to
   completion. Cancellation and time limits are encapsulated.

8. **`@derive` — compile-time codegen.**
   Blood-style. A `@derive` transforms a type's declaration into additional
   code at compile time (e.g. `Serialize`, `Equal`).

9. **`quantity` with dimensions — units are part of meaning (2501).**
   A value carries a dimension (mass, length, time, …). Forming an expression
   with mismatched dimensions is a compile-time error — the 2501 discipline,
   native.

10. **`admit` / `refuse` with a gate — admission is epistemology (2501).**
    A statement is either admitted (with its proof/evidence) or refused with a
    recorded reason. Refusals are negative knowledge. Chained to prior state.

11. **`store` — append-only, chained, replayable state (2501/holonomy).**
    State is `replay(log)`. Each record is chained (digest of the prior), so an
    edit or deletion is refused on load. Restart replays the same log to the
    same state.

12. **`capability` / `scope` — isolation by capability (2501/henosis).**
    A scope grants an explicit, bounded set of capabilities (read these
    observations, call these builtins). Exceeding the scope is refused, not
    silently allowed.

13. **`budget` — resource bounds (2501).**
    A program may evaluate a bounded number of configurations, counted across
    all its searches; past the bound the run stops with a named error rather
    than aborting, and both engines report the crossing in the same sentence.
    (Implemented: `budget name = N` — see `docs/SYNTAX-v0.2.md` §4.7 and
    `docs/ESIR-v0.2.md` §1.18.)

14. **`law` / `fit` — derived-not-authored, with a search over forms (odderon/2501).**
    Declare a law family and fit it to observations under a gate; the search
    returns admissible laws with evidence, refuting wrong ones.

15. **Incremental evaluation by design-space cell.**
    The evaluator caches per (dimension assignment, constraint) cell, so a
    one-line change reuses prior results (Blood's incremental idea,
    generalized to the space).

## 4. Architecture

```
.es source
  │
  ▼
lexer → parser → AST
  │
  ├──▶ evaluator ──▶ services (DI) ──▶ contracts (runtime checks)
  │       │
  │       ├──▶ solver ──▶ constraints ──▶ eigenstate search (Pareto + evidence)
  │       ├──▶ admission gate ──▶ store (chained, replayable)
  │       └──▶ units (dimensional checks)
  │
  ├──▶ codegen-rust ──▶ Rust source ──▶ @rustbin/rustc (native backend)
  └──▶ (canonical) run directly on the Node.js runtime
```

- **Canonical runtime:** Node.js (ESM, zero dependencies for interpretation).
  Runs `.es` programs directly and is the reference for semantics.
- **Checker:** `src/check.mjs` gates `check`/`run`/`solve`/`compile` —
  names, types, and dimension vectors (`real<km>` etc.) are verified, and
  int→real promotions become explicit `Cast` nodes both engines share.
  See [`SYNTAX-v0.2.md`](SYNTAX-v0.2.md) for the normative rules.
- **Native backend:** lowers checked programs — functions, records, and the
  full design-space search (samplers, constraint predicates, objective,
  mode reduction, JSON evidence) — to Rust, compiled by a system `rustc`
  or the `@rustbin` packages. Fixed arrays `[T; N]` and element indexing are
  lowered (bounds checked with the interpreter's wording); constructs without
  a lowering (`admit`, `race`, services, stores) are refused by name, never
  silently dropped. Rust is the bootstrap, never the product.
- **CI is the compiler:** the GitHub Actions workflow compiles the Rust
  backend and runs the test suite (Cargo job for the v0.1 orbit-lab,
  Node job for the v0.2 interpreter, checker, and native parity).

## 5. What "push computation beyond its limits" means here

The original eigenstate (v0.1) evaluated two pinned orbital solvers over a
hand-picked design. v0.2 pushes beyond by:

- **Generalizing the domain** from orbital two-body problems to *any*
  constrained design space — the solver is domain-agnostic.
- **Searching within declared resolution:** finite spaces are enumerated
  exactly; continuous dimensions are sampled on the declared resolution
  grid (identical in interpreter and native backend). Branch-and-bound
  over continuous spaces remains future work, not a current claim.
- **Evidence-native output:** every result is auditable, which is what makes
  the language safe to trust for "post-human, future era" computation where
  the operator cannot manually inspect every artifact.
- **Making the owner's discipline native:** dimensional quantities, admission
  gates, chained replayable stores, capability scopes, and resource budgets are
  language primitives, not hand-built Rust scaffolding — so building 2501,
  helicity, hua, holonomy, henosis, and spacetime in `.es` is dramatically
  faster than in Rust.
