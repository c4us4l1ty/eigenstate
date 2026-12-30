# Eigenstate

Eigenstate makes consequential change explicit, searchable, and accountable:
meaning, correctness, resources, implementation, and optimization are
represented jointly, and every candidate carries evidence. The general-language
track owns the canonical `.es` grammar in this checkout. The original v0.1
orbit-lab pilot is retained as a frozen crate under `legacy/orbit-lab/` with
its historical corpus; it is not a second active grammar.

The v1 direction — what is retained, replaced, introduced, and deferred, with
its gates and its pre-registered falsifiers — is specified in
[`docs/ARCHITECTURE-v1.md`](docs/ARCHITECTURE-v1.md). That document is a
proposal and changes no v0.2 semantics; this README continues to describe what
is implemented and tested today.

## Using Eigenstate from an AI coding agent

Everything an agent needs is in the repository and works offline. Paste this
into your coding agent:

> Set up Eigenstate from this repository (`npm ci`), read
> `skills/eigenstate/SKILL.md`, then run `node bin/eigenstate.mjs doctor` and
> report what this checkout can do.

- **Skill:** [`skills/eigenstate/SKILL.md`](skills/eigenstate/SKILL.md) — the
  working guide (commands, syntax, refusals, honesty rules), with
  [`reference.md`](skills/eigenstate/reference.md) for the longer cheat sheet.
  Repo instructions: [`AGENTS.md`](AGENTS.md).
