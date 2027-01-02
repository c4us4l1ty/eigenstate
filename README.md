# Eigenstate

Eigenstate makes consequential change explicit, searchable, and accountable:
meaning, correctness, resources, implementation, and optimization are
represented jointly, and every candidate carries evidence. The general-language
track owns the canonical `.es` grammar in this checkout. (The original v0.1
orbit-lab pilot was removed in the 2026-12-30 cleanup and survives only in
git history; there is exactly one `.es` grammar.)

The v1 direction — what is retained, replaced, introduced, and deferred, with
its gates and its pre-registered falsifiers — is specified in
[`docs/ARCHITECTURE-v1.md`](docs/ARCHITECTURE-v1.md). That document is a
proposal and changes no v0.2 semantics; this README continues to describe what
is implemented and tested today. A companion proposal,
[`docs/FRONTIER.md`](docs/FRONTIER.md), maps Blood, Rattle and Rust and the
seven open frontiers (open-ended evolution, autonomous paradigm invention, a
perfect simulator, 2501-style cognition, a universal practical solver,
autonomous world-creation, self-transcendence) onto Eigenstate mechanisms —
what is buildable, what is bounded by theorem or physics, and the first five
gated slices; it likewise changes no semantics. The single current plan —
gates M0–M7, execution sequence, and the three proving experiments — is
[`docs/ROADMAP.md`](docs/ROADMAP.md).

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
`[T; N]` — literal length in the type, `xs[i]` reads and `xs[i] = v` writes,
bounds checked with the same sentence in both engines, and value semantics
(assignment, calls and returns copy, so a callee never changes the caller's
array). An element is any value type all three engines store — `int`, `real`,
`bool`, an enum variant, a **record**, a `string`, or another array; records and
strings used to be refused with a reason, and the reason was true until the
native backend learned to clone a non-`Copy` read (docs/ESIR-v0.2.md §1.16).
Mixed units inside a literal are converted only when the declaration names the
element unit; without one the program is refused with the fix. See
[`examples/burn_schedule.es`](examples/burn_schedule.es),
[`examples/sample_table.es`](examples/sample_table.es) and §3 of
[`docs/SYNTAX-v0.2.md`](docs/SYNTAX-v0.2.md).

A write can reach inside a value: `a[i] = e`, `r.f = e`, `cs[i].f = e` and
`m[i][j] = e` all write into a place, every index is evaluated before the value,
and a write into a copy stays in the copy (a parameter's field write cannot reach
its caller). See [`examples/field_sweep.es`](examples/field_sweep.es) — four
relaxation sweeps written one field at a time, printing the same digits in all
three engines and erasing the same 4096 bits.

A table can also be *read*: `print xs` renders `[a, b, c]` with each element
written exactly as a scalar is (one text form, the same digits in the interpreter,
the Rust binary and the C binary), `len(xs)` is folded from the type while
`len(s)` counts UTF-8 bytes, and `for x in xs` binds a copy of one element per
iteration over a snapshot of the array. A record prints by the same recursion —
`{ f: v, g: w }`, fields in declaration order, every value rendered as it would
be on its own — so `print` refuses exactly one thing now: a call that returns
nothing. See [`examples/table_scan.es`](examples/table_scan.es) and
[`examples/record_report.es`](examples/record_report.es).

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

`budget work = 64` is now a resource bound rather than a note: every engine
counts configurations evaluated across the program's searches, in the same loop
order, and stops with one byte-identical sentence when the bound is crossed
([`examples/budgeted_search.es`](examples/budgeted_search.es),
[`examples/degraded_modes.es`](examples/degraded_modes.es)).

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
npm test             # checker, interpreter, native parity, constraint reuse, node memo, ESIR, codegen snapshots, units, lineage, differential, agent CLI, examples, arrays, array surface, aggregate text, path assignment, quantities, budgets, laws, contracts, persistence, proofs, certified parity, support matrix, layout, measurement, calibration, promotion (782 tests)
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
node bin/eigenstate.mjs measure examples/portable_search.es --runs 5 --energy --json   # measured joules, or the counter paths it probed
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
It makes no portability claim, and no energy claim: joules come from a counter,
never from a timer. Generated reports are ignored because they are
machine-specific.