- **Machine-readable check:**
  `node bin/eigenstate.mjs check <file.es> --json` returns a stable `code`, a
  `line`, and a `fix` for every diagnostic (the `fix` is present only when the
  message already names the action), plus the status of every declaration and
  whether the native backend would lower the program. Codes are normative in
  [`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md).
- **Environment:** `node bin/eigenstate.mjs doctor [--json]` reports the
  interpreter, the Rust toolchain (system or `@rustbin`), and the exact
  capability matrix — what lowers, what is inert, what is refused by name.
- **Offline guide:** `node bin/eigenstate.mjs guide [topic]` — `start`,
  `workflow`, `syntax`, `types`, `units`, `space`, `strategies`, `capabilities`,
  `memo`, `native`, `diagnostics`, `claims`.
- **Fast loop:** `npm run test:fast` (~30 s: checker, units, lineage, IR,
  certified search, agent CLI, example contract, arrays, quantities, budgets, laws, contracts, promotion) before `npm test` (~137 s,
  includes native parity). A single `check --json` takes about 95 ms on the
  reference workload (median of 7 on this checkout, process startup included),
  so the edit-check cycle is interactive.

Asking `compile --support --json` before writing code is the cheapest way to
avoid a turn spent on a construct the backend refuses — the answer comes from
the IR and needs no Rust toolchain.

## General language v0.2 (Node.js) — native compilation

The general-purpose language (`src/*.mjs`, specified in
[`docs/SYNTAX-v0.2.md`](docs/SYNTAX-v0.2.md)) now has a static checker with
dimensional types and a native backend: checked programs compile to
standalone binaries whose design-space searches reproduce the interpreter's
results exactly. The reference workload is
[`examples/orbital_design.es`](examples/orbital_design.es) — analytic Kepler
propagation vs. fixed-step RK4 in a declared design space, with fidelity
constraints and a least-work objective.

The first container landed with the numeric kernels in mind: **fixed arrays**
`[T; N]` — literal length in the type, `int`/`real`/`bool`/enum elements,
`xs[i]` reads and `xs[i] = v` writes, bounds checked with the same sentence in
both engines, and value semantics (assignment, calls and returns copy, so a
callee never changes the caller's array). Mixed units inside a literal are
converted only when the declaration names the element unit; without one the
program is refused with the fix. See
[`examples/burn_schedule.es`](examples/burn_schedule.es) and §3 of
[`docs/SYNTAX-v0.2.md`](docs/SYNTAX-v0.2.md).

A space can search a realization layout with the closed `layout { aos, soa }`
dimension (`examples/layout_grid.es`). The native backend keeps independent
AoS and SoA paths and checks their rows against one another; the C backend
refuses the representation by name. This is layout-as-a-space-dimension, not
just another enum with a new name.

`quantity` is no longer a declaration that only records intent: it names one
dimension by naming a unit of it, `real<q>` is a checked type alias for that
unit, and its facts are constants folded where they are used, so the two
engines cannot disagree about them
([`examples/named_quantities.es`](examples/named_quantities.es)).

`budget work = 64` is now a resource bound rather than a note: both engines
count configurations evaluated across the program's searches, in the same loop
order, and stop with one byte-identical sentence when the bound is crossed
([`examples/budgeted_search.es`](examples/budgeted_search.es)).

`law payload_envelope { invariant { … } }` is a named predicate: a search that
names it in `subject to [...]` only returns configurations where it holds, in
both engines, and the IR records a `proof` obligation that stays open rather
than pretending the invariant was proved
([`examples/law_invariant.es`](examples/law_invariant.es)).

`contract non_negative for step { requires x >= 0.0, ensures result >= x }`
names the function it constrains, so both engines check the clause at every call
and on every value returned — the failing clause is quoted in one sentence, and
and — over branched arithmetic bodies, each path analysed under the interval
its guard refines — `src/discharge.mjs` *proves* the postcondition for every
input in the domain the precondition allows (loops and calls stay `open`, by
name), while the runtime check stays in place rather than being removed
([`examples/contract_checked.es`](examples/contract_checked.es)).

`store log chained { ... }` is a chained log both engines keep, in the same file
with the same rule: FNV-1a over tagged records, byte-identical between the
interpreter and the binary, seeded once, and refused on replay if a record was
edited or deleted ([`examples/store_chain.es`](examples/store_chain.es),
`--store <dir>` for durability). `scope` is where authority *narrows*: a scope
runs with exactly the capabilities its grant names — the checker refuses a gated
call the grant does not cover, the interpreter builds the body's service registry
from the same grant, and the status table prints `statically_checked` rather than
`registered` ([`examples/capability_scope.es`](examples/capability_scope.es)).
`capability` *grants* remain registered-only, and the status table says so.

```sh
npm install          # installs @rustbin Cargo, rustc, and rust-std
npm test             # checker, interpreter, native parity, constraint reuse, ESIR, codegen snapshots, units, lineage, differential, agent CLI, examples, arrays, quantities, budgets, laws, contracts, persistence, proofs, certified parity, support matrix, layout, measurement, calibration, promotion (532 tests)
npm run test:fast    # everything that needs no Rust toolchain (~30 s)
node bin/eigenstate.mjs doctor                     # environment + exact capability matrix
node bin/eigenstate.mjs guide start                # offline guide for people and agents
node bin/eigenstate.mjs check examples/orbital_design.es --json   # codes, lines, fixes, lowerability
node bin/eigenstate.mjs check examples/orbital_design.es
node bin/eigenstate.mjs check examples/orbital_wrong_units.es   # refused: length + km^3/s^2
node bin/eigenstate.mjs check examples/units_mixed_refused.es    # refused: km + m (same dimension)
node bin/eigenstate.mjs solve examples/units_and_conversion.es   # conversions + a unit-typed space
node bin/eigenstate.mjs lineage examples/orbital_design.es       # dependency graph + content digests
node bin/eigenstate.mjs candidate candidate.json --promotion /tmp/es-promotions --json
node bin/eigenstate.mjs promote elements.json --promotion /tmp/es-promotions --witness-verifier orbital-elements --by me --reason "Appendix B witness" --json   # representation promotion, shipped verifier
node bin/eigenstate.mjs verify /tmp/es-promotions --json          # replay immutable promotion history
node bin/eigenstate.mjs solve examples/orbital_design.es --cache /tmp/es-cache   # exact-digest reuse
node bin/eigenstate.mjs esir examples/orbital_design.es   # the semantic graph + declaration statuses
node bin/eigenstate.mjs compile --support examples/orbital_design.es   # what would be lowered, inert, refused (no Rust needed)
node bin/eigenstate.mjs compile examples/orbital_design.es --out orbital_bin
./orbital_bin         # runs main, then prints the search evidence as JSON
npm run measure -- examples/orbital_design.es --profile small --runs 5 --json
npm run crucible      # interpreter vs Eigenstate binary vs hand-written Rust counterpart
npm run fuzz          # 200 seeded random programs (14 shapes), interpreter vs native
npm run calibrate:orbital -- --runs 9 --out /tmp/orbital-calibration.json
```

The orbital calibration command is a benchmark-local measurement artifact, not
a new language cost model. Its opt-in native instrumentation times each
admissible configuration in the real search loop, resets memo caches at candidate
boundaries, and rotates evaluation order between rounds. The probe restores the
ordinary sampled order before reduction (and leaves budgeted or observable
searches unrotated), so timing instrumentation does not change tie winners,
result order, or search side effects. An affine
`logical_work → ms` model is fitted only on a declaration-selected calibration
subset and earlier rounds; disjoint candidates and later rounds are held out for
the ranking check. The report retains every candidate's samples, median absolute
deviation, standard error, prediction uncertainty, contradictory pairs, CPU and
build metadata, and an ordinary-versus-instrumented parity assertion. It does
not change `examples/orbital_design.es` or its `calibration: "none"` declaration;
the probe is an untruncated `mode all` variant with `limit 1` removed, and memo
hit/miss counts are intentionally excluded from instrumented parity comparisons.
It makes no energy or portability claim. Generated reports are ignored because
they are machine-specific.

A search names its algorithm (`strategy grid`, the default, or `strategy
subsample 64`) and the guarantee it reports follows from the name:
`optimal_over_sampled_points` for a full grid, `best_of_k_sampled_points` for a
sample of k, with `total`, `considered` and `admissible` reported separately so
"how big is the space" and "how much did we look at" stop being the same number.
A sampled search does not build the space it samples: positions are decoded, so
eight real dimensions at resolution 16 (17^8 ≈ 7.0e9 configurations) can be
sampled in milliseconds by both engines.

Authority is checked rather than annotated: a top-level `capability net { ... }`
is the program's authority, `service db requires [net]` gates every method call
on the caller holding it, and `fn audited(k: int) requires [net] -> int { ... }`
is both what a body holds and what a caller must already have — so authority
cannot be manufactured by a call (`requires []` holds nothing). A gated call from a body
without the capability is refused with the fix in the message, and ESIR records
the service's `capability_gating` obligation as discharged by the checker — or,
for an ungated service, says plainly that it is not.

Units are part of the type and are never silently rescaled. `real<km>` and
`real<m>` are both dimension `L`; where a type declares a unit — `let`, argument,
return, record field, space bounds, either side of a comparison — the checker
inserts **one multiplication by a compile-time constant** (an explicit `Convert`
node), so the interpreter, the compiled binary and the certified search's
intervals execute the same constant and cannot disagree about the value. Where
no type declares it, the sum is refused with the fix in the message:
`cannot combine real<km> and real<m> — same dimension, different units; convert
one of them first`. A unit with no known factor is refused rather than treated as
1. See `examples/units_and_conversion.es`, `examples/units_mixed_refused.es`,
`docs/SYNTAX-v0.2.md` §3 and `docs/ESIR-v0.2.md` §1.14.

A result knows what it is a function of. `eigenstate lineage` prints a content
digest per declaration and the closure each one folds in; `eigenstate solve
<file> --cache <dir>` reuses a stored search result **only** when the digest of
its whole dependency closure — every declaration it reaches, the resolution and
the tool identity — is unchanged, and otherwise names what changed
(`profile workstation changed`, `resolution changed (16 → 8)`) rather than
calling the result stale. There is no time-based or filename-based reuse: those
are ways to return a number that was true of a different program. A cache entry
that will not parse is an error, not a silent recompute. See
`docs/ESIR-v0.2.md` §1.15. A run's own record now carries that closure under
`lineage` — the digest it is keyed under and every declaration that digest folds
in — in both engines, because the compiler bakes it in: what a result is a
function of is a property of the source, not of the run.

Three search strategies exist and none of them lies about what it did: `grid`
evaluates the enumerated space, `subsample k` evaluates `k` seeded points, and
`strategy certify <tolerance>` runs interval branch and bound over the whole
space — reporting a **proven** gap ("nothing beats this by more than 1e-5") or
an honest `certified_gap` when its budget runs out, instead of ranking a sample
and calling it optimal. Example: `examples/certified_beam.es`.

Constraints narrow a box before anything is sampled in it. A forward pass bisects
a dimension and drops a half the constraints have already refuted; a separate
HC4-style inverse pass revises the supported arithmetic comparison predicates in
both engines. On the current `examples/certified_beam.es` run, the certificate is
55 boxes and 173 exact evaluations with 13 inverse revisions (`revised`), while
`narrowed` continues to count bisection halvings. The reported incumbent and
proven gap are observations of this run, not a claim of speedup over hand-written
Rust.

All three run in both engines, and the certified one proves the *same* bound:
the generated Rust carries its own outward-rounded interval arithmetic, the same
box splitting, the same best-first heap and the same stopping rule, and
`tests/certified_parity.test.mjs` compares the two certificates field by field —
status, gap, boxes, splits, evaluations, prunes, incumbent and claim sentence.
Two engines that proved different bounds and both called them proven would be
worse than one engine that proved anything. The emitted backend also carries
`exp`/`log`/`sin`/`cos`: its generated Rust embeds the V8 fdlibm translation used
by the interpreter instead of calling the host libm, and the certified parity
suite includes scalar and enclosure cases for all four. What it still refuses,
by name and before a toolchain is involved, is the part of a proof it cannot
carry: a discrete dimension, a second objective, a user function in the enclosed
expression, or a builtin outside the supported interval set.

There are two backends, and the second one exists to test the first's claim. The
Rust backend lowers spaces, constraints, profiles, records, functions, tasks,
arrays, budgets, contracts, stores and all three strategies; `src/codegen/c.mjs`
emits C99 for the grid path — spaces, constraints, laws, profiles, `grid` with
`all`/`one`/`pareto` and a limit — from the same IR, and refuses the rest by name
(`compile <file> --support --backend c`). `tests/backend_conformance.test.mjs` is
the kit: one table of obligations (the interpreter's record field for field,
refusal-by-name, two-run byte equality, the non-finite refusal) that every
backend must pass, so "a backend can be written against ESIR alone" is a
checked statement rather than a hope. Example: `examples/portable_search.es`.

The Rust backend now reads the IR and nothing else: structure, metadata, types,
folded dimension bounds and expression/statement bodies all live in ESIR, and a
test compiles from the IR while the AST's declarations are emptied and requires
identical bytes. `eigenstate compile --support` answers "would this lower?" from
the same data.

`eigenstate check` prints a **status** for every declaration, and `eigenstate
esir` prints the semantic graph: transforms with their effects and
dependencies, constraints with the `cfg`/`profile` fields they read, and each
search's strategy, guarantee and cost model. Declarations the engine parses but
does not enforce (`capability`) print `registered`, not `checked`; a `scope`
prints `statically_checked`, because its body is type-checked with the grant
narrowed — see [`docs/ESIR-v0.2.md`](docs/ESIR-v0.2.md).

Capabilities the Rust-only workflow does not have, exercised by the example:
the search discovers the least-work admissible configuration (and rejects
coarse RK4 grids) from declarations alone, the checker refuses
dimensionally inconsistent arithmetic that untyped f64 code accepts
silently, and `@derive Memo` pure-function memoization collapses repeated
propagator evaluations across constraints/objective (117 → 18 propagator
executions in the recorded Crucible run on this workload, identical results,
hit/miss evidence in both engines — see `docs/SYNTAX-v0.2.md` §4.1). Searches can also run under a
named target **profile** (declared constants read as `profile.<field>` in
constraints — the orbital example carries `workstation` and `phone`
profiles with different fidelity bounds) and declare **multiple named
objectives** compared by Pareto dominance rather than a collapsed score
(`examples/pareto_thermal.es`; `mode one` with two objectives is a checker
error — SYNTAX §4.2). The evidence record names constraint outcomes `constraint_results`, not
`proofs`: a predicate that returned true on a sampled configuration is a
result for that run, not a proof. Objectives must be finite — a search whose
objective is NaN or ±Infinity is refused with a diagnostic rather than
reporting a winner whose score the JSON cannot represent. `docs/ESIR-v0.1.md`
specifies the semantic IR this implementation does not yet have.

What is *not* claimed: speedups over optimized Rust (both native
binaries are rustc output; the Crucible checks result parity and reports
local timings without turning them into language claims), proofs (constraints
are executable evidence), or the interpreter-only constructs (`admit`,
`race`, services), which the native backend refuses by name. Units have no
offset form (`degC`) and no conversion function to call explicitly: a conversion
exists only where a type declares one. Declaration lineage covers *declarations*
and search-result reuse; the separate offline I4/I7 foundation in
`src/promotion.mjs` retains content-addressed candidate artifacts, origin and
lineage digests, explicit admission decisions, test/measurement evidence, and
replayable promotion/rollback history. Retained Eigenstate source payloads can
carry executable behavior records: promotion and rollback compare exact stdout,
stderr, and exit status, and `verify --execute` repeats the check. Its `candidate`,
`promote`, `rollback`, and `verify` commands are documented in
`docs/PROMOTION-v0.1.md`. Representation promotion still requires an executable
verifier through the library API; no structural M5 candidate or autonomous
evolution is claimed. There is no
per-module graph because the language has no imports. See
`docs/SYNTAX-v0.2.md` §6–§7 for the supported subset and output contract.

## Frozen orbit-lab v0.1 (Rust) — `legacy/orbit-lab/`

This is the first executable test of the Eigenstate thesis. It is a narrow
declarative runner, **not a general compiler**, and it is retained for
regression history and CI rather than as an active second language track. Its
line-oriented `.es` files live with the crate; the repository's canonical
`examples/` and `tests/fixtures/` directories contain only v0.2 programs.

### Run

From the repository root, use the npm Cargo wrapper. It prefers `CARGO`/PATH
and falls back to the `@rustbin` Cargo, rustc, and rust-std packages installed
by `npm install`:

```sh
npm run cargo -- test --locked --manifest-path legacy/orbit-lab/Cargo.toml
npm run cargo -- run --locked --manifest-path legacy/orbit-lab/Cargo.toml -- legacy/orbit-lab/examples/kepler_period.es
# Optional: evaluate multiple independent cases in one report
npm run cargo -- run --locked --manifest-path legacy/orbit-lab/Cargo.toml -- legacy/orbit-lab/examples/kepler_period.es legacy/orbit-lab/examples/low_eccentricity_return.es
```

With a system Rust toolchain, the equivalent commands from inside the crate are
`cargo test --locked` and `cargo run --locked -- examples/kepler_period.es`.

The first Cargo run fetches Helicity at the exact revision pinned in `legacy/orbit-lab/Cargo.toml` and `legacy/orbit-lab/Cargo.lock`. It then runs two existing implementations of the same Earth two-body propagation problem:

1. Helicity's universal-variable propagator.
2. Its adaptive Dormand–Prince integrator with `J2 = 0`.

The runner checks finite/converged output, relative energy and angular-momentum drift, and return-to-period position error. It records each adapter path and candidate parameters, plus the evaluator package version, Rust compiler version, compile target, source fingerprint, and pinned kernel revision. Work counters remain method-specific; a Newton iteration is not treated as equivalent to an integration step, and no wall-clock performance claim is made. The JSON report is generated as `legacy/orbit-lab/eigenstate-report.json` and is git-ignored.

### Rust-only control

`cargo run --locked --bin rust-only-baseline` runs the same reference case, solvers, limits, and correctness checks using direct Rust constants and Helicity calls, without reading `.es` or invoking the Eigenstate parser/evaluator. It writes a machine-readable report to stdout. To reproduce the checked parity comparison:

```sh
npm run cargo -- run --locked --manifest-path legacy/orbit-lab/Cargo.toml -- legacy/orbit-lab/examples/kepler_period.es
npm run --silent cargo -- run --quiet --locked --manifest-path legacy/orbit-lab/Cargo.toml --bin rust-only-baseline > legacy/orbit-lab/rust-only-baseline-report.json
python3 legacy/orbit-lab/tests/compare_rust_baseline.py
```

The comparison checks case inputs, constraints, candidate outcomes, correctness metrics, and matching method-specific counters. This establishes parity for one narrow case only; it does not establish lower effort, better selection, or a performance advantage.

### Browser lab

With the npm-installed `@rustbin` toolchain (or Rust/Cargo on `PATH`), start
the interactive evaluator on port 8080 from the repository root:

```sh
node web/serve.mjs
```

The page loads `legacy/orbit-lab/examples/kepler_period.es`, calls the frozen Rust evaluator in `legacy/orbit-lab/` through a same-origin endpoint, and displays the candidate results and evidence record. The endpoint accepts only the narrow historical v0.1 declaration language; it does not execute submitted code.

### Deliberate limits (orbit-lab v0.1)

- Two Earth elliptic period-return fixtures; no star catalogue, 4,000-light-year coordinates, or galaxy model.
- Exactly two hard-coded Rust adapters; no arbitrary source generation, optimizer, or runtime mutation.
- A historical line-oriented `.es` subset for this one design; it is frozen and is not the v0.2 grammar.
- Checks are executable acceptance tests, not formal proofs.
- The Helicity source is pinned so future upstream changes cannot silently change the experiment. Update the pin only with a reviewed comparison.