`measure --energy` is the one place energy enters. It reads the kernel's RAPL
package counter (`/sys/class/powercap/*/energy_uj`, with `max_energy_range_uj` so
a wrap can be undone) around each execution, measures the idle baseline over a
window of the same length, subtracts it, and reports the median with its median
absolute deviation. Three things it refuses to do, each tested
(`tests/energy.test.mjs`): convert a `hwmon` **power** sensor into joules (that is
an integration with a sampling error the tool does not model, so the sensor is
reported as `power-only`); report `0 J` when the counter did not move (that is
*below the counter's resolution*, and the joules are `null`); and print joules at
all when no counter is readable — the command exits 1 naming every path it
probed. This sandbox has no counter, so the honest result here is that refusal.
An energy **objective** is still refused (`ES0409`), and now for the reason that
survives the measurement: energy is a property of one run on one host, not a
function of a configuration, so a search that evaluated configurations it never
ran as processes has no counter reading for them.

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
and calling it optimal. The gap is a bound on every point in the space, not on
the boxes the search kept: pruning is exact and the tolerance is only the
stopping rule (`docs/ESIR-v0.2.md` §1.55 — until that section all three engines
pruned on the box's *worst* score and certified the corner of the very problem
`examples/certified_mixer.es` poses). Examples:
`examples/certified_beam.es`, `examples/certified_mixer.es`. The report prints the
bound the gap implies (`bound: no configuration is below 1.8972…`), and
`npm run measure:certify-cost` prints what each tolerance costs in boxes,
evaluations and wall time on this machine.

That certificate is a property of the program, not of one engine: the interpreter,
the emitted Rust binary and — since 2026-12-31 — the emitted C all report the same
boxes, the same evaluation count and the same proven gap. All three certify the
reference's fragment: numbers, `+ - * /`, `abs`/`min`/`max`/`sqrt`, `pow` with an
integer exponent, real and int dimensions, `exp`/`log`/`sin`/`cos` through the
reference's own enclosure rules (`docs/ESIR-v0.2.md` §1.42), and `subject to`
constraints narrowed by the same two passes the reference runs — HC4 inverse
propagation over a node table both compiled backends share, then bisection
(`docs/ESIR-v0.2.md` §1.43), and profile reads, which are compile-time constants
so their enclosure is a point (§1.44). There is nothing left that C refuses about
`certify` and the native backend does not. The comparison
is field for field over the whole record, counters included
(`tests/certify_c.test.mjs`, `tests/certified_parity.test.mjs`), and the
transcendental enclosures are additionally compared interval by interval against
`src/interval.mjs`. No new search power is claimed: the boxes, the gap
and the claim sentence are the interpreter's.

Constraints narrow a box before anything is sampled in it. A forward pass bisects
a dimension and drops a half the constraints have already refuted; a separate
HC4-style inverse pass revises the supported arithmetic comparison predicates in
both engines. On the current `examples/certified_beam.es` run, the certificate is
55 boxes and 173 exact evaluations with 13 inverse revisions (`revised`), while
`narrowed` continues to count bisection halvings; the record's `narrowing` list
says which pass each constraint is eligible for (`inverse_rules` or
`bisection_only`), and a constraint outside the inverse subset never contributes
to `revised`. The reported incumbent and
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
suite includes scalar and enclosure cases for all four. The C backend embeds the
same translation for those four since 2026-12-30, so `print exp(x)` is the same
number in all three engines; what C still refuses is their certified *enclosure*. What it still refuses,
by name and before a toolchain is involved, is the part of a proof it cannot
carry: a discrete dimension, a second objective, a user function in the enclosed
expression, or a builtin outside the supported interval set.

There are two backends, and the second one exists to test the first's claim. The
Rust backend lowers spaces, constraints, profiles, records, functions, tasks,
arrays, budgets, contracts, stores and all three strategies; `src/codegen/c.mjs`
emits C99 for the same declarations — spaces, constraints, laws, profiles,
`fn`/`task`, records, arrays, contracts, budgets, stores, and `grid` with
`all`/`one`/`pareto` and a limit — from the same IR, and refuses the rest by name
(`compile <file> --support --backend c`). A `task` is a function-shaped
declaration with no concurrency semantics, so it lowers there exactly as a `fn`
does (docs/ESIR-v0.2.md §1.30); `service`, `scope`, `observe`, `fit` and
`provide` are what is still refused. `tests/backend_conformance.test.mjs` is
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

A signature can also **declare** the effects its body may perform —
`fn render(x: int) -> int ! {print}` — and the checker holds the body to it
(through the call graph, service methods included): an omitted effect is a
refusal (`ES0801`) that names the callee it arrives through, `! {}` is a claim
distinct from no annotation, and a caller is held to the callee's declaration
rather than its body. Both native backends erase the annotation — the emitted
bytes are identical with and without it.

Every effect the IR derives is one the corpus actually performs: `node
bench/effects_sweep.mjs` runs every example and workload with the interpreter's
trace on and fails if a performed effect is outside the derived closure *or* if
an effect in the vocabulary is performed by no program at all. The gate is what
found `print replay log` performing an untraced `replay`, and what keeps a new
construct from shipping with a derivation no program tests
([`docs/ESIR-v0.2.md`](docs/ESIR-v0.2.md) §1.37).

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
reporting a winner whose score the JSON cannot represent. The semantic IR this implementation does not yet have is specified in
`docs/ESIR-v0.2.md` §3.

What is *not* claimed: speedups over optimized Rust (both native
binaries are rustc output; the Crucible checks result parity and reports
local timings without turning them into language claims), proofs (constraints
are executable evidence), or the constructs only the interpreter runs (`observe`, `fit`, `provide`),
which the native backends refuse by name. `admit`/`refuse`,
`race`/`par`, services and `scope` are no longer on that list: both compiled backends run
them — the first pair with the interpreter's one-bit charge
(`docs/ESIR-v0.2.md` §1.35), the second as a deterministic scan and sequence
(§1.36, which is also why there is no thread in this language), a
`service`'s methods as one emitted function per method called directly, behind a
capability gate the checker decides at the call site (§1.39), and a `scope` body
as one emitted function called before `main`, in source order, with the grant the
checker already used to check it (§1.40). Units have no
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

One layer above the search contract — the L4 ontology that would change what a
genome or a realization *is* — ships as an **interface only**
(`docs/ONTOLOGY-v0.1.md`, `node bin/eigenstate.mjs ontology`): a closed, versioned
vocabulary (entity, attribute, relation, process; `real`, `int`, `bool`, `string`)
and a loader that refuses every way out of it by code. There is no reasoner, no
inference, no consistency check, and no importer: the capability table is all
`false`, nothing under `src/` imports the module, and a promotion candidate or a
meta-constraint that declares an ontology is refused by name. The criterion for
the first real L4 slice is written down with it, so the status cannot drift by
enthusiasm.

