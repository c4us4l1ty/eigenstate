# ESIR v0.2 — implementation status

This document is the *ledger*: what of the semantic-layer ambition (the
removed ESIR-v0.1 draft, preserved in git history) exists in the tree today,
what is partial, and what is still only written down. It is the sole ESIR
specification in this repository.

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
| `module.spaces` | dimensions with kind (`int`/`real`/`bool`/`enum`/`layout`), bounds or enumerated values, dimension vector; layout carries the closed `aos`/`soa` variants and representation marker |
| `module.profiles` | fields with type and value |
| `module.transforms` | parameters, return type, `memoized`, `calls`, `effects`, `effectsClosure`, `serviceCalls`, `serviceCallsClosure`, `status` |
| `module.constraints` | per-constraint `cfgReads`, `profileReads`, check count, `status` |
| `module.searches` | space, profile, constraints, objectives (with cost model), mode, limit, evidence granularity, `strategy`, `guarantee` |
| `module.costModels` | declared cost models |
| `module.inert` | declarations with **no executable semantics** (`capability`; `quantity` left this table in §1.17 — checked in the checker, no codegen — `budget` in §1.18 — lowered to a counter — `law` in §1.19 — lowered as a constraint — and `contract` in §1.20 — lowered as a check around the function) |
| `module.quantities` | each `quantity`: name, dimension, unit, resolved type, checked constants with their values, status (§1.17) |
| `module.budgets` | each `budget`: name, limit, status; the binding one bounds every search in the program (§1.18) |
| `module.laws` | each `law`: invariant text, the searches that name it, status; its predicate is also in `module.constraints[]` with `origin: "law"` (§1.19) |
| `module.contracts` | each `contract`: name, the function it constrains, both clause texts, status; the clauses are also on `module.transforms[].contract` (§1.20) |
| `module.scopes` | each `scope`: name, the capabilities its grant names, body statement count, own-body `effects`/`serviceCalls` and their `effectsClosure`/`serviceCallsClosure` (a scope body is executable code with no transform to hold its effects, §1.24), status — `statically_checked`, because the body is type-checked with `held` narrowed to the grant (§3) |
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

A `capability` or a `cost` model nobody names prints `registered`, and the
former produces a `declared_semantics` obligation whose `discharger` is `none`.
A reader can therefore see from the CLI that the language parses these
constructs without enforcing them; the earlier documentation-only confession is
now a machine-readable field. `budget`, `law`, `contract` and `store` have left
that list — each is executed by both engines, prints `runtime_checked`, and
names `both_engines` as the obligation's discharger. `scope` left it too, but at
a different rung: its body is type-checked with the grant narrowed, so it prints
`statically_checked` and `module.scopes` carries the grant (§3).

The lattice (weakest first): `registered` < `unchecked` < `runtime_checked` <
`statically_checked` < `formally_proven` < `empirically_validated`.

### 1.4 Evidence classification and provenance (spec §7, S-1)

Every returned eigenstate now carries, in **both** engines:

```json
"classification": { "energy_fidelity": "runtime_check", ... }
```

and every search record carries:

```json
"strategy": "grid",
"guarantee": "optimal_over_sampled_points",
"provenance": { "backend": "interpreter|native", "esir": "0.2.0",
                "resolution": 16, "profile": "workstation",
                "source": "examples/orbital_design.es" }
```

`guarantee` names what the search actually establishes. It is
`optimal_over_sampled_points`: the returned point is minimal **on the sampled
grid**, a claim that is true and checkable, rather than an optimality claim over
the mathematical space, which the engine does not establish.

Search records also carry `reuse`, with `enabled`, aggregate `hits`/`misses`/
`evaluations`, and per-constraint counters. Each `constraint_results[]` entry
has a boolean `reused`; this describes constraint-level reuse, not declaration
cache hits or `@derive Memo`. When reuse is enabled, `reuse.constraints` has one
counter record per unique constraint declaration, while `constraint_results`
retains one entry per `subject to` occurrence. Repeating a declaration therefore
shares its cache but keeps separate evidence entries, including which occurrence
was a hit. The optional interpreter `evaluation` block (`evaluatedNodes`,
`constraintNodes`, `objectiveNodes`, `evidenceNodes`, and `otherNodes`) is emitted
only when the benchmark requests `countEvaluatedNodes`; evaluation categories are
async-local, and the block is not a wall-clock or native-backend counter. ESIR
constraint records carry
the transitive `reuse.cfgReads`, `reuse.profileReads`, and fail-closed `pure`
analysis used by both native backends.

A search record also carries `nodeReuse`, a second and independent counter
block: `enabled`, `eligible` (how many subexpressions the plan chose), `hits`,
`misses`, `evaluations` (equal to `misses`: a miss *is* an evaluation) and the
plan's `minSize`. This describes node-level memoization (`src/node-memo.mjs`):
a pure scalar subexpression whose free `cfg` reads are a proper subset of the
space's dimensions has one value per assignment of *those* dimensions, so it is
evaluated once per key and reused by every configuration that agrees on them;
the same expression appearing in two objectives is reused within one
configuration as well. `hits` is work that did not happen — a hit never reaches
`evalExpr`, so it contributes zero to the `evaluation` block. The block is
**interpreter-only**, like `narrowing`: the compiled backends evaluate each node
once by construction, so they have nothing to report and `compile` refuses
`--no-node-memo` rather than imply a native mechanism. Reuse is refused for
effectful subtrees (`print`, `push`, service methods, `replay`, unknown
callees — the same fail-closed purity used by constraint reuse) and for object
values, which are never stored because two configurations must not share a
record or array.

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

`examples/orbital_design.es` declares `work_model` calibrated against measured
wall time (`calibration: "affine-held-out"` with
`measured_on`/`method`/`samples`/`uncertainty` provenance from
`bench/orbital_calibration.mjs`), so every report of the flagship search
states what the objective counts and how it was tied to measured time — on
the named machine/backend, by the named method; it remains uncalibrated
against energy.

Layout dimensions use the same checked enum value representation at the
language boundary, but ESIR retains `kind: "layout"`, `layout: true`, and the
closed variants. Both compiled backends consume that marker to emit independent
AoS/SoA paths and a runtime differential witness (§1.41); a certified search
refuses layout as a representation-only coordinate. `examples/layout_grid.es`
pins the IR and all three execution paths.

### 1.6 Differential testing in the repository

`tests/generator.mjs` generates a legal program from a seed, in one of thirteen
shapes:

| Shape | What it exercises |
|---|---|
| `arith` | promotions, integer `/` vs real `/`, integer `%`, comparisons, printing |
| `control` | `if`/`else`, `while`, `for`, accumulators |
| `records` | record literals, field reads, arithmetic on fields |
| `strings` | string literals with escapes (`\t`, `\"`, `\u{…}`), printing |
| `recursion` | bounded `fact`, `fib`, `gcd` |
| `dims` | dimensions in signatures: `km/s`, `km^2`, `sqrt` of an area, comparisons |
| `units` | unit-typed literals and declarations (`10 km`, `2 min`, `real<km> = a: real<m>`), a record field in metres, compound `km^3/s^2` — the converted values must be byte-identical in both engines |
| `memo` | `@derive Memo` chains: values **and** the per-function hit/miss record must match |
| `strategy` | explicit `grid` / `subsample k` searches: same sample, same `considered` |
| `enum_search` | enum dimensions with a variant named as a literal in a constraint |
| `effects` | `admit`/`observe`/`fit`/`replay`/`store`: the interpreter executes them all; both backends lower `replay`/`store` (§1.23) and `admit`/`refuse` (§1.35), and refuse `observe`/`fit` by name. Services and their methods left this shape in §1.39 — they lower, and the `service` shape below compares them for agreement |
| `concurrency` | `race`/`par` statements whose branches print: the ordering rule (§1.36) is the whole observable, so a backend that scans in the wrong order, or does not stop at all, prints a different program |

**Effect totality (F6).** `effects`/`serviceCalls` on a transform are its
*own-body* facts; `effectsClosure`/`serviceCallsClosure` fold in callees
transitively (fixpoint over the call graph, cycles safe), so a caller cannot
hide an effect behind a calm-looking call graph. Expression-position effects
(`replay` as a value) are recorded on the enclosing transform. The `effects`
obligation and `eigenstate esir` print the closure; `summary.transitiveEffectClosures`
counts transforms whose closure exceeds their own effects. Capability
*coverage* (a gated call must be ⊆ held capabilities) remains the checker's
`ES0502` rule at every hop; the closure is the derived IR record of what each
transform can actually reach (FRONTIER Appendix A.2, slice F6).
| `search` | design spaces with int/real/bool dimensions, profiles, constraints, one or two objectives, `one`/`all`/`pareto`, limits, cost models |
| `refused` | programs the checker **must** refuse: dimension mismatch, void print, literal `% 0`, `main` with parameters, undeclared cost model, two objectives with `mode one` |

`tests/differential.test.mjs` then compares:

- **non-search shapes:** stdout of `eigenstate run --quiet` against the compiled
  binary, byte for byte, including string escapes and printed real formatting;
- **`memo` shape:** stdout *and* the per-function hit/miss record, because a
  program that prints the right numbers while memoizing differently is still a
  divergence;
- **search shape:** the whole evidence record — totals, every objective, the
  complete `constraint_results` record, classification, strategy, guarantee,
  cost model, and provenance — plus the "nothing admissible" case, where both
  engines must agree that nothing was returned and why;
- **refused shapes:** `compile` must fail, and must print the checker error
  verbatim. A disagreement about what is *legal* is as bad as a disagreement
  about a value;
- **`effects` shape:** the contract is an *asymmetry* — the interpreter must run
  the program, and the native backend must refuse to compile it, naming every
  construct it cannot lower (`observe`, `fit`; `admit`/`refuse` left this shape
  for §1.35, `replay`/`store` for §1.23, and `service` for §1.39, which gave it a
  shape that compares instead of refusing). Each variant is generated at least
  once, asserted by a coverage test.
- **`admission` shape:** the counterpart the §1.35 slice added — `admit`,
  `refuse` and a rebinding of an admitted name, compared for *agreement*: both
  engines must print the same numbers, which is what a statement that used to be
  an interpreter-only journal entry could not be held to before. A
  compiler that starts accepting one of these silently, or a refusal that stops
  naming the construct, is the defect this guards against.

`npm test` runs 24 seeds (two per shape); `npm run fuzz N` runs N.

A failing seed reproduces without the test runner:

```bash
node -e "import('./tests/generator.mjs').then(m => console.log(m.generate(6).src))"
```

This replaces the `/tmp` harnesses that produced the H0b findings: those
findings became regression tests, but the *capability* to find new ones lived
outside the repository and died with the sandbox.

### 1.7 Search strategies (spec §8 S-1..S-3)

A search names its strategy and the guarantee is **derived from the name**:

| Strategy | Evaluates | `guarantee` |
|---|---|---|
| `grid` (default) | every point of the enumerated space | `optimal_over_sampled_points` |
| `subsample k` | k distinct points, chosen by a seeded draw | `best_of_k_sampled_points` |

The draw is Floyd's algorithm over splitmix64 with a fixed seed, implemented
identically in `src/solver.mjs` and `src/codegen/rust.mjs`; a differential case
asserts that both engines report the same `considered` count and the same
`sample` budget, and the search comparison asserts identical chosen
configurations, so the engines cannot silently sample different points.

Evidence now separates `total` (size of the enumerated space), `considered`
(points the strategy evaluated) and `admissible` (of `considered`). A
`subsample 64` run over a large space reports `total` in the millions and
`considered: 64`, which is the only honest way to present both numbers in one
record.

**CEGIS narrowing (F5 spike, opt-in).** `evaluateProgram(ast, { excludeBoxes })`
(src/cegis.mjs) feeds discharge-refuted sub-boxes of a law's invariant back
as exclusion constraints: configurations inside a refuted box are not
evaluated (they are inadmissible by the refutation's soundness), spend no
budget, and the record carries `narrowing: { refutedBoxes, skippedConfigurations,
boxes }` — `null` on the default path. `considered` then counts evaluated
points only. This is an interpreter-side search option, not program
semantics: no `.es` syntax, the compiled backend never sees it, and the
default record is unchanged. `strategy certify` refuses the option by name
(certify prunes boxes internally). Measured exit numbers:
`bench/cegis_spike.mjs`.

`eigenstate esir` prints the strategy and budget with the guarantee:

```
  search 'orbital' [one]: constraints [energy_fidelity, trajectory_fidelity] ...
    guarantee: best_of_k_sampled_points via subsample (64 points)
```

### 1.7b A sampled search that does not build the space

§1.7 said `subsample k` evaluates k points while the evidence reports `total` in
the billions. The gate table also said, in the same breath, that the space was
materialised first — so memory was O(total) and a `total` in the billions was a
number the search could print but not survive. That is now fixed in both
engines, and the fix is what makes the large-`total` case real rather than
rhetorical.

- **The space is indexable, not materialised.** `indexSpace(space, resolution)`
  (src/solver.mjs) computes `total` as the product of the per-dimension sample
  sizes and decodes `configAt(i)` from the position, last dimension varying
  fastest and object keys inserted in dimension order — the order and the
  serialisation `enumerateSpace` has always produced, which is why the evidence
  bytes do not move. `enumerateSpace` is now a thin wrapper over it, so the two
  cannot disagree.
- **The Rust backend decodes too.** It used to emit `fn eig_sample_<space>() ->
  Vec<EigSpace_<space>>` of every configuration; it now emits the per-dimension
  value lists (`Vec` of at most `resolution + 1` values) plus
  `eig_grid_len`/`eig_grid_at`, so the search allocates one configuration per
  iteration. `total` is accumulated with `checked_mul` and the interpreter
  refuses a space above 2^53: beyond that a position is not exactly
  representable, and neither engine will guess what was drawn.
- **Measured:** a space of 8 real dimensions at resolution 16 enumerates to
  **17^8 = 6,975,757,441** configurations. `strategy subsample 3` evaluates it
  in **56 ms in the interpreter and 3 ms in the compiled binary**, both
  reporting `total: 6975757441`, `considered: 3`, the same three drawn points,
  and the same winner. A test asserts exactly that parity
  (`tests/native_parity.test.mjs`), and another asserts the interpreter result
  without compiling at all.

**A bug this exposed, and why it mattered.** The first version of that test ran
the interpreter without `checkProgram` first — and ran out of memory. The cause
was not the new code: the solver read `decl.strategy`, which only exists after
the checker annotates it, and fell back to `grid` when it was absent. So any
caller that skipped the checker silently got an *exhaustive* search instead of
the sampled one the program asked for. Harmless while spaces were small, fatal
here. `strategyOf(decl)` now reads the strategy the program actually wrote,
refuses an unknown name or a non-integer count, and says so; whether a caller
checked the program may change *whether* a search runs, never *which strategy*
it uses.

**The C backend joined on 2026-12-30**, and with it the last refusal whose
reason was the strategy rather than the language: `strategy subsample k` used
to be refused by name ("the C backend enumerates the grid"), which made
`examples/budgeted_search.es` an interpreter/Rust program. It now emits the
same draw — Floyd's algorithm over the same splitmix64 stream from
`src/codegen/sampling.mjs`, positions ascending — and decodes each drawn
position instead of walking the grid, so the same O(k) claim holds in all three
engines: rows and evidence are sized by the number of configurations evaluated,
and a reuse cache by the projection's key space (the product of the read
dimensions' sample counts), never by `total`. `tests/subsample.test.mjs` holds
the C draw to the interpreter's on twelve `(space, k)` pairs including `k = 1`,
`k` above the space and the 17^8 case with two constraints; the compiled C
binary evaluates the 6,975,757,441-configuration space in 3 ms, with the same
`considered`, `admissible`, reuse counters and winner as the interpreter.
`certify` remains refused (branch and bound is not implemented in C).

What this is **not**: the search is still defined over the enumerated positions
of a grid. Decoding makes the space addressable rather than free of
enumeration; a strategy whose guarantee does not come from sampling the grid
(interval arithmetic, branch-and-bound, continuous optimisation) still does not
exist in either engine.

### 1.8 Services, and the scope that narrows authority

`service` declarations were previously invisible to ESIR: they are not
transforms, not constraints, and not in the inert list, so a program with a
service violated the totality rule by omission. They are now a module entry:

```
services: [{ name, methods: [{ name, parameters, returns, statements }],
             status: runtime_checked }]
```

Three things about services are worth stating plainly, because the previous
state was worse than "unimplemented":

- **They were unreachable.** The checker registered the signatures and the
  interpreter registered a method table, but name resolution never consulted
  it: `db.get(3)` failed with `Unbound identifier 'db'` at runtime. Method
  calls now resolve, and the methods execute.
- **Siblings were unresolvable.** A method calling another method of the same
  service (`twice` calling `get`) failed both at check time (`unknown function
  'get'`) and at runtime. Siblings are now in scope for the body and for the
  checker's call graph — installed only while that service is checked, so two
  services may reuse a method name, and refused if a method shadows a top-level
  function.
- **Calls are gated iff the service says so.** A service that declares
  `requires [..]` gets a `capability_gating` obligation that the checker
  discharges; a service with no requirements keeps `registered` / `none`, which
  is the honest status. See §1.11 for the rules and what is still not enforced.

`scope` was the last statement-level construct that no engine executed, and it
was refused for exactly that reason. It now runs, and it is the one place
authority is **narrowed** rather than merely recorded: the block holds the
capabilities it names and nothing more, so a gated call inside it is refused at
check time

```
service 'db' method 'get' requires capability 'net', which scope 'sandbox' does
not hold; add 'requires [net]' or widen the enclosing 'requires' list
```

and the interpreter builds the body's service registry from that same grant, so
an unchecked AST gets a runtime refusal (`Unbound identifier 'db'`) instead of
reaching a service the source did not grant. Authority never widens: a scope
cannot hand its surroundings more than it held, and nothing inside can obtain a
capability the enclosing body does not have. The body's declarations run in
source order with the narrowed registry, before `main`, and `eigenstate check`
prints the scope as `statically_checked` with the grant in `module.scopes` —
nothing about it reads as "parsed and ignored".

`examples/capability_scope.es` is the program this describes: `scope narrow`
grants `net`, calls a service gated on it, and prints the result; changing the
grant to a capability the service does not accept makes the same file fail at
check time with the sentence above.

Still absent, and named as absent: grants cannot be attenuated *per call*
(delegation by value), a capability cannot be revoked once granted, and there is
no `provide` into a scope beyond what the program declares. Both backends refused
`scope` by name when this was written; §1.40 lowered it, and the paragraph above
is what makes that sound — the body was already checked.

### 1.9 The backend contract is data, not a second walker

The spec's rule that "a backend's supported subset is data" (§10.3) was the
only route to gate 1 that did not require rewriting expression emission in the
same commit. It is now taken:

- **One refusal table.** `src/esir.mjs` owns `BACKEND_SUPPORT` — the set of
  declaration kinds and builtins the native backend refuses (`observe`, `fit`,
  `provide`, `scope`, `service`, and the `push` builtin; `admit`,
  `refuse`, `replay`, `store`, `budget`, `contract` and `task` have all left the
  row since) — plus
  `backendRefusals(ast, backend)`, which returns the refused names in
  first-use order, deduplicated, and keeps the range-value check that refuses a
  range used as a value rather than as an iteration bound. The codegen module
  no longer has a walker of its own: `UNSUPPORTED_KINDS`/`collectUnsupported`
  are deleted, and `compileRust` refuses from `ir.support.native.refused`.
- **The IR states its own coverage.** Every IR carries
  `support.native = { refused, lowered, inert }`; `eigenstate esir prog.es`
  prints three lines (`lowers:`, `inert:`, `refuses by name:`). The refusal is
  therefore inspectable *before* a Rust toolchain is involved, which matters
  because a refusal is a property of the IR, not of the build machine.
- **`compile --support`** answers the question without compiling: it builds the
  IR, prints the same three lines, and exits 0. `compile` on a program with a
  refused construct still exits non-zero with the unchanged message
  `codegen: the native backend does not yet lower: observe, fit. Run the
  program with the interpreter …` — the text is stability the tests rely on;
  only the *decision* moved.
- **What the backend reads from ESIR now**: the refusal set, and for each
  search the objective names, the strategy and its guarantee, the sample
  budget, and the declared cost model with its unit and calibration. It also
  requires the checker to have annotated declarations (`decl._name`), so
  `compileRust` refuses an unchecked AST instead of guessing.

**What still travelled as AST at that point:** expression bodies. Arithmetic,
calls, casts, field access and statement sequencing were emitted by walking the
checker-annotated AST, so gate 1 was met for *structure and metadata* and not for
*expressions*, and a backend could not yet be written against ESIR alone. §1.12
closes that gap; the sentence is kept here because it was the accurate status for
one commit and the gate table only means something if the difference is visible.

**The measurement, not the claim.** A copy of `src/codegen/rust.mjs` from
`651e5a3` (the AST-walking version) and the IR-driven version were run over
`examples/orbital_design.es`, `examples/design_space.es`,
`examples/pareto_thermal.es` and a new
`tests/fixtures/cost_and_strategy.es` (declared cost model + `subsample 5` +
`mode pareto`, a combination no example used). All four emit **byte-identical**
Rust: 17 945 / 7 561 / 8 578 / 7 099 characters respectively, equal before and
after. `tests/codegen_snapshot.test.mjs` pins the result as four golden files
under `tests/snapshots/`, scrubbing only the source path, the resolution line
and the toolchain semver; `--update` regenerates them, so drift is a deliberate
edit and not an accident. The suite is part of `npm test`.

### 1.11 Capability gating: an obligation that is discharged, not described

Until now `capability_gating` was an obligation every service carried with
status `registered` and `discharger: none` — an accurate confession that
`capability` and `scope` were recorded and never enforced. It is now discharged
for the case that can be discharged statically, and the remaining gap is named
in one sentence instead of implied by silence.

The rules (`docs/SYNTAX-v0.2.md` §4.6b):

- **Root authority is what the program declares.** The set of top-level
  `capability` declarations is the authority the program holds; there is no
  ambient authority beyond it. A `requires` list may only name declared
  capabilities, so a service that needs authority the program never claimed is
  refused at the declaration.
- **`service s requires [a, b]`** gates every method call on the caller holding
  all of `a, b`.
- **`fn f requires [a, b]`** is the authority the body holds *and* a
  precondition for entering it. `requires []` holds nothing; no clause inherits
  the caller's set. Because the caller must already hold the list, entering a
  gated callee can never manufacture authority the caller lacked — the failure
  mode that made the first version of this rule wrong, and that the checker now
  refuses (`fn main requires [] { gated(1) }` with `fn gated requires [net]`).
- **Refusals name the body and the fix**, e.g.
  `service 'db' method 'get' requires capability 'net', which function
  'narrow' does not hold; add 'requires [net]' or widen the enclosing
  'requires' list`.
- **The interpreter repeats the check at runtime.** `eigenstate run` checks
  first, but `evaluateProgram` is a public entry point; a caller that skips the
  checker gets the same error rather than authority the program never declared.
  This is the same rule as `strategyOf` (§1.7b): skipping the checker may change
  *whether* a program runs, never *what it means*.

In ESIR, a gated service now reports:

```
{"kind": "capability_gating", "subject": "db", "status": "statically_checked",
 "discharger": "checker",
 "note": "callers must hold [net]; every call site is checked and the runtime refuses a bypass"}
```

An ungated service keeps `registered` / `none` with the note `declares no
required capabilities: calls are ungated, and this record says so`. A
`capability` declaration stays in `module.inert` — its *name* is now load-bearing
but its grants are still unenforced — and the entry carries a note saying
exactly that, so "inert" cannot be read as "does nothing at all".

**What this does not do.** The grants (`connect(url)`) are never checked; a
capability cannot be attenuated by argument, delegated, or revoked. A `scope`
now does the one thing this section describes honestly — its body runs with its
grant as the authority (§3) — but authority is still a static property of a call
graph plus a narrowed registry, not a runtime object that can be handed on or
taken back.

### 1.12 Expressions in the IR: the backend now reads nothing else

The last thing standing between ESIR and gate 1's exit condition was that
expressions and statements lived only in the annotated AST. `src/esir-expr.mjs`
lowers them into a normalized tree, and `src/codegen/rust.mjs` emits from that:

```
{ k: 'binary', op: '+', l: {k:'ident', name:'a', t:{base:'int',dimension:'1'}},
  r: {k:'num', v:1, t:{base:'int',dimension:'1'}}, t:{base:'int',dimension:'1'} }
```

- **Ambiguity is resolved once.** The AST's `Ident` is four things (a local, an
  enum variant, `PI`, a record constructor in progress) and its `Call` is two (a
  user function, a builtin); the IR has `ident`, `enumlit`, `const`, `recordlit`,
  `call`, `builtin`, and a service call is `svcmethod` — never a function call.
  Types ride on the nodes, so integer-vs-float literals, `{:?}` printing and
  clone-at-call-site are decisions about data, not about annotations.
- **The IR carries what a backend needs and nothing it must re-derive.** Space
  dimensions carry folded `bounds`, so `-1.0` is a number in the IR rather than a
  unary-minus AST node that every backend folds for itself (that spot produced
  the first failure of this rewrite: `foldLimit` only accepted bare literals).
  Constraint predicates carry the source text of each check, because the
  evidence record names a check by what the author wrote.
- **Totality.** Every construct the parser can produce lowers or throws by name.
  That includes what the native backend refuses (`observe`, `fit`, `provide`,
  range): ESIR describes the
  language, and a backend's refusal is a backend decision — which is why
  `support.native.refused` is data on top of a complete description rather than a
  hole in it. Service calls were in this sentence when it was written; §1.39
  lowered them, and `svcmethod` is now a node both backends emit.

### 1.20 Contracts: two clauses, two obligations, and a proof when one exists

`contract C for f { requires <bool>, ensures <bool> }` was the fourth
register-only declaration in I1, and its clauses were checked in an *opaque*
mode where a free identifier was tolerated — so `requires a` was accepted.

- **The clauses travel with the transform.** `module.transforms[].contract`
  carries the lowered `requires`/`ensures` expressions plus the text errors
  quote, so a backend cannot enforce one clause and silently drop the other.
  `module.contracts[]` lists `{name, function, requires, ensures, status}`.
- **Two obligations, one proof.** `precondition` guards the body at every call;
  `postcondition` describes every returned value; both are `runtime_checked`
  with `both_engines` as the discharger. `proof` is what the static analysis
  makes of it (§1.22): `statically_checked` with `interval_arithmetic` as the
  discharger when the analysis settles the postcondition for every input in its
  domain, `registered` with `none` when it does not — and then the note carries
  the analysis's own reason. Either way the clause itself stays
  `runtime_checked`: a proof informs a reader, it never removes a check.
- **`status['contract:<name>']` is `runtime_checked`**, and `contract` leaves
  `module.inert`.
- **Both emitters enforce it** (C since 2026-12-30). The Rust and C backends
  emit the same shape — body under `__es_inner`, wrapper under the plain name
  checking `requires` before the call and `ensures` on the returned value,
  outermost over the memo wrapper so a cache hit cannot bypass the clauses — and
  both print the sentence from `src/contract.mjs` to stderr and exit 1. The C
  backend used to refuse `contract` by name; that refusal row is gone
  (`BACKEND_SUPPORT`, `tests/c_backend_contracts.test.mjs`).
- **Refused rather than recorded** (`ES0405`): no target function, an unknown
  target, a second contract for the same function, a parameter list that does
  not match the function, no clause, or `ensures` on a function that returns
  nothing.

A contract is a runtime assertion layer with an honest status. It is **not**
the prover that `docs/ARCHITECTURE-v1.md` §8 I3 describes, and the IR says so by
keeping `proof` undischarged rather than by claiming a discharge it does not
have.

Hunting for a divergence here found one, and it was in the interpreter. A body
that reassigns a parameter (`x = x + 10.0`) changes the bindings the body sees;
the interpreter evaluated `ensures` in that mutated environment, so
`ensures result <= x` compared the result against the *new* `x` and passed,
while the binary — which keeps its own copy of the argument in the wrapper —
failed on the same program. A postcondition is a statement about the arguments
as passed and the value returned, so the interpreter now snapshots the arguments
(`copyValue`, which is a copy for arrays too) before running the body and
evaluates `ensures` against `{...args, result}`. Both engines give the same
answer, and `tests/hunt.test.mjs` pins it.

### 1.22 A prover for the fragment that can carry a proof

Every contract and every law used to carry the same `proof` record: status
`registered`, discharger `none`, note "nothing proves them for all inputs". That
was true, and it is the gap §8 of `docs/ARCHITECTURE-v1.md` calls I3. What is
now built is the fragment of a prover that can be trusted rather than the whole
of one: `src/discharge.mjs`.

**The enclosure is of the program, not of an idealisation.** Interval arithmetic
that encloses an expression over the *reals* says nothing about the floats the
binary evaluates, so a verdict taken from it would be a claim about a language
nobody runs. Every operation here is round-to-nearest interval arithmetic and
widens by one representable float **only when the operation actually rounds** —
`twoSum` for addition, Dekker's `twoProd` for multiplication, and division by a
power of two is exact while any other divisor keeps the ulp. Widening is sound
because round-to-nearest is monotone and a float is its own rounding: if the
exact result lies in `[s_lo, s_hi]` with float ends, the rounded result does too.
The payoff is the boundary clause, which is how contracts are usually written:
`ensures result <= 2.0` on `return x + 1.0` over `x ∈ [0, 1]` is decided exactly,
because `1 + 1` is exactly `2`. A blanket ulp of slack would report `open`, and
blanket slack is what an implementation gets if it does not test for exactness.

**The second rule exists for one-sided domains.** `requires x >= 0.0` bounds `x`
below and not above, so no magnitude is bounded and no absolute rounding error
is a number; interval arithmetic cannot decide `result >= x` for
`return x + 0.5`, even though the difference is `0.5` everywhere. The
monotone-rounding rule decides it: round-to-nearest is monotone, `x + 0.5 ≥ x`
exactly, so `fl(x + 0.5) ≥ fl(x) = x`. The rule concludes only *true* — it does
not refute the converse, because at large magnitudes `fl(x + 0.5)` *is* `x`.

**Three outcomes, and the third is the feature.**

| verdict | meaning |
|---|---|
| `proved` | true for every input in the analysed domain, in the arithmetic the binary executes |
| `refuted` | false for every input in the analysed domain — a clause that can never hold |
| `open` | not settled, with the reason: a loop, a call, an array, an unbounded parameter, a truncating cast, an enclosure that straddles the comparison, or a branched body whose paths disagree |

`open` is not a failure. It is the analysis declining to make a claim it cannot
support, and every clause left `open` keeps exactly the runtime check it had.
`refuted` is the outcome a proof attempt is best at producing — a postcondition
no input can satisfy, or an invariant that makes a search admit nothing — and it
is reported as the `ES0406` warning rather than left for a run to discover.

**Branched bodies are analysed path by path.** An `if` splits the environment:
each edge refines the subject variable's interval by the guard (subject —
operator — constant comparisons, and their `&&`/`||`/`!` combinations), edges
the refinement proves infeasible — or the guard's own interval proves decided
— are pruned, locals keep their defining expression and are re-evaluated under
each path's environment, and the branches join by interval hull at the merge.
`proved` requires every surviving path to prove the clause, `refuted` requires
every path to refute it, and a body whose paths disagree stays `open`; the
record carries the path count either way. Loops and calls remain refused by
name.

**What the record carries.** `module.contracts[].proof` and
`module.laws[].proof` hold `{kind, subject, status, method, domain, margin,
rule, because, reason}`: the clause as the author wrote it, the domain the claim
is quantified over, the rule that decided it (`interval_enclosure` or
`monotone_rounding`), the margin, and — when `because` is present — the argument
in one sentence, so a reader can disagree with it. `module.proofs` counts them;
`check --json` carries `proofs.summary` and every record.

**The honest non-claims, which are the point.**

- `formally_proven` stays in the status lattice and stays **unused**. The
  argument is a trusted small kernel, not a machine-checked derivation;
  calling it formally proven would be exactly the overclaim this project refuses
  everywhere else. The obligation is `statically_checked`.
- The fragment is arithmetic: `+ - *`, division by a nonzero constant, `abs`,
  `min`, `max`, literals, parameters, and `cfg` fields bounded by their space.
  A branch, a loop, a call to a user function, an array, a record, a truncating
  cast or any other builtin is refused **by name**, not approximated.
- A proof covers the postcondition under the precondition, which is what a
  contract means. An unsatisfiable precondition makes the implication vacuous,
  so it is refused rather than proved from.
- Nothing here reasons about more than one call, so `@derive Memo` purity and
  the `store` log are untouched by it.

Two defects fell out of building it. `provePostcondition` called `describeExpr`
on a null `ensures` before checking for it, which crashed `check` on a
`requires`-only contract (`tests/contracts.test.mjs` caught it in seconds).
And the first version of the analysis tracked a symbolic rounding error instead
of exactness, which made `ensures result <= 2.0` on `x + 1.0` `open` by one ulp —
a prover that cannot decide the boundary case a contract is written against is
not worth the name, so the kernel was rebuilt around error-free transformations.

### 1.23 Stores: the chain rule every engine computes

`store` was the last kind in the `inert` list that anybody expected to leave it
by accident: the interpreter had real semantics (records chained, `replay`
re-deriving the chain), and the emitted binary refused `store` by name. The
obstacle was not effort but *placement* — the chain was JavaScript over
`JSON.stringify`, so no Rust program could reproduce it.

`src/store.mjs` now owns it, and the rule was chosen so that parity is
structural rather than a coincidence of two formatters:

- **Tags and exact payloads.** A record value is an int (decimal), a bool
  (`true`/`false`) or a string (hex of its UTF-8 bytes). A real is refused by
  the checker (`ES0407`) — `1e21`, `1e-7` and `0.1` have no text form both
  languages agree on, and a digest over a drifting rendering is a chain that
  breaks for no reason. This is a real language restriction, and it exists for a
  real reason.
- **FNV-1a 32 over ASCII.** `digest = fnv1a32(prev|name|type|payload)`, eight
  lowercase hex digits, `prev = --------` for the first record. Two operations,
  no rounding, no locale.
- **A log is a file** (`<dir>/<store>.log`, one record per line) behind
  `--store <dir>` / `run --store <dir>` / `compile --store <dir>`. A record
  edited in place stops hashing to its own digest; a deleted record breaks the
  `prev` link. One sentence each, identical in both engines, and no stack trace
  on either side.
- **Seeded once.** If the file exists its first records must equal the
  program's own; a log written by a different program is refused rather than
  adopted, and a re-run reads the same head instead of appending.
- **Observable, at last.** `replay <store>` is now an expression as well as a
  statement: its value is the head digest as an int, so the two engines can be
  compared on something other than "both did not crash". That was the missing
  half — a feature with no observable result cannot be shown to be enforced.

IR: `module.stores[]` carries `{name, chained, encoding, records[{name, type,
value}], status}`; `status['store:<name>']` is `runtime_checked`; the obligation
is `persistence`, discharged by `both_engines`; `store` leaves `module.inert`
and `support.native.lowered`, and — as of the C port below —
`support.c.lowered` too.

**The C port (2026-12-31), and the two divergences it found.** The second
backend carries the same rule (`src/codegen/c_store.mjs`): FNV-1a over the same
`prev|name|type|payload` text, the same line shape, the same four sentences, and
the same open-before-`main`. The port cost little, and it earned its keep by
making two existing disagreements visible — neither of which the Rust backend
could have shown, because both were about *when* and *how strictly* the rule is
applied rather than about the arithmetic:

- **A failed binding used to run the program anyway.** The interpreter reported
  the sentence and then went on to evaluate scopes, eigenstates and `main`; the
  binaries refuse before `main` exists as anything but a symbol. So a program
  that printed before `replay` printed its first line in the interpreter and
  nothing at all natively, and both were exit 1 — a divergence in what the
  program *did*, invisible to a comparison that only looked at the sentence.
  Fail-fast is now the rule in all three engines (`src/program.mjs` sets
  `fatalStore` and skips the rest of the program), and it is the reason the
  obligation says *before* `main`: a store is bound before anything runs, or the
  run stops. It stops the **declaration pass** as well: the binaries exit inside
  the failing store's own initialiser, so a store declared after it is never
  opened there, while the interpreter used to keep binding and write a log file
  no other engine would have written (`second.log`, `tests/persistence.test.mjs`).
- **A line that is not a record is not an edited record.** `parseLine` judges
  the shape first — five fields, a lowercase hex digest, an optional lowercase
  hex `prev`, one of `int`/`bool`/`str` — and only a well-formed record can be
  called *edited* or *unlinked*. The Rust binary checked the link and the digest
  on whatever five space-separated fields it found, so `zzzzzzzz …` was `an edit
  was detected` natively and `unreadable record` in the interpreter. All three
  now read `src/store.mjs` as the rule.

Two smaller claims the port had to settle, both now tested in
`tests/persistence.test.mjs` rather than assumed: a **blank line is not a
record** (it is skipped, so the record numbers in a sentence count records and
all three engines count the same way), and a **log file's bytes are the parity
surface** (the C backend's FNV-1a is a second implementation of the same
arithmetic, so the files are compared byte for byte, not just the head each
program prints).

**One boundary stated rather than closed.** When the file system refuses — a
`--store` that names a file, a log path that is a directory — the sentence's
prefix is the contract: `store '<name>': cannot <create|read> <path>:`. The
reason after the colon is the host's own wording, and the hosts differ: Node
reports `EEXIST`, C's `strerror(errno)` says `File exists`, Rust appends
`(os error 17)`. Naming the store, the operation and the path is what the
engines owe each other; translating three platforms' errno tables into one
dialect would be a claim about hosts rather than about this program, so it is
declared out of the comparison (the reason is still required to be non-empty, so
a failure cannot become a sentence that says nothing).

**The honest non-claims.** The digest is not cryptographic — it detects an edit
or a deletion, not a rewrite by someone who can rewrite the chain. Durability
needs `--store <dir>`; without it the log lives for the length of the run, and
the note says so. There is no concurrency control, no compaction and no
migration: a log's format is its format, and a store whose records changed is
refused rather than upgraded.

### 1.21 A search inside a function body: refused, not skipped

`fn go() { eigenstate { ... } }` parsed, checked — and then did nothing. The
interpreter's `evalStmt` had `case 'Eigenstate': return null` with the comment
"handled by the solver at program level"; it was not, and `run` exited 0 having
searched nothing and spent no budget. The ESIR builder had the matching hole
(`case 'EigenstateStmt'`, a kind the parser never produces), so `check` died on
`TypeError: Cannot read properties of null (reading 'obligations')` after
printing `OK`.

The construct is now **refused** (`ES0601`), for the reason it cannot be
supported: a search statement returns no value any expression can read, so a
nested search can only print a report entry — and no engine runs one. The
refusal names the function and the fix (`declare the search at top level`). If
an unchecked run reaches the statement anyway, the runtime throws instead of
returning `null`. The IR still describes it (`module.searches[].in` names the
enclosing function, and the status key is `search:<space>:<mode>@<fn>`), because
`check --json` has to be useful *while* reporting the refusal, and
`support.native.refused` lists it by name.

### 1.19 Laws: a named predicate, and a proof over the declared box

`law` was the third register-only declaration in I1. Its enforceable form is one
predicate both engines can evaluate:

```
law L { invariant { <boolean over cfg> } }
```

- **One shape for predicates.** A law enters the IR where a predicate goes —
  `module.constraints[]` — with `origin: "law"`, so a backend needs no second
  path and `module.laws[]` carries only what is specific to it (the invariant
  text and the searches that name it). The status key is `law:<name>` and is
  `runtime_checked`, not `constraint:<name>`.
- **Two obligations, deliberately unequal.** `law_invariant` is
  `runtime_checked` with `both_engines` as the discharger: the predicate is
  evaluated for every configuration each naming search visits, in the
  interpreter and in the binary. `proof` is the second claim, and it is a claim
  about *every* configuration in the declared box rather than the visited ones
  (§1.22): `statically_checked` when interval arithmetic settles the predicate
  over the box, `registered` with a stated reason when it does not. `cfg.x >= 0`
  over `x ∈ [0, 1]` is proved; `cfg.x >= 0.5` over the same box is not, and the
  record says which enclosure stopped it.
- **The evidence names its origin.** `constraint_results[]` entries carry
  `origin`, so a run record cannot be read as a `constraint` declaration when it
  was a law.
- **What is refused stays out of the IR**: an equation form, a two-state
  `over (s, s2)` invariant, or a law no search names (`ES0404`).

Two rendering defects surfaced while writing this section, both in the text the
evidence shows for a check: parentheses were dropped from nested expressions
(`60.0 - 0.1 * (cfg.altitude - 200.0)` was reported as
`60 - 0.1 * cfg.altitude - 200`, a different predicate), and an int→real
promotion inserted by the checker was printed as `(0 as ?)`. `describeExpr` is
now precedence-aware and renders both inserted nodes as the expression the
author wrote.

### 1.18 Budgets: a resource bound the IR states and both engines count

`budget name = N` was the third declaration in the "registered and ignored"
list. It is now a bound: the program may evaluate at most `N` configurations,
counted across all of its searches.

- **One rule, four readers.** `src/budget.mjs` owns both the selection rule
  (the binding budget is the smallest limit, ties by name) and the sentence
  produced when it is crossed. The interpreter's search loop, the
  generated-Rust search loop, the generated-C search loop (since 2026-12-30)
  and the IR all call it — the engines cannot disagree about which budget was
  hit or what to say.
- **The counter is in the loop, in the same place.** Every engine increments
  before a configuration is read; with a limit of `N` exactly `N` configurations
  are evaluated, and the (N+1)-th stops the run with
  `budget 'work': configuration limit N reached (the program would evaluate
  configuration N+1)`.
- **`module.budgets[]`** records `{name, limit, status}`, the status table
  reports `budget:<name>` = `runtime_checked`, and the obligation record is
  `resource_bound` with `both_engines` as the discharger.
- **What it cannot bind is refused, not reinterpreted.** `certify` evaluates
  boxes, so a budget beside it is `ES0403`; a budget in a program with no search
  is `ES0403`; a limit that is not a positive integer literal is `ES0403`.

The C backend joined on 2026-12-30, which retired the last refusal whose
sentence was "carries no counter". It is the same counter in the same loop
position: one `static unsigned long long` for the whole program (the bound is
program-wide, so two searches of the same space spend it twice), incremented
before the configuration is read, and on the crossing it prints this backend's
error record — the same bytes the Rust backend prints, from the same sentence —
and exits 1. `evidence: none` still stops the run and prints nothing;
`evidence: on-request` keeps the sentence behind `EIGENSTATE_EVIDENCE`. What the
C backend refused around the bound was the `certify` strategy; `subsample` joined
on the same day and `certify` itself lowered on 2026-12-31 (`src/codegen/c_certify.mjs`,
`tests/certify_c.test.mjs` — the algebraic half, then the transcendentals in
§1.42, `subject to` narrowing in §1.43 and profile reads in §1.44, after which
there is nothing left to refuse), so `examples/degraded_modes.es` (three profile rungs,
1071 configurations under one 1200 bound) and `examples/budgeted_search.es` (48
drawn points of 289) both compile and run in C (`tests/budgets.test.mjs`,
`tests/subsample.test.mjs`).

Two refinements fell out of writing it down. An exhausted budget ends the run
in every engine (the interpreter reports the crossing once and stops, matching
the binary's exit), and `run --quiet` now prints the run's errors to stderr
instead of exiting 1 silently.

A later hunt found the same silence in a second place: `solve` printed the
searches and then exited 1 on `report.errors` without ever printing them, so a
crossed budget arrived as a bare exit code — and `solve` ignored `--quiet`
altogether. Both are fixed: `--quiet` prints only what the program prints, and
the errors go to stderr in every mode, including `--json`. The same hunt
verified the sentence above about reuse: two identical searches over 17
configurations cross a bound of 17 without `--cache` and fit inside it with the
cache, because a reused result evaluates nothing (`tests/budgets.test.mjs`).

### 1.17 Quantities: a type alias the IR can certify

`quantity` used to be listed among the inert declarations: parsed, registered,
never checked. It is now the first kind to leave that list under I1.

- **One dimension, named by a unit.** `quantity delta_v { dimension speed: km/s }`
  registers an alias: inside a type annotation, `real<delta_v>` is
  `real<km/s>` — same dimension, same canonical unit. The checker validates the
  spelling against the unit table, so the alias cannot mean nothing.
- **Facts are constants.** `escape = 11.2 km/s` is folded at check time and
  substituted where the name appears; a fact whose unit is the wrong dimension
  or whose value is not a literal is refused at the declaration.
- **The IR carries the claim.** `module.quantities[]` records
  `{name, dimension, unit, type, facts[], status}`, the status table reports
  `quantity:<name>` = `statically_checked`, and the obligation record names the
  discharger (`type_checker`). A backend needs nothing new: constants are
  numbers by the time a body is lowered, which is why `quantity` stays in
  `support.native.inert` (no code) while no longer being `registered` (no
  enforcement).

What a quantity does *not* do is worth stating, because the natural next guess
is wrong: it adds no arithmetic (units already carry dimensions), it is not a
value, and it carries no tolerance. `budget` (§1.18) and `law` (§1.19) have
since joined it as enforced declarations — as have `contract` (§1.20, with a prover
for a fragment, §1.22) and `store` (§1.23, every engine keeping the same chain).
What remains register-only in I1 is `scope`'s *grants* (the body's grant gates
calls, §3) and nothing else in that list.

### 1.16 Arrays: the first container, and what it changed in the IR

Fixed arrays arrived with three new facts and one deletion:

- **The type carries the length.** `typeToEsir` turns `[real<km>; 3]` into
  `{base:'array', elem:{base:'real', dimension:'L'}, size:3}`, so a backend
  emits `[T; N]` from the IR without consulting the checker or the source.
- **`arraylit` and `indexassign` are node kinds.** A literal is
  `{k:'arraylit', elems:[…], elemType, t}`; an element write is
  `{k:'indexassign', name, idx, e}`. Reads were already `index`; the difference
  is that `index` now has a lowering instead of a refusal. A write that goes
  deeper than one index — any path with a field step or two indices — is
  `pathassign`, added by §1.25; the single-index form above is kept unchanged
  on purpose, so the programs that existed before it keep their digest. A `for`
  over an array carries `over:'array'` and its element type (§1.26) rather than a
  new statement kind, and a range `for` keeps its original shape.
- **`index` left the refusal table, and nothing replaced it.** The native
  backend lowers both node kinds. Slice 1 then refused *element types* at check
  time (`records and strings have clone semantics the native backend does not
  implement element-wise yet`) rather than letting a backend fail later at
  compile — and slice 2 removed that refusal by fixing what it named, below.

Lowering `index` also settled two behaviours the IR had to state, because both
engines must agree:

1. *Bounds checks are one sentence.* Reads and writes go through `eig_index_get`
   / `eig_index_set`, which panic with the interpreter's exact message; Rust's
   own panic would be equally fatal and differently worded.
2. *Arrays are values.* Rust copies `[T; N]` on assignment, argument passing and
   return; the interpreter copies at the same three points. Without that,
   `let out = dv; out[0] = …` would change the caller's array in one engine only.

**The exit condition, measured two ways.**

1. *Byte-identical output.* A copy of `src/codegen/rust.mjs` from `c5e5bee` (the
   AST-walking version) and the IR-driven version emit the same bytes for
   `orbital_design.es` (17 954 chars), `design_space.es` (7 521),
   `pareto_thermal.es` (8 538), `cost_and_strategy.es` (7 032) and
   `capability_gate.es`. The five golden files in `tests/snapshots/` were already
   committed, so they were not regenerated for this change: they had to match.
2. *The strong form.* `tests/esir_expr.test.mjs` builds the IR, then calls
   `compileRust` with the IR **and an AST whose declarations have been emptied**.
   The bytes are identical. That is the check that could not have passed before
   this section existed: it fails if any part of codegen still reaches into the
   AST, no matter how indirectly.

**Slice 2 (2026-12-31): the element-type refusal was true, and removing it was
the smaller fix.** The refusal above named a real gap, so the gap was closed
instead of the message kept. What was actually broken had nothing to do with
arrays: `let b: Point = a` did not compile natively at all, because a read of a
non-`Copy` place moves it in Rust while an Eigenstate value stays usable — and
the same was true of `let b: string = a`. Two more failures sat behind the
element-type rule: an array of records could not be passed to a transform that
reused its argument (`borrow of moved value`), and element reads went through
`eig_index_get<T: Copy>`, which no array of records satisfies.

The fix is one rule at one place. A place (`ident`, `field`) whose IR type is
not `Copy` — a record, a string, or an array of either — emits `.clone()` in the
Rust backend when it is read in a *value* position, and the array helpers are
bounded by `Clone` instead of `Copy` (`src/codegen/rust.mjs`). Every value
consumer goes through that one expression emitter, so `let`, `assign`, call
arguments, record fields, array elements and `print` all get the value semantics
the interpreter already implemented, and no call site needs its own clone flag.
Addressing a place does not clone it: `p.x` reads one field out of `p` rather
than copying the record, and an element read returns the clone the bounds check
already produced. That distinction is also why the emitted corpus got *smaller*:
the old call-site rule cloned any record-typed argument, including a call result
that was already a temporary. The checker then
allows `int`, `real`, `bool`, `string`, an enum variant, a record, and nested
arrays as element types — everything both engines have storage for.

What that bought, measured on the three engines rather than promised:
`tests/arrays.test.mjs` runs a six-program aggregate corpus (record elements,
string elements, nested arrays, a record holding an array, a record copied and
reused, a string copied and reused) through the interpreter and both compiled
backends and compares stdout byte for byte; `tests/backend_conformance.test.mjs`
states the same six as an obligation every backend owes; `tests/generator.mjs`
gained four seeded shapes (`arrays_records`, `arrays_strings`, `arrays_nested`,
`copies`) and the differential suite's default seed count is now derived from
`SHAPES.length`: a fixed sixteen had quietly stopped covering the newest shapes
as the list grew, and the suite's "every shape is actually generated" test did
not catch it because that test samples `SHAPES.length * 2` seeds rather than the
seeds the comparison half uses; and `tests/erasure_parity.test.mjs` gained the two rows
the accounting needed — a record element write (128 bits: the element's fields,
not the array) and a string rebinding (0 bits, `unaccounted: 1`, counted the same
way by both emitters rather than guessed at a pointer width).

Two limits stay stated. Records are compared structurally but there was no
record element *field write* syntax (`cs[0].v = 1.0` was a parse error), so the
aggregate element surface was: whole-element writes, reads through field access,
and copies at the three boundaries. The first of those two limits is gone —
§1.25 added the path write this section had to work around — and the second
stands: the copy is a value semantic, not a performance claim. §1.26 then closed
this section's list of deliberate absences: `print xs`, `len(xs)` and
`for x in xs` all lower in the three engines, under one text contract. And the clone is a value
semantic, not a performance claim: an array of records copied into a loop body
copies, exactly as the interpreter does, and no escape analysis was attempted.

Writing the totality test also revealed three things the language does *not*
have, which the tests had to be rewritten around: `as` exists only in
`minimize <expr> as <name>`, not as a cast operator anywhere in an expression;
there are no array literals; and a record literal requires the record name to
start uppercase (`SYNTAX-v0.2` §2), so `record point { … }` can be declared but
never constructed. None of these is a regression from this work; all three are
now known rather than assumed.

### 1.13 A search whose guarantee is not "best of the points I sampled"

Every strategy before this one ranked a set of evaluated configurations. `grid`
evaluates the enumerated space (which for a real dimension is `resolution + 1`
values, not the interval), `subsample k` evaluates `k` of them. Both are honest
about it — `optimal_over_sampled_points`, `best_of_k_sampled_points` — and both
say nothing whatsoever about the configurations they did not evaluate. For a
space with two real dimensions, that is all but finitely many of them.

`strategy certify <tolerance> [<box budget>]` answers a different question, and
the difference is the point of this section:

> Given the objective `f`, the incumbent value `v` and the tolerance `t`, is
> there a configuration anywhere in the space whose `f` is below `v - t`?

**The method** (`src/certify.mjs`, `src/interval.mjs`). Partition the space into
boxes; enclose `f` over each box with outward-rounded interval arithmetic;
discard a box only when the enclosure proves nothing inside it can beat the best
exactly-evaluated feasible point found so far. When no box survives, no such
configuration exists — `certified_optimal`. When the budget runs out first, the
surviving boxes still bound the truth from below, and the gap between that bound
and the incumbent is reported as a **proven** number — `certified_gap`.

Four rules make the claim meaningful, and each is a place where the obvious
shortcut would have made it false:

1. **A box dies only on evidence.** Refuted if a constraint line is *definitely*
   false over the whole box (`&&`/`||` handled three-valued: an undecided line is
   not evidence against feasibility); pruned if its upper bound cannot beat the
   incumbent within the tolerance. "I could not decide" keeps the box alive.
2. **The incumbent is a real point.** Sampling inside a box evaluates the program
   exactly, and the reported configuration is one of those evaluations. An
   enclosure endpoint is never reported as a result — the failure mode this
   repository keeps returning to is a number no execution produced.
3. **Enclosures round outward**, one representable float per operation, and the
   stopping rule uses the tolerance rather than an equality. A box that spans
   zero is squared *tightly* (`[-2, 1]² = [0, 4]`, not the `[-2, 4]` that
   independent multiplication gives), because the dependency problem is what
   separates "prunes in 21 boxes" from "never converges".
4. **What cannot be enclosed is refused by name, at check time.** A user function
   call, `%`, or a builtin outside `abs`/`min`/`max`/`sqrt`/`pow` (literal integer
   exponent)/`exp`/`log`/`sin`/`cos` has no interval form, so the guarantee was
   never on offer and the program is rejected with the offending construct
   quoted. The runtime refuses the same construct if the checker was skipped.
   `floor`/`ceil` stay outside: a step function's interval image is the whole
   line unless the box happens to miss the step, which prunes nothing and
   proves nothing.
5. **Constraints narrow before they prune.** Two passes run in both engines in
   the same order. First, HC4-style inverse propagation revises the supported
   arithmetic comparison predicates over numeric `cfg` variables, constants,
   unary minus, `+`, `-`, `*`, `/`, and squares (`src/hc4.mjs`). Every inverse
   result is intersected with the current forward enclosure; an empty
   intersection proves infeasibility, while an unknown or zero-containing
   inverse operation leaves that direction unchanged. Second, `narrowBox`
   bisects each dimension and drops a half whose constraints are definitely
   false, up to six halvings per dimension. The forward pass uses only the
   refutation test above, and the inverse pass is covered by sampled
   feasible-point preservation tests plus exact interpreter/native certificate
   parity. `narrowed` counts bisection halvings; `revised` counts inverse
   coordinate tightenings; `pruned_infeasible` counts boxes killed outright, and
   since §1.48 the record also says which pass each constraint is eligible for
   (`narrowing`).
6. **Transcendental enclosures use the same rules in both engines.** `exp` and
   `log` are monotone, so the image of a box is the image of its ends;
   `sin`/`cos` additionally check whether the box straddles a critical point and
   take ±1 when it does, and a box wider than a period is enclosed by [-1, 1].
   Phase containment is conservative: an uncertain critical point keeps the ±1
   bound rather than risking an interior extremum. The generated Rust embeds the
   V8 fdlibm translation for the four scalar functions as well as emitting the
   same outward-rounding rules (`src/codegen/fdlibm.mjs`,
   `src/codegen/rust.mjs`). Tests require containment by dense and critical-point
   sampling (`tests/certified_search.test.mjs`) and exact certificate parity
   (`tests/certified_parity.test.mjs`); those are evidence, not a new formal
   proof of libm correctness. Every enclosure operation still rounds outward.

**Measured.**

| program | space | result |
|---|---|---|
| `examples/certified_beam.es` | 2 reals, h³w ≥ 2e-4, minimize h·w | `certified_optimal`, area 0.004313802083333333 at h = 0.21569010416666665, w = 0.02, **proven gap 0.000009114583333334064**, 55 boxes, 173 exact evaluations, 13 inverse revisions |
| bowl, 2 reals, dense feasible set | x² + y² ≤ 4, minimize (x-0.5)² + (y+0.25)² | `certified_optimal`, objective 0 at (0.5, -0.25), **21 boxes**, 71 evaluations, 1 inverse revision |
| same space, budget 4 | — | `certified_gap` 0.3125 with incumbent 0.3125; the true optimum is 0 and `inc - gap ≤ 0` holds |
| `x > 2` over `[0, 1]` | — | `proven_infeasible`, 1 box |

For comparison: the beam at resolution 16 is 289 grid points and returns the best
of those 289 with no statement about the rest; at resolution 100 it is 10 201 and
still cannot say how far from optimal it is. The certified search does not sample
a grid at all, and its 173 evaluations are incidental to the proof rather than the
whole of it.

**What is *not* claimed.** Stated here because a proven gap invites over-reading:

- The enclosure bounds the objective's **real-arithmetic** value over a box. The
  accumulated rounding of a chain of float operations is *not* bounded by this
  version, so "certified within 1e-5" is a statement modulo float noise of the
  objective's own evaluation. With tolerances ≫ 1e-12 this is immaterial; it is
  not zero, and it is not hidden.
- Constraint propagation has two explicitly bounded passes. The forward pass is
  box consistency: a half is discarded only when a constraint line is definitely
  false, so every feasible point survives. The inverse pass is HC4-style revision
  for the arithmetic subset listed in rule 5, not a general solver for every
  expression. Boolean connectives, profiles, and builtins outside that subset
  remain on the forward path; strict inequalities are treated conservatively,
  and zero-containing inverse denominators do not produce a guessed bound. The
  report distinguishes `narrowed` (bisection halvings), `revised` (inverse
  coordinate tightenings), and `pruned_infeasible` (boxes killed outright). On
  the current beam run these are 55 boxes, 173 evaluations, 13 revisions, and a
  proven gap of 0.000009114583333334064; this is a pruning observation, not a
  wall-clock speedup claim.
- **The strategy is no longer the interpreter's alone.** The emitted Rust runs
  the same best-first box search over the same outward-rounded enclosures:
  `src/codegen/rust.mjs` emits the interval arithmetic, the sampler that picks
  interior points, the split rule, the heap and the stopping rule.
  `tests/certified_parity.test.mjs` compares the two certificates field by field
  — status, gap, boxes, splits, evaluated, remaining, both prune counts, the
  incumbent's configuration and value, and the claim sentence — and the numbers
  agree exactly, not approximately, on every program in that file including the
  beam example (55 boxes, 173 evaluations, 13 revisions, gap 0.000009114583333334064).
- The native subset is narrower than the interpreter's, and says so by name.
  A discrete dimension (the emitted enclosure carries real and integer
  coordinates, not variant sets), a second objective, a user function inside the
  objective or a constraint, and a builtin outside the enclosure set are each
  reported by `compile --support` as
  `search strategy 'certify': <reason>`. The interpreter still accepts the first
  two; the backend does not pretend to.
- The native enclosure carries `exp`/`log`/`sin`/`cos`. The generated Rust uses
  an embedded translation of V8's fdlibm paths for these scalar functions, so a
  host Rust libm one-ulp difference cannot silently change an incumbent or a
  certificate. The interval routines apply the same outward rounding and
  conservative critical-point rule as `src/interval.mjs`; the parity tests
  compare complete certificates, including the incumbent value and claim.
- `mode one` with exactly one objective only: a Pareto front has no single gap.

### 1.14 Units: a conversion is a node, not a backend opinion

A dimension is not a unit. `km` and `m` are both `L`, so every check invented so
far passes on a program that adds kilometres to metres — and then one of two
things happens, both bad: each engine decides for itself whether to rescale (the
divergence class ESIR exists to prevent), or nobody rescales and the program
prints a number in the wrong scale with a clean bill of health. This gate closes
that hole the only way ESIR can close a hole: by putting the decision in the IR.

**The rule (chosen, not inferred).** Asked how conversion should behave, the
answer taken was *strict*: never coerce. So the checker refuses

```
operator '+': cannot combine real<km> and real<m> — same dimension, different units;
convert one of them first, e.g. 'let b_in_km: real<km> = b'
```

and *converts* wherever the author already wrote the unit down — a `let` or
assignment annotation, an argument, a return, a record field, a space dimension's
bounds, and both sides of a comparison (a comparison yields `bool`, so there is
no third unit in which to be wrong). `km` and `m` stay the same dimension
throughout; only the factor moves.

**The node.**

```
{ k: 'convert', e: {k:'ident', name:'a'}, factor: 1000, from: 'km', to: 'm',
  t: {base:'real', dimension:'L'} }
```

- `factor` is `from.scale / to.scale`, computed at check time from
  `src/units.mjs`'s table (`m=1, km=1e3, s=1, min=60, kg=1, g=1e-3, N=J=W=A=V=1`).
  It is data on the node, so no backend consults a unit table.
- Spelling differences that are not scale differences insert **nothing**:
  `real<J>` and `real<N*m>` are both 1, so `let j: real<J> = k` costs zero
  multiplications.
- A unit with no known factor is a checker error, not a factor of 1
  (`cannot convert real<L> to real<m> — no known conversion factor for 'L'`), and
  an `int` target refuses a scaling conversion rather than truncating silently.

**Four lowerings, one multiplication.** The interpreter evaluates
`Number(inner) * factor` (`src/runtime.mjs`); the IR carries `convert`
(`src/esir-expr.mjs`) and Rust emits `((a) * 1000.0f64)` (`src/codegen/rust.mjs`);
the certified search evaluates it as an interval scaled **outward**
(`src/interval.mjs`'s `scale`: `nextDown(lo*k)`/`nextUp(hi*k)`, swapping for
negative `factor`), so a converted constraint is still enclosed soundly rather
than being declared un-enclosable.

**Evidence stays in the author's units.** `src/exprtext.mjs` prints a `convert`
as its inner expression, so the recorded check reads `cfg.x / cfg.t >= 1 km/min`
— what was written — while the arithmetic that decided it used `1/60 km/s`. The
two never disagree, because the constant is the same one the engines multiply by.

**Two silent unit bugs this gate found and fixed** (both were reachable from
source, and both are now tests in `tests/units.test.mjs`):

- `parseUnit`'s group branch lost signs and exponents: `(km/s)^2` parsed as
  `L*T*^*2` — a *dimension named `^`* — and `m*(km/s)` flipped the time
  exponent. Rewritten as one recursive descent with the group's exponent applied
  to the whole group; `(km/s)^2` is `L^2*T^-2`.
- Composing unit *strings* concatenated them, so `km/s` divided by `km` was
  spelled `km/s*km` (1e6) instead of `1/s`. Composition now rebuilds the string
  from factor/exponent pairs and cancels; where the flat grammar cannot express
  the result (`1/(kg*m/s^2)`) the spelling is `null` and the scale — which is
  what conversions use — stays exact.

**Not built.** No offset units (`degC` has no additive identity in this model),
no conversion *function* to call explicitly (a conversion exists only where a
type declares it), no unit inference for printing, and no `real<m>` → `real<km>`
shorthand beyond writing the target type.

### 1.15 Lineage: what a result is a function of

ESIR v0.1 §3.1 defines `Dependency` as an edge `u → v` meaning "v's value is a
function of u" (§12 lists it as *partial: no graph, no invalidation*). This gate
builds the graph and the invalidation. Declaration lineage remains the input to
search-result reuse; candidate lineage and promotion history are a separate
offline journal, not an ESIR declaration edge. `src/promotion.mjs` and
`docs/PROMOTION-v0.1.md` now retain content-addressed candidate artifacts,
origin/lineage digests, explicit admission decisions, and replayable
promotion/rollback history. Representation witnesses are schema-validated and
require an executable verifier before promotion; no structural M5 candidate or
autonomous evolution is implied.

**A digest per declaration, and a digest per closure.** `src/lineage.mjs` hashes a
canonical projection of each declaration (`sourceShape`: checker annotations and
checker-inserted `Cast`/`Convert` wrappers removed, checker-*resolved* fields such
as the default `strategy` removed, keys sorted). Each declaration's closure digest
then folds in the closed-over digests of everything it references:

```
Fn         scorer                2b0a…  ← Fn:gain
Constraint within                9c31…  ← Fn:scorer, Profile:goal
Eigenstate ·                     5e77…  ← Constraint:within, Space:line
search line#0: key 0d5b…
  closure: 5e77… Eigenstate:#3  9c31… Constraint:within  2b0a… Fn:scorer  …
```

Two properties are load-bearing and are tested:

- **Transitive.** Changing a leaf three edges away (`gain`) moves the key; the
  test that changes `main` — a declaration no search reaches — requires the key
  *not* to move. A key that only hashed the file would pass the first test and
  silently fail this one the first time a program had two searches.
- **Stable.** Checking annotates and rewrites the tree, so the digest is taken
  over the source shape, not the worked-on tree: a checked parse and an unchecked
  parse of the same text key the same. Recursion (self or mutual) is handled by
  digesting strongly connected components, so a natural `fib` does not hang the
  graph builder. Reformatting and comments change nothing (the lexer dropped them
  already); a literal, operator or type changes the digest.

**The closure is what can change the result, not what the search names.** Two
declarations were missing from it, and both misses were wrong answers rather than
slow ones:

- **A budget is program-wide.** The binding limit is the smallest across the
  program and the counter spans every search (`src/budget.mjs`), so no search
  names it — and with a warm cache, lowering `budget work` from 64 to 10 reused
  the result computed under 64, reporting a winner for a run that is refused as a
  budget crossing.
- **`replay <store>` names a store without an `Ident` node.** A constraint may
  read a chain head, which is a function of the store's declaration, so the store
  is a dependency like any other; the reference now resolves.

Both are in every applicable search's closure, and `tests/lineage.test.mjs`
holds them there: a lowered budget must miss the cache and fail honestly.

**Reuse is exact; a miss explains itself.** `eigenstate solve <file> --cache <dir>`
stores each search's result under the digest of *(its closure, the resolution, the
tool identity)* and reuses it only on equality — there is no time-based staleness
and no "probably unchanged" path, because each of those is a way to return a
number that was true of a different program. Constraint-reuse and node-level-memo execution modes are
separate physical-cache namespaces: `--no-constraint-reuse` appends
`-constraint-reuse-disabled` to the storage key and `--no-node-memo` appends
`-node-memo-disabled`, while `lineage.key` remains the
source-lineage digest. An entry written before either counter block existed is
recomputed rather than reused, so a report never omits a counter it claims to
have measured. When the key does not match, the
stored entry still carries the per-declaration digests it was computed from, so
the report names the cause in the author's vocabulary:

```
cache: 0 reused, 1 computed (/tmp/cache)
  orbital#0: profile workstation changed
  orbital#0: resolution changed (16 → 8)
```

A cache entry that cannot be parsed, or whose contents disagree with its own
filename, is an **error** (`CacheError`, exit 1), not a silent recompute: a
corrupted cache is exactly where "just do it again" hides a bug in the cache.

**In the record.** Each search record now carries the block the cache keys off,
so a run's own JSON answers *what is this result a function of* without a second
command — and the compiled binary carries the identical block:

```json
"lineage": {
  "key": "9a600899…",                     // source-lineage digest; cache.key may add the opt-out namespace
  "self": "Eigenstate:#5",                // the declaration this describes
  "decl": "8745cc2a…",                    // that declaration's closure digest
  "resolution": 16,
  "tool": { "version": "0.2.0", "esir": "v0.2.0", "lineage": 1 },
  "closure": [ { "decl": "Constraint:fast_enough", "digest": "d681f238…" },
               { "decl": "Space:cruise",           "digest": "fe98bfcf…" }, … ]
}
```

`key` is not a lookalike: it is produced by the same function from the same
inputs the cache uses, so the record can be *checked against* the cache rather
than merely agreeing with it by accident (`tests/lineage.test.mjs` asserts the
equality). Everything except the resolution is in the IR — the closure is a
property of the source, the resolution a flag of the run — which is what lets the
native backend emit the block from the IR alone: the compiler bakes it in at
compile time rather than shipping a digest implementation, and
`tests/differential.test.mjs` compares the field with the rest of the record.

**Measured.** `examples/units_and_conversion.es` and `examples/orbital_design.es`:
the second run of either reuses; editing one profile bound of the orbital example
invalidates it with `profile workstation changed`; editing `main`'s print does
not; changing `--resolution` invalidates with both values named; two searches in
one file are cached independently, and editing one's profile invalidates only
that one. A reused result is byte-identical to the computed one apart from the
`cache` block (a test compares the JSON with that block stripped).

**Not built, and therefore not claimed:**

- **Candidate lineage in ESIR's sense** — parent candidate, transformation
  history, promotion state inside the ESIR evidence record. What is built here
  is *declaration* lineage: which declarations a result is a function of. The
  separate offline journal in `docs/PROMOTION-v0.1.md` retains candidate
  lineage and promotion state, but it is not silently added to ESIR records.
- The digest is **per file**, not per module graph: there is no multi-file
  lineage because the language has no imports.
- Searches are cached; `main`'s side effects are not, so `--cache` is a `solve`
  flag and not a property of `run`.
- The ESIR record carries *declaration* lineage only. Candidate lineage is in
  the separate offline journal, not in this record (the first bullet above).
- A search *statement* inside a function would have no declaration of its own to
  describe. The checker refuses that form outright ("no engine runs a search
  statement"), and `src/lineage.mjs` refuses to invent a closure for it rather
  than describing the enclosing function as if it were the search.
- No pruning or garbage collection: entries are keyed by content, and deleting
  the directory is the documented way to forget.

### 1.24 Effect totality: the classification is data, and the engine is the measurement

F6's first half landed on 2026-12-30 as *derivation*: each transform carries its
own-body `effects` plus an `effectsClosure` folded over the call graph. A closure
is a claim, and a claim that misses an effect looks exactly like a complete one —
nothing in the IR could tell `main(print)` apart from a `main` that also admits.
This section is the part that makes the claim checkable, in three parts.

**1. The classification is data, and total (`src/effects.mjs`).** A closed
vocabulary `EFFECTS` (ten names, each with a sink and a sentence), a statement
table, an expression table, and explicit *pure* lists. `effectOfStatement` /
`effectOfExpression` classify a kind or throw; `assertEffectTotality(GRAMMAR_KINDS)`
refuses (a) a grammar kind in neither table, (b) a kind in both, (c) a table
entry for a kind the grammar does not have, (d) an effect name outside `EFFECTS`.
`buildEsir` calls it before it walks anything, so a grammar addition whose
disposition nobody wrote fails on the first program instead of being recorded as
pure by omission. `eigenstate esir --effects` prints the table itself — the
vocabulary with its sinks, both classifications and the explicit pure lists —
so the disposition of a construct is something to read, not to infer from a
`switch`. The private `EFFECT_STATEMENTS` switch that used to live in
`src/esir.mjs` is gone: the table is the only place a disposition is written, and
the capitalized `Race`/`Par` keys it used to carry are classified alongside the
lowercase kinds the parser actually produces.

| effect | sink | recorded at |
|---|---|---|
| `print` | stdout | `PrintStmt` |
| `admit`, `refuse` | journal | `Admit`, `Refuse` |
| `observe`, `fit` | evidence | `Observe`, `Fit` (and expression-position `Replay`) |
| `replay` | store | `Replay` |
| `provide` | service | `Provide` |
| `race`, `par` | concurrency | `race`/`Race`, `par`/`Par` |
| `scope` | capability | entering a `scope` body |

**2. The engine's half: every executed effect is attributed to a region.**
`evaluateProgram(ast, { traceEffects: true })` adds
`report.effects = { by_transform, observed, method }`, where the owner is
`scope:<name>`, else the innermost transform whose body ran, else
`(top level)`. Default runs are unchanged — the option is off and the report is
byte-identical without it (`tests/effects.test.mjs` asserts both).

**3. The measurement.** `bench/effects_sweep.mjs` runs the corpus (`examples/` +
`bench/workloads/`, resolution 2), compares every observation against the derived
closure of the region that performed it, and exits 1 listing any effect the
engine performed that the IR did not claim. `tests/effects.test.mjs` asserts its
verdict out of process — the corpus runs real searches, and under `node --test`
the same work costs about nine times as much, because the runner's async
instrumentation is paid on every `await` — exercises one program per vocabulary
entry so no effect is only *declared*, and drives the totality check through each
of its failure modes.

The sweep found one hole on its first run, and that is the argument for building
it: a `scope` body is executable code, but the IR gave it no effect set at all
(`{ name, capabilities, statements, status }`), so `examples/capability_scope.es`
narrowed authority and printed with nothing derived to compare against. Scope
nodes now carry `effects`/`effectsClosure`/`serviceCallsClosure` — entering the
scope is the `scope` effect, and the body's callees are folded in the same way a
transform's are — and the interpreter attributes what the body does to
`scope:<name>` rather than to `(top level)`.

What this does **not** claim. The closures are not claimed minimal: the trace
sees the paths that ran, so a branch nobody took can still contribute an effect
the closure conservatively names, and no dynamic observation can prove a bound
*decrease*. Corpus coverage, which this section once listed as a gap, is gated
since §1.37, and the notation `f : A → B ! ℰ` is v0.2 syntax since §1.38.

### 1.25 Path assignment: one grammar for three engines, and a copy that had to get deeper

Records and arrays are values, but until now a value could only be replaced
wholesale: `cs[2] = …` was legal and `cs[2].v = 1.0` was a parse error, and a
nested array could be read `m[1][0]` but written only one index at a time. The
missing statement is small and the rules it needs are not, which is why it is a
slice of its own.

**One path, parsed once.** `parseAssignPath()` reads
`Ident ('.' IDENT | '[' expr ']')* '='`, with each index expression taken from
the ordinary expression parser (the old code scanned tokens to the matching `]`,
which cannot nest), and backtracks to the statement start if the result is not
an assignment: a record literal `P { … }` at statement start must not be mistaken
for a target with an unread `=`. A path of zero steps stays `Assign`; a path of
any length stays a single statement, `PathAssign { name, steps, expr }`, so the
checker, the runtime and both emitters walk the same ordered list instead of
each re-deriving one.

**The IR's compatibility promise.** The encoding distinguishes two cases:
exactly one index step keeps the v0.2 node `{k:'indexassign', name, idx, e}`,
byte for byte, so no existing program's IR digest, lineage key or
declaration-cache entry moves; anything else is
`{k:'pathassign', name, path:[{k:'idx', e} | {k:'f', name}], e, wt}` with `wt`
the type of the final place. `tests/path_assign.test.mjs` asserts both halves
of that rule so the promise cannot quietly lapse.

**The copy had to get deeper, and that is the whole reason this is a semantic
slice.** The interpreter copied records and arrays shallowly at the boundaries
that make a value a value (assignment, argument passing, `return`). That was
invisible while assignment could only replace a whole variable: `let b = a` gave
`b` fresh slots, and a write to `b[i]` could not reach `a`. A path write makes
the element reachable, so `let b = a; b[0].f = 1` would have written into `a`
in the interpreter and nowhere else — a three-way divergence introduced by a
feature that looked like syntax. `copyValue` in `src/runtime.mjs` is now
recursive over arrays and records (plain objects, explicitly not
`structuredClone`), and the test that would have caught it holds
`let b = a; b[0].x = 100` to `a[0].x == 1` in all three engines.

**Evaluation order, and a write that is also a read.** Every index is evaluated
first, then the value, then the descent: `xs[i] = xs[i] + xs[i + 1]` reads the
array it is about to write, and `f(xs, xs[0])` cannot observe a half-written
array. The reference emitter builds one temporary per index plus one for the
value before taking a single `&mut` borrow, so the Rust borrow checker enforces
the same order the interpreter already had; a place that is already a reference
is *reborrowed* (`eig_index_ref(p, i)`, not `&mut p`) and a path that ends at
an index is dereferenced (`*place = v`), both of which the first two compile
attempts got wrong (E0308, E0594/E0596 on an immutable parameter: the emitter
only marked parameters `mut` for the two statement kinds it knew, and now knows
three).

**A fourth destroy-site: `field`.** A field write destroys the field's storage
and an element write destroys an element's, and the accounting must not add
them together: the interpreter charges `field` with `width(fieldType)` and the
two emitters count the same site, so `{"bits_erased":…,"rebind":…,"element":…
,"field":…,"loop_let":…,"unaccounted":…}` still reads the same on all three
engines. The new row in `tests/erasure_parity.test.mjs` writes a field twice
through an element and once on a plain record, and one nested-array element:
256 bits that are 3 × 64 (fields) + 128 (one `[int; 2]` element), identical in
C, Rust and the interpreter.

**Refusals by name, not by accident.** A field of something that is not a
record (`ES0900`, "field assignment needs a record"), an unknown field
(`ES0205`, "record 'P' has no field 'nope'"), a field with a value of the wrong
type (`ES0900`, "field 'x': expected int, got real"), a non-`int` index, and a
constant index out of bounds (`ES0306`, naming the *array* the index violated —
`'m'[1]` for `m[1][5]` — rather than the failing step) are all rejected at check
time. Nothing about a path write is accepted and then silently mis-lowered.

**Evidence it ships with.** `tests/path_assign.test.mjs` is six tests. One holds
seven programs to digit-for-digit agreement across interpreter, Rust and C: a
record field, an element's field, a nested-array element, a copy of an array of
records, a callee that writes into its parameter (and cannot reach its caller),
a record literal that copies an aggregate read, and an index that reads the
array it is about to write. The other five are the deep-copy rule on its own,
the erasure sites, the frozen IR shape, the five refusals, and reuse purity. The generated-program side gained a shape,
`path_writes` (`tests/generator.mjs`), so the differential suite writes through
paths under seed control in all three engines — 60 fuzz seeds agree. And a
workload, `examples/field_sweep.es`, runs four relaxation sweeps one field at a
time: 4096 bits erased, `rebind 32 / field 24 / loop_let 8`, the same six digits
and the same four site counts from the interpreter, the Rust binary and the C
binary.

**What this does not claim.** There is still no compound assignment (`x += 1`),
no `let mut`, and no array-typed field of a space dimension, so the AoS/SoA
witness still has nothing aggregate to transpose. The write is a value write,
not an optimization: no escape analysis was attempted, and a record copied into
a loop body is copied, exactly as the interpreter copies it.

### 1.26 The container surface: one text form, a folded length, an iteration that is a value

`print xs`, `len(xs)` and `for x in xs` were the three absences §1.16 recorded as
deliberate, and the reason they were one slice is that each is a claim about
*agreement* rather than about syntax: two engines that print the same table
differently, or count its length differently, are worse than one engine that
refuses to print it.

**A text contract, written down before the code.** An array of scalars prints
`[a, b, c]`, and each element is printed by exactly the routine that prints that
scalar — the interpreter's `formatValue`, Rust's `Display`, C's `eig_print_*`
(which was already written to match the other two down to positional notation and
shortest round-trip). The container adds brackets and `", "` and no number
formatting of its own. That is why the corpus is made of the values where a
second formatter would diverge: `[0.1 + 0.2, 1/3, 2]` prints
`[0.30000000000000004, 0.3333333333333333, 2]` and `[1e-7, 1e21, -0]` prints
`[0.0000001, 1000000000000000000000, -0]` identically in all three engines.
Refused by name, at the time: a record (`print its fields`), and an array whose
elements are records or arrays (`iterate with 'for x in xs' and print each
element`) — the interpreter would have said `[object Object]` and Rust its `Debug`
form, which is exactly the divergence the contract exists to prevent. *(Closed in
§1.27: the same recursion gives both a form, so `print` now refuses only a call
that returns nothing.)*

**A length that is in the type is folded, not called.** `len(xs)` becomes the
integer in `[T; N]` at check time. This is not an optimization: it is what makes
the three engines agree by construction, keeps the interval arithmetic out of the
builtin business when a constraint mentions a table's length, and makes the IR of
a `len` program a `num` node — asserted in `tests/array_surface.test.mjs` by
looking at the IR rather than trusting the emitters. `len(s)` on a string is a
runtime fact and stays a `builtin`; it counts **UTF-8 bytes** in every engine, so
the interpreter's `Buffer.byteLength` replaced `.length` and `len("héllo")` is 6
everywhere instead of 5 in one engine.

**An iteration is a value, twice over.** `for x in xs` binds one *element* per
iteration, by value, and walks a *snapshot* of the array taken before the first
iteration. Both halves were real defects in the interpreter and neither showed up
in a program that only reads: it walked the live JS array, so a body that wrote
`xs[2] = 99` printed `99` on the third iteration where both compiled engines
printed the element the loop started with, and the loop variable was a reference
into the array, so `p.x = 100` on an element reached the table. The interpreter
now copies the sequence once (`copyValue` over the iterable) and copies each
element; the emitted Rust moves each element out of a temporary and the emitted C
copies the struct. `tests/array_surface.test.mjs` holds the three engines to
`1, 2, 3, 99` and to `ps[0].x == 1` after the body wrote 100.

**The IR gains facts, not nodes.** A range `for` keeps the v0.2 encoding byte for
byte (`{k:'for', name, iter, body}`); an array `for` adds `over:'array'` and the
element type, because the emitters must bind a value rather than advance an
integer. A test asserts the range form has no extra keys, so the promise is
checked rather than intended.

**A bug the corpus found on the way.** `9223372036854775807` was typed `int`
because it fits in i64 — but the interpreter's `int` is a double, so it printed
`9223372036854776000` while rustc refused the native build (E0308, an `f64`
literal where `i64` was expected). The rule is now the range every engine shares:
an integer literal that is not a safe integer is typed `real` (and prints the
double it is, identically in all three engines), and binding it to an `int` is
refused with ±2^53 spelled out. Found by writing the corpus for this section, not
by a user.

**Erasure accounting is unchanged, and that is the claim.** Iterating neither
erases nor is free: the iteration binding itself destroys nothing (a fresh copy),
while a `let` in the body is `loop_let` and a field write on the copy is `field`,
once per iteration, in all three engines. The new
`tests/erasure_parity.test.mjs` row is three field writes and three loop-local
`let`s — 384 bits — with the same per-site counts from the interpreter, the Rust
binary and the C binary.

**Evidence it ships with.** `tests/array_surface.test.mjs` (seven tests: the text
corpus over ints/reals/dimensioned reals/bools/strings/enums, the IR fold and the
IR fact, the two value-semantics claims, the accounting, the five refusals, and
the literal range); a new generator shape `array_surface` so seeded programs
print arrays under the differential suite; `examples/table_scan.es`, a workload
that prints a table, folds its length, means it, walks rows of a nested array and
prints the fields of records — twelve lines and `512 bits / 8 rebinds`,
byte-identical in all three engines.

**What this does not claim.** The format is not JSON and not stable as a data
interchange: `[ab, c d]` has no quoting, because a string's agreed form is its
raw text. There is still no `push` and no jagged array, and printing a record or
an array of aggregates waited for its own slice (§1.27). And nothing here makes printing cheap — it makes
it *the same* in three engines, which is the only property the contract claims.

### 1.27 The record text form: one recursion, and a field order the type owns

§1.26 gave arrays a text form and, in the same breath, refused a record — because
a record had none anywhere: the interpreter's `formatValue` fell through to
`String(v)` and would have printed `[object Object]`, Rust's only lowering was
`{:?}`, and C has no struct printer at all. That refusal was correct while it
lasted. This section removes it by *extending the recursion* rather than by
teaching each engine a second format, so the reason it is safe is the same one
that made §1.26 safe.

**The contract, in four lines.** One grammar, applied to any value type:

```
int / real / bool / string / enum    as itself (the scalar printers of §1.26)
[v, w, …]                            "[", ", ", each element by these rules, "]"
{ f: v, g: w }                       "{ ", "f: ", ", ", " }", fields in
                                     declaration order
```

`print` is therefore total over values, and the refusal surface is exactly one
thing: a call that returns nothing (`ES0301`, "cannot print a value of type void
(the call returns no value)"). `print R { x: 1 }`, `print [R { … }, R { … }]` and
`print [[1, 2], [3, 4]]` all check clean and print the same bytes in the
interpreter, the Rust binary and the C binary.

**Field order belongs to the type, not to the literal.** Record literals are
order-insensitive (`P { y: 2.5, x: 1 }` checks clean), so "whatever order the
literal spelled" is not a property the three engines could agree about — the
interpreter builds its object by walking the literal, and the emitters build the
struct by walking the declaration. The checker now stores every record literal's
fields in **declaration order** (`src/check.mjs`, `RecordLit`), which makes the
one order the interpreter can see the same order the emitters print, and makes
`P { y: 2.5, x: 1 }` and `P { x: 1, y: 2.5 }` print identical bytes. The test
asserts this in the IR (the field list is reordered), not by comparing two
outputs that might agree by luck. There is no type name in the text: a name is
exactly the part only one engine could print.

**No new node, and no second number format.** The IR is unchanged — `print` is
the same statement it was, carrying its operand's type — because the recursion is
a property of the *type*, which the IR already has. Each emitter generates one
renderer per aggregate type a program prints: Rust
`fn eig_put_<n>(a: &T)` and C `static void eig_put_<Td>(<Td> a)` plus a wrapper
that adds the newline and returns the value, so `print` keeps its shape as an
expression too. Leaves go through the printer a scalar already had (`Display` /
`eig_put_double` and friends), so the digits cannot drift; a renderer is emitted
only for a type that is printed, so every other program's generated source is
byte-identical to before (the only snapshot that moved is the one program that
prints arrays, and it moved because the generic `eig_print_array<T>` became one
borrowing renderer per array type — reviewed, not regenerated on trust).

**Printing is an observation.** In the emitted Rust the statement borrows the
place (`eig_put_0(&tower)`, via the same `place`/value distinction a field write
uses), so printing a record or a table copies nothing — the first version cloned
the place through the ordinary read rule and the golden showed it. The emitted C
passes its struct by value into the renderer (C has no borrow), which is a copy of
a value and semantically invisible. Neither engine charges a destruction site for
a print, which is the property the accounting actually asserts: a program's
`erasure_sites` and `bits_erased` are identical with and without the print
statements.

**Evidence it ships with.** `tests/aggregate_text.test.mjs` (four tests). Seven
programs are held to digit-for-digit agreement across interpreter, Rust and C: a
record whose literal is spelled out of declaration order; reals inside fields
(`0.1 + 0.2`, `1/3`, `-0`, `inf`, `NaN`, `1e21`, `1e-7`, `5e-324`); a record
inside a record and a record with no fields (`{}`); an empty record as an
element, as a nested element and as a field (where concatenation would emit
`{  }` and C's placeholder member could leak); an array of records, a nested
array, and a two-dimensional array of records; a record whose fields are an array,
an enum and a dimensioned real; and a record read out of a table through a loop,
an index and a copy. One test asserts the declaration-order canonicalisation in
the IR and then in the printed bytes; one asserts the accounting is unchanged;
one asserts what remains refused. The generated side gains a shape,
`aggregate_text`, whose literal field order is *permuted per seed* — a program
whose text depended on the literal rather than the type would disagree rather than
agree by luck — and `examples/record_report.es` is a workload a reader can check
by eye: a record, an array of records and a field reached through an iteration
value, five lines, identical in all three engines. `tests/codegen_snapshot.test.mjs`
pins the emitted renderers in `tests/snapshots/record_report.rs.txt`.

**What this does not claim.** The format is not JSON and not a data-interchange
format: there is no quoting, so a string prints as its raw text (`[ab, c d]` stays
ambiguous by design) and a nested value never breaks the line. There is no field
selection (`print p.x` prints one field, `print p` prints all of them), no width,
alignment or padding, and no sorting. `print` of a void call is still refused, and
a `print` statement still has no value of its own to bind.

### 1.28 The record's numbers: one formatter, and a divergence only text could show

An evidence record is not only data. It is written to stdout, quoted in reports,
and its fields are hashed into lineage — it is a *document*. Every parity test in
this repository compares records as data, which is the right thing for a claim
about a search: parsed, `0` and `0.0` are the same number. It is the wrong thing
for a claim about the record, and while the two backends agreed about every value
they disagreed about how three of them were spelled:

| value | `JSON.stringify` (the interpreter) | Rust before | C before |
|---|---|---|---|
| `2.0` | `2` | `2.0` | `2` |
| the double nearest `1e-6` | `0.000001` | `1e-6` | `9.9999999999999995e-07` |
| `1e21` | `1e+21` | `1e21` | `1e+21` |
| `0.1` | `0.1` | `0.1` | `0.10000000000000001` |
| the objective of `minimize (cfg.x - 0.1)^2` at `x = 0.125` | `0.0006249999999999997` | `0.0006249999999999997` | `0.00062499999999999969` |

Rust wrote `{:?}`, which leaves the `.0` on an integral value and switches to
exponent notation at magnitudes `Number::toString` does not; C wrote `%.17g`,
which is the *exact* value rather than the shortest that round-trips. Neither
had ever been compared as text, so neither was noticed: every existing test
parses both sides first.

**The rule, and who owns it.** The record's real numbers are `Number::toString` —
the rule `JSON.stringify` uses, and therefore the rule the interpreter's record
has always followed: the shortest decimal that round-trips, positional between
`1e-6` and `1e21`, exponent notation (`e+N`, never `E`) outside it, `0` for both
zeroes, `null` for a non-finite value. There is one formatter per backend and the
record uses it everywhere; nothing formats a number inline.

- **Rust** already had the function — `eig_num_text`, written for §1.26's
  `print` — but it lived inside the certified-search prelude, so a grid search
  could not call it. It moved to the prelude every program with a search gets,
  and `eig_json_f64` became `if v.is_finite() { eig_num_text(v) } else { "null" }`.
  That is the whole Rust change: the digits were already right for `print`, and
  the record had simply never used them.
- **C** had to gain the function. The digits come from `eig_shortest` — the
  shortest decimal that `strtod` reads back as the same double — and the layout
  is written out the way `eig_num_text` lays it out. `%.17g` is gone from the
  record path; it is still what the C prelude used to do, and this is the line
  that stops it coming back.

**The correction the search needed.** The first version of `eig_shortest` took
the closest `%.*e` candidate at each length and stopped at the first that
round-tripped, on the reasoning that a correctly-rounded `printf` gives the
closest p-digit decimal and the first precision that round-trips is therefore the
shortest. That reasoning is off by one candidate: on the double nearest
`5.858190679279809e-244` the closest sixteen-digit decimal is
`5.858190679279808e-244`, which is a *different* double, while
`5.858190679279809e-244` — one unit further away, and the text `JSON.stringify`
writes — is exact. A round-only search cannot reach it, so both printers wrote
seventeen digits where the reference writes sixteen. `eig_shortest` now tries the
two neighbours at each length as well, which makes the search exact rather than
nearly exact: when the closest candidate does not round-trip, the interval of
decimals that map to the double is narrower than one unit of the last place, so
at most one decimal can round-trip and it is one of the neighbours, and `strtod`
— correctly rounded — decides it, endpoints included. `print` and the record call
the same function, so a value cannot have one spelling on stdout and another in a
record; `tests/record_numbers.test.mjs` holds both to the reference on the
binade tops and on the value above, and the C text was checked against
`String`/`JSON.stringify` on 208,313 doubles (every power of two and its
neighbours, every binade top, 200,000 random bit patterns) with no differing
byte.

**Evidence it ships with.** `tests/record_numbers.test.mjs`, five claims, all of
them about text:

1. *Canonical tokens.* Every number in a record — eighteen programs, from a
   degenerate space that carries one literal into the record unchanged to a
   pareto front, a profile, a subsample's tolerance and an integer objective — is
   spelled the way `JSON.stringify` spells the number it parses to. The check
   asks each token about itself (`raw === JSON.stringify(JSON.parse(raw))`), so
   it needs no second engine and no fixed corpus.
2. *The same bytes from both backends.* The two records are byte-identical after
   normalising exactly one field — `provenance.backend`, whose job is to differ.
   This is the claim a value comparison could not make: it fails on a single
   differing digit anywhere in the document.
3. *Pinned spellings.* A canonical-token check cannot see a change applied
   consistently to both emitters, so the eight values where the plausible rules
   disagree are pinned to their expected text (`2`, `0.000001`, `1e-7`, `1e+21`,
   `5e-324`, `1.7976931348623157e+308`, …).
4. *The interpreter's own text.* For the same twelve values, the token in the
   binary's record equals `JSON.stringify` of the interpreter's value — the
   binaries are checked against the reference writer, not against each other.
5. *`print`, which is a different function.* The same digits through the other
   printer: 600 seeded random doubles plus the binade tops, the subnormals and
   the double whose nearest sixteen-digit decimal is not the shortest, compared
   line by line with the interpreter's stdout in both backends. Before the
   correction above, C's `print` was its own `%.*g` search and disagreed on this
   corpus while agreeing on every value.

`tests/backend_conformance.test.mjs` carries the same obligation as a rule every
backend owes, so a third backend joins the claim by existing rather than by being
compared to the second. `tests/record_text.mjs` is the reader both use: it walks
a record's JSON source and returns every number token with its path, because a
parser would throw the spelling away.

**What this does not claim.** The interpreter's report and a binary's record line
are two documents that share their numbers and not their key sets: the report
carries `certified`, `nodeReuse` and `narrowing`, the binary's line carries
`resolution` at top level, and neither is a prefix of the other. Unifying the two
shapes is a separate claim and is not made here; what is claimed is that the
numbers in either are spelled the same way.

**The divergence it exposed.** Making the cross-backend comparison as text meant
running it over the examples, and one of them — `examples/structural_partition.es`
— disagreed in a *value*, not a spelling: `28.693593156619666` from the
interpreter and the Rust binary, `28.69359315661967` from the C binary. The cause
is not a formatter: the C backend calls the host `libm`'s `exp`, while the
interpreter and the Rust backend evaluate V8's fdlibm, and for some arguments the
two differ by one ulp (filed with the reproduction and the closing slice as issue
#71). That is why the cross-engine corpus above is exact arithmetic — the
spelling claim must not rest on a transcendental agreeing — and it is why the
divergence is written down instead of tolerated: a backend whose `exp` is the
host's is a backend whose program is a function of its platform. It is closed in
§1.29, and the corpus in this file never needed it to be: every program above is
exact arithmetic.

### 1.29 One arithmetic for the transcendentals: `exp`, `log`, `sin`, `cos`

`print exp(x)` is a program's output, and an objective built from `exp` decides
which configuration wins a search. So `exp` is not an implementation detail of a
backend: it is part of the language's observable behaviour, and two engines that
compute it differently run two different programs. The interpreter's `exp` is
Node's `Math.exp`, which is V8's port of fdlibm; the Rust backend has emitted a
translation of that same text since §1.13, precisely so that it does not depend
on the host. The C backend called the host's `libm` — and glibc's `exp` is a
different function that differs from V8's by one ulp on ordinary arguments:

| `exp(x)` | interpreter, Rust | C before |
|---|---|---|
| `-0.47353598571375993` | `0.6227961718523201` | `0.6227961718523202` |
| `-2.4390185252635246` | `0.08724643963014278` | `0.08724643963014277` |
| `-5.9212561958890415` | `0.0026818291573040874` | `0.002681829157304087` |
| `-3.808479541289794` | `0.022181879962649025` | `0.02218187996264902` |
| `-15.061890718994878` | `0.00000028754377742545267` | `0.0000002875437774254526` |
| `-13.37361424750171` | `0.0000015556544269830502` | `0.00000155565442698305` |

`exp(-1.5)` and `exp(-4.0)` agree in every implementation, which is why nothing
noticed: the divergence needs an argument where the two algorithms' last bits
part, and no test in this repository evaluated `exp` at one.

**What shipped.** `src/codegen/fdlibm.mjs` now holds `FDLIBM_C` next to
`FDLIBM_RUST`: 443 lines of C that are the Rust text translated statement by
statement — the same constants (`TWO_OVER_PI`, `NPIO2_HW`), the same operation
order, the same `rem_pio2`/`kernel_rem_pio2`/`k_sin`/`k_cos` structure, and
`scalbn` so the subnormal path does not go through the platform's `ldexp`. What
crossed the language is written down in the module: `to_bits`/`from_bits` is a
union, the integer reinterpretation is a `memcpy` (so it is defined behaviour and
not an implementation-defined cast), Rust's saturating float-to-int casts are
plain C casts at places the Rust code has already bounded, and the labelled
`continue 'recompute` is a `for (;;)` at the same point. The emitter lowers the
four builtins to it (`eig_fd_exp`, …) and keeps `-lm` for `sqrt`, `pow`, `fabs`,
`floor`, `ceil`, which are exact in every library: `sqrt` is IEEE-correctly
rounded, `pow` with a literal integer exponent is repeated multiplication in both
backends, and `floor`/`ceil` are exact.

**The gate.** The prelude is emitted only for a program whose IR reaches one of
the four builtins — the same walk the Rust backend has used since §1.13 — so
every other program's generated C is byte-identical to before, and a test states
both halves of that (`exp` present ⇒ `eig_fd_exp` present; no transcendental ⇒
absent). It is emitted once, before any function, so a program that calls `exp`
in three places carries it once.

**Evidence it ships with.** `tests/transcendentals.test.mjs`, four claims:

1. *The digits, on the arguments where implementations part.* One program per
   function printing it at every argument of a corpus of 2,336 values — the six
   above, both zeroes, `±inf`'s neighbours, the doubles nearest `1e-6`/`1e21`,
   every power of two from `2^-1074` to `2^1023` on a stride of seven, the ±400
   nearest multiples of π/2 and each of them nudged by a relative epsilon (that is
   where argument reduction is hardest, and where `rem_pio2`'s three branches
   are), and 400 seeded random doubles — compared line by line, as text, against
   the interpreter in both compiled backends. 9,344 lines per run, no tolerance:
   a differing last digit is a failure.
2. *The six arguments, pinned.* The values in the table above are asserted as
   text against a literal list, because a corpus can only sample what it happens
   to contain and these are the ones that were measured wrong.
3. *The program that exposed it.* `examples/structural_partition.es` — a
   partition function whose `reference_total()` is a sum of `exp` and `sin` —
   prints every one of its values identically in all three engines, and the value
   the issue measured, `28.693593156619666`, is asserted to still be the one it
   prints. The whole printed output is compared, not only that number.
4. *The gate itself*, as above.

Before the port, claim 1 fails on `exp` and claim 3 fails on
`structural_partition`'s total; the corpus was also what showed that the C
printer could not spell `sin` of a subnormal-normal argument the way the other
two engines do, which is the correction §1.28 now records. The port was held to
bit equality before it was wired in:
201,837 arguments — 200,000 random bit patterns, the ±400 nearest multiples of
π/2, every power of two, the subnormals, the six above — evaluated by the
standalone C text against `Math.exp/log/sin/cos` on this machine's Node, with
zero differing bit patterns for all four functions. That was the check that the
translation is a translation and not a paraphrase; the tests above are the check
that the emitter emits it.

**What this does not claim.** `pow` with a non-literal exponent is refused in
C: two libraries' `pow` are not required to agree in the last bit, so
implementing one would be a claim this slice cannot make. And one divergence of
exactly this kind was found while writing this section and closed one slice
later: `round` rounded half away from zero in Rust and half toward `+inf` in the
interpreter, and C refused it — §1.31, issue #73.

### 1.30 `task` in C: a declaration form is not an execution model

The C backend refused `task` with the sentence *"task declarations (the C backend
has no task scheduler)"*. There is no task scheduler in this language to have: a
`task` carries no concurrency semantics. The checker binds it in the same branch
as a `fn` (`src/check.mjs`, one signature table and one body walk for both kinds),
the interpreter runs it as a function, the Rust backend has lowered it as a plain
sequential function since the first native slice, and both kinds reach the
emitters as `module.transforms`. The C emitter never branched on the distinction
either — so the refusal was a row in a table, and the same program was admissible
on two engines and inadmissible on the third. Refusing is only honest when the
refusal names a real boundary; this one named a mechanism that does not exist.

**What changed.** One row: `Task` left `BACKEND_SUPPORT.c.refusedKinds`,
joined `lowersKinds`, and `loweredSummary` gained `task`. That is the whole
change, and it is the point of the slice. The emitter, the checker and the IR are
untouched, because a task was already a transform in every one of them; what was
wrong was the *claim* the C backend made about itself. `docs/SUPPORT-MATRIX.md`
is regenerated (`| Task | lowers |` where it said `refuses`), and the disposition
now has a test rather than only a table cell.

**Evidence it ships with.** `tests/tasks.test.mjs`, four claims, all of them
behavioural:

1. *A task in every position a function can take.* Nine programs — called from
   `main`, called from another task, recursive with a base case, a record
   parameter and a record return, an array parameter and an array return, a `void`
   body that prints, under a `contract` that holds, with a `requires [net]` list,
   and called from an eigenstate constraint and objective — whose printed values,
   diagnostics and exit status are compared with the interpreter in both compiled
   backends. Where the program runs a search, the record the two compiled
   backends write is compared as bytes with `provenance.backend` normalised.
2. *Memoization.* `@derive Memo` on a task is the one place a task's body changes
   shape (the cache wrapper), and the evidence line it appends is compared as text
   between the two binaries: `{"square":{"hits":1,"misses":2}}` for three calls,
   and `{"area":{"hits":1,"misses":1}}` when the same task also carries a
   `contract`, in which case the contract wrapper must sit *outermost* over the
   cache — a cached value still passed its clauses on the call that computed it.
   The interpreter does not append that line — the compiled backends do, for a
   `fn` as for a task — so the values are compared on all three and the line on
   the two.
3. *A clause that breaks.* A contract violation is a runtime failure: the
   sentence on stderr, the empty stdout and exit status 1 must match — for
   `ensures` on the returned value and for `requires` before the call, the latter
   through the memo wrapper. The interpreter prefixes its report with
   `RuntimeError: ` and the binaries do not — the same difference a `fn` shows, so
   the comparison drops the prefix and not the sentence.
4. *The disposition itself*, which is also the falsifier: `Task` is in C's
   `lowersKinds`, absent from `refusedKinds` and present in `loweredSummary`;
   `backendRefusals` on a task program is empty for both backends, where before
   it answered with the scheduler sentence; and the IR still says what the
   declaration was (`transforms[].kind === 'task'`), because a disposition is not
   a classification: the record's lineage still names `Task:name`.

The kit carries the same obligation (`tests/backend_conformance.test.mjs`): a task
program joined the shared value corpus — record parameter and return, recursion,
a `requires` list, all in one program — and the refusal table's own test asserts
that a task program is refused by *nothing* in C. With the row restored, all four
claims in `tests/tasks.test.mjs` fail and none passes.

**What this does not claim.** That anything runs concurrently. A task is a
sequential function in every engine, and `service` stayed refused here (it lowered
in §1.39) — the concurrency statements were lowered later, by §1.36, and they are
a *scan*, not threads. The slice removed a divergence in what the engines claim, not a
limitation in what they do. It also does not change the record: a search
whose objective calls a task writes `Task:name` in its lineage closure, which it
did before.

### 1.31 `floor`, `ceil`, `round`: an `int` is an integer

`floor`, `ceil` and `round` are the only builtins the checker types `int`, and
three engines disagreed about what that means in three separate ways at once:

| | interpreter | Rust before | C before |
|---|---|---|---|
| `round(-0.5)` | `0` | `-1` | refused |
| `round(-1.5)` | `-1` | `-2` | refused |
| `ceil(-0.5)` | `-0` | `0` | `0` |
| `floor(0.0 / 0.0)` | `NaN` | `0` | `-9223372036854775808` |
| `floor(1e300)` | `1e300` | `9223372036854775807` | `-9223372036854775808` |

Each row is a different bug with the same cause — the result is an `int`, and
nothing said what an `int` is:

- **`round` was two functions.** The interpreter is JavaScript, and `Math.round`
  rounds a half toward `+inf`; the Rust lowering was `f64::round`, which rounds a
  half away from zero; the C backend refused `round` by name ("the C backend
  lowers floor and ceil only"). `round(-0.5)` is the smallest program that tells
  them apart.
- **`-0` was two spellings.** `Math.ceil(-0.5)` and `Math.round(-0.4)` are `-0`,
  and the interpreter printed `-0` for a value whose type is `int`, while both
  compiled backends converted to `i64` and printed `0`.
- **A result with no integer value was three answers.** `floor(NaN)` printed
  `NaN` in the interpreter, `0` in Rust (its `as i64` maps NaN to zero), and
  `-9223372036854775808` in C — through a cast of a NaN to `int64_t`, which is
  undefined behaviour and happened to produce that on x86-64. `floor(1e300)` was
  `1e300`, `i64::MAX` and `-9223372036854775808` respectively, the same three
  bugs at once.

**The rule.** `floor`, `ceil` and `round` return the nearest integer, with a tie
going toward `+inf` for `round`; an `int` is exact in ±(2^53 − 1) — the range the
checker already refuses integer *literals* outside, and the last range in which a
double and an `i64` agree about digits *and* about arithmetic (`floor(1e18) + 1`
is `floor(1e18)` in the interpreter, because 1e18 + 1 is not a double); a `NaN`
and a value past that range have no int value and are **refused**, with one
sentence from a new module, `src/int-range.mjs`; and the result is never `-0`.

Refusing rather than clamping is the same decision `src/contract.mjs` records for
values in sentences: a saturated answer is a value the program did not ask for,
and three engines would have to agree on which wrong value to print. The sentence
names the builtin and the cause and no value — formatting a float identically in
JavaScript, Rust and C is a parity hazard, which is why contract messages omit
values too.

**What shipped.**

- *Interpreter* (`src/program.mjs`): the three builtins pass their result through
  `intResult`, which refuses NaN and out-of-range values with the shared sentence
  and normalises `-0` to `0`. `Math.round` stays the rule for `round` — it was
  the other two engines that were wrong.
- *Rust* (`src/codegen/rust.mjs`): `eig_round` emits the rule (`floor` plus the
  exact fractional part compared against `0.5`, not `f64::round` and not
  `(x + 0.5).floor()`, which is `1` for `0.49999999999999994`), and each used
  builtin gets an `eig_int_*` conversion that checks the two refusals before the
  cast.
- *C* (`src/codegen/c.mjs`): `round` left the refusal table and lowers to the
  same two functions; `floor` and `ceil` keep libm's (exact) rounding and gain
  the same conversion helper, so the C backend no longer casts a `double` to
  `int64_t` anywhere the value might be out of range — the UB is gone, not just
  papered over.
- Both preludes are emitted only for a program that calls one of the three, and
  only for the names it calls (`floor` in a program that never rounds emits one
  helper, not three).

**Evidence it ships with.** `tests/rounding.test.mjs`, four claims:

1. *The digits.* `floor`, `ceil` and `round` at 466 arguments — both halves at
   both signs, the two neighbours of a half, `0.49999999999999994`,
   `0.5000000000000001`, both zeroes, subnormals, the edge of the int range on
   both sides of both boundaries (`±(2^53 − 1)`, `±2^52`, `2^52 ± 0.5`, `±1e15`),
   and 400 seeded doubles scaled into range — compared line by line, as text,
   with the interpreter in both compiled backends.
2. *Pinned values.* The table above as literal expectations (`round(-0.5)` is
   `0`, `round(-1.5)` is `-1`, `ceil(-0.5)` is `0`, `floor(-0.0)` is `0`, and
   `±(2^53 − 1)` is the widest int printed), so a change of rule has to move
   this list instead of agreeing on both sides.
3. *The refusal.* Ten cases — NaN, `±inf`, `1e300`, `±(2^53)`, `1e18` — each of
   the three builtins, in all three engines: exit status 1, empty output after
   the failure, and the same sentence from `src/int-range.mjs`.
4. *The disposition.* `round` is absent from C's refusal table, `push` is the
   only refused builtin, and a program that calls all three is refused by
   nothing.

The kit carries the same obligation (`tests/backend_conformance.test.mjs`): a
rounding program joined the shared value corpus, and a new per-backend test
asserts that a result with no int value fails the run with the shared sentence —
so a third backend owes this rule rather than being compared to the second.

With the four source changes reverted, all four claims fail and none passes.
`docs/SUPPORT-MATRIX.md` is regenerated (the `round` row is gone) and six Rust
goldens moved — every one of them the intended `floor(…) as i64` →
`eig_int_floor(floor(…))` rewrite plus the helper, reviewed line by line.

**What this does not claim.** That an out-of-range conversion is fine to write:
it is a runtime failure, not a compile error, because the argument is a value.
It also does not widen `int`: the language's integers stay exact in ±(2^53 − 1),
which is what the checker's literal rule already said.

### 1.32 `int` arithmetic: the range of the type, and a failure that is a sentence

§1.31 gave `int` one range — exact in ±(2^53 − 1), the widest span in which a
double and an `i64` agree about arithmetic — and made a *conversion* past it a
refusal. Arithmetic was the other half of that rule, and nothing enforced it.
One line, three programs:

```eigenstate
print 4000000000 * 4000000000
```

| | answer |
|---|---|
| interpreter | `16000000000000000000` |
| Rust before | refused to *compile*: `error: this arithmetic operation will overflow` |
| C before | `-2446744073709551616` |

The interpreter's answer is a double past 2^53, so it is not an `int` at all —
the same value §1.31 refuses when a conversion produces it. Rust did not have a
runtime divergence here, it had a build failure: `#[deny(arithmetic_overflow)]`
is on by default, and `4000000000_i64 * 4000000000_i64` in a constant position
is a hard error, so the program did not exist on that backend. C wrapped, which
is the third answer. The interpreter disagrees in both directions too: it prints
`18014398509481982` for `9007199254740991 + 9007199254740991`, where C and Rust
agree — so this is not "the compiled backends are sloppy", it is one rule
missing.

**The rule.** `+`, `-` and `*` on `int` operands whose exact result is outside
±(2^53 − 1) stop the program with one sentence from the module §1.31 introduced:

```
int arithmetic: '*' produced a value outside the int range ±(2^53 - 1)
```

The sentence names the operator and the cause and no value, for the reason
`src/contract.mjs` records: a saturated answer is a value the program did not ask
for, and formatting a number identically in three languages is a parity hazard.
It is a runtime refusal rather than a compile error because the operands are
values. In-range arithmetic is untouched — and the range is closed under the
check: an exact result inside it is representable as a double, so the test in
the emitted code cannot miss, and one outside it rounds to at least 2^53, so it
cannot fire falsely. `%` is not covered because it cannot leave the range (a
remainder is no larger than its divisor), and `/` is a `real` operation.

**What shipped.**

- *Interpreter* (`src/runtime.mjs`): `evalBinary` routes `+ - *` through a check
  before the `-0` canonicalisation, so a program that overflows fails where a
  conversion would; the `int`-typed check is on the node's result type, so
  `int + real` is a `real` and stays unchecked.
- *Rust* (`src/codegen/rust.mjs`): an `int + - *` lowers to `eig_int_add`,
  `eig_int_sub` or `eig_int_mul` — the bound tested in `f64`, then the `i64` op,
  which is safe because the operands passed the test. `rustc` never sees an
  overflowing constant expression, so the build failure is gone rather than
  silenced: the helper, not `#[allow(arithmetic_overflow)]`.
- *C* (`src/codegen/c.mjs`): the same three helpers, so the C backend stops
  wrapping. Both preludes emit only the operators a program uses.

**Evidence it ships with.** `tests/int_arithmetic.test.mjs`, six claims:

1. *Agreement.* Thirteen in-range forms — `3 * 4 + 2`, the largest in-range
   square `94906265 * 94906265`, `9007199254740990 + 1` landing exactly on the
   edge, `±(2^53 − 1)` at both signs, `%` and `/` (which this rule does not
   touch), and arithmetic through variables — compared as text with the
   interpreter in both compiled backends.
2. *The refusal.* Seven cases — a literal product, sum and difference, a negated
   product, a product of two variables, a sum inside a `while` loop that leaves
   the range on its third pass, and `2^53 - 1 + 1` one past the edge — each
   exit status 1 with the shared sentence naming the right operator, in all
   three engines. The loop case matters: it is not a folding rule, the check is
   in the arithmetic.
3. *The build.* `4000000000 * 4000000000` now compiles on Rust and refuses at
   run time, where before there was no binary to run.
4. *The search path.* A grid objective that does int arithmetic still finds the
   same optimum with the same record, because the check sits in the expression
   emitter the search shares.
5. *The zero divisor.* A divisor that is a value — `let d: int = 0`, then
   `5 % d` — fails with the shared sentence and exit 1 in all three engines,
   with nothing printed after it; and the literal form is pinned as a checker
   error, so the boundary between build-time and run-time is stated rather than
   implied.

With the three engine changes reverted, claims 2, 3 and 5 fail and the in-range
ones pass — the in-range half never was broken, which is the shape of the claim.
Thirty-five Rust goldens moved (668 insertions, 290 deletions): the checked call
at each `int` arithmetic site, the helpers, and the `eig_mod` body, reviewed
line by line. `tests/backend_conformance.test.mjs` carries the same obligations
as corpus programs and per-backend refusal tests — overflow and zero divisor —
so a third backend owes these rules rather than being compared to the second.

**The other failure of `%`.** A zero divisor that is a literal is a checker
error (`ES0301`, `operator '%': divisor is zero`), so `%` can only fail at run
time when the divisor is a value — and there it was three things: the
interpreter reported `integer modulo by zero`, Rust `panic!`ed with the same
words inside a panic frame and exit 101, and C emitted a bare `i64 %` and raised
`SIGFPE`, printing nothing at all. A failure is a sentence, not a signal, so the
C backend now lowers `%` to `eig_mod` — which Rust already had — and both stop
the run with that sentence from `src/int-range.mjs` and exit 1. The interpreter
reads the same sentence from the same module; it had been writing it inline.

**What this does not claim.** That the language's integers are 64-bit — they are
not, and this is the section that says so: `int` stays exact in ±(2^53 − 1), and
`int` arithmetic outside it is a program that stops. Nor that a `real` is a
double with checked magnitude: `1e300 * 1e300` is `inf` in all three engines,
which is a value the type has. Nor that a failure *inside a search* is a record:
the interpreter reports `Eigenstate '<space>': <sentence>` among its errors and
the binaries stop the run with the bare sentence and exit 1 — that is how every
runtime failure inside a search already behaves (a division by zero in an
objective, a `%` by zero), and this rule did not change it. The refusal covers
`int` arithmetic *evaluated* by the program; a bound or a limit is folded at
build time by `src/fold.mjs`, shared by all three engines, and is not an
evaluation — a program whose space bound is written `9007199254740991 + 1` is a
declaration every engine reads the same way.

### 1.33 An index outside the array: a refusal, not a read

`int` arithmetic (§1.32) had three answers to "what if the value is not
representable". A subscript had the same three answers to "what if the index is
not in the array":

```eigenstate
fn main {
  let a: [int; 3] = [1, 2, 3]
  let i: int = 3
  print a[i]
}
```

| | before |
|---|---|
| interpreter | `index 3 is out of bounds for an array of length 3`, exit 1 |
| Rust | the same words, wrapped in a panic frame (`thread 'main' panicked at …`, a source location, `note: run with RUST_BACKTRACE=1`), exit 101 |
| C | `0`, exit 0 — `a.v[i]` read past the end of the struct |

The C answer is not a third opinion, it is undefined behaviour that happened to
print a zero on this machine: there is no array object at that address. Rust at
least detected it, but a panic is not this language's way of saying a program is
wrong — every other refusal in the spec is a sentence on stderr and exit 1, and a
panic adds a frame, a source path and an exit code that depend on the toolchain
rather than on the program.

**The rule.** One sentence from `src/array-bounds.mjs`, on stderr, exit 1, in
all three engines, for a read (`a[i]`), a write (`a[i] = v`), a nested subscript
(`m[i][j] = v`), a subscript through a record field (`p.xs[i] = v`), and a
subscript of an array of records:

```
index 3 is out of bounds for an array of length 3
```

Both values are `int`s, and §1.28 already guarantees that three engines spell an
integer identically — which is why the index and the length appear in this
sentence while `src/contract.mjs` omits floats: a value is only a parity hazard
when its spelling is.

**What shipped.**

- *Interpreter* (`src/runtime.mjs`): `checkIndex` — already the one rule shared
  by reads and writes — takes its sentence from the new module, so the wording
  has one owner instead of a template literal in the runtime and another in each
  emitter.
- *Rust* (`src/codegen/rust.mjs`): the three `eig_index_*` helpers keep their
  bounds test and replace `panic!` with `eprintln!` plus `exit(1)`. The wording
  comes from `indexBoundsMessage('{}', '{}')`, i.e. the shared sentence with
  `format!` placeholders, so the prelude supplies values and not text.
- *C* (`src/codegen/c.mjs`): the backend gains `eig_index(i, len)`, which checks
  the index and returns it — the subscript becomes `a.v[eig_index(i, 3)]`, so
  the read can no longer leave the object. The length is the *declared* type of
  the level being subscripted, which the path writer already walks to assemble
  `m[i][j] = v`; a value index is checked, a constant one is not (the checker
  refuses a constant index out of range — `ES0306` — so a constant that reaches
  an emitter is in range, and leaving it alone keeps every program that only
  writes `a[0]` byte-identical).

**The gate's own find.** The prelude that carries `eig_index_get`, `_set` and
`_ref` is emitted on demand, and the scan that answered "on demand" walked
transform bodies only. A search objective that indexes an array literal —
`minimize [9, 3, 7, 1][cfg.i]` — therefore reached `eig_index_get` in the
generated Rust without it being declared there:

```
error[E0425]: cannot find function `eig_index_get` in this scope
```

so that program did not build on Rust at all, while C (which checks inline) ran
it and the interpreter had no opinion to express. The scan walks the module now,
and the program is one of the claims below. It is the same shape as §1.32's
`rustc` build failure: a refusal that only one engine reached because only one
engine had to name the helper.

**Evidence it ships with.** `tests/index_bounds.test.mjs`, five claims:

1. *Agreement.* One program exercising every shape a subscript takes — a read, a
   write, a write through two levels, a write through a record field, a read
   through a function parameter, an index advanced in a `while`, and
   `for x in xs` — compared as text against the interpreter in both compiled
   backends.
2. *The refusal.* Eight programs — read past the end, a negative index, a write
   past the end, a nested write, a write through a record field, an index
   advanced in a loop that leaves the range on its fourth pass, an index that
   arrives as a parameter, and a read of an array of records — each with exit
   status **exactly 1** and stderr **exactly** the shared sentence. Byte
   equality is the claim: the old Rust binary printed the same words inside a
   panic frame and exited 101, and the old C binary printed memory and exited 0,
   so each backend fails this assertion for its own reason.
3. *Where the check is.* The C source of a program that only uses constant
   indices contains no `eig_index`; a program with a value index contains the
   helper and `a.v[eig_index(…)]`.
4. *The search path.* An array subscript inside a search objective
   (`minimize [9, 3, 7, 1][cfg.i]`) builds and runs on both compiled backends and
   returns the smallest element — the program that did not compile before.
5. *The boundary.* A constant index out of range is a checker error (`ES0306`),
   stated so the runtime rule is not mistaken for the whole rule.

With the three engine changes reverted, claims 2, 3 and 4 fail and the in-range
claims pass — the shape of the claim. Sixteen Rust goldens moved (48 lines), all
of them the three `eig_index_*` bodies: `panic!(…)` became `eprintln!(…);
std::process::exit(1)`. `tests/backend_conformance.test.mjs` carries both
obligations — an indexing program in the shared corpus and a per-backend refusal
test — so a third backend owes this rule rather than being compared to the
second.

**What this does not claim.** That an array's length is a runtime value: it is
the declared `N` in `[T; N]`, which is why the C backends can test against a
constant, and `push` — the one builtin that would grow one — is refused by both
compiled backends by name. Nor that every index in a *generated* loop is
checked: the emitter's own loops (renderers, equality helpers, `for x in xs`)
index by construction inside `0..N`, and only subscripts written by the program
carry the check.

### 1.34 `min`/`max` on reals: one rule, and it is IEEE's

`SYNTAX-v0.2.md` carried this as a known divergence — "`min`/`max` on NaN:
JavaScript propagates NaN; Rust `f64::min/max` returns the non-NaN operand". The
signed zeros were worse, because they look like ordinary numbers:

| expression | interpreter | C before | Rust before |
|---|---|---|---|
| `min(0.0 / 0.0, 1.0)` | `NaN` | `1` | `1` |
| `min(1.0, 0.0 / 0.0)` | `NaN` | `NaN` | `1` |
| `max(0.0 / 0.0, 1.0)` | `NaN` | `1` | `1` |
| `min(0.0 * (0.0 - 1.0), 0.0)` | `-0` | `0` | `-0` |
| `max(0.0, 0.0 * (0.0 - 1.0))` | `0` | `-0` | `0` |

Each is the same question — what is `min` of two reals — answered by three
libraries:

- **C's `a < b ? a : b`** returned the second argument whenever the two compared
  equal, so for a pair of zeros the answer depended on the order they were
  written in (`min(0.0, -0.0)` was `-0`, `min(-0.0, 0.0)` was `0`), and with NaN
  in the first position it returned the second argument instead of NaN.
- **Rust's `f64::min`/`f64::max`** ignore NaN by definition — that is what the
  methods are for — so every NaN answered with the other operand.
- **The interpreter's `Math.min`/`Math.max`** were IEEE 754's `minimum`/`maximum`
  *number* operations already: NaN propagates, and −0 is below +0.

**The rule.** The interpreter's, because it is the only one of the three that is
a rule rather than an artefact of an implementation: `min`/`max` on reals
propagate NaN (a NaN argument makes the result NaN, in either position) and order
−0 below +0 (`min(+0, −0)` and `min(−0, +0)` are both `−0`; `max` of the two is
`+0`, either way round). Ordinary values are unaffected; an `int` has neither a
NaN nor a `−0`, so `min`/`max` on ints keep `i64::min`/`max` (and the checker
widens a mixed call to `real` before an emitter sees it).

**What shipped.**

- *Interpreter* (`src/program.mjs`): unchanged in behaviour — the comment now
  records that `Math.min`/`Math.max` are the rule the emitters are held to.
- *C* (`src/codegen/c.mjs`): `eig_min`/`eig_max` test NaN first (returning a NaN,
  which prints as `NaN` like every other), then the double-zero case, and only
  then compare — so the answer no longer depends on argument order.
- *Rust* (`src/codegen/rust.mjs`): a real `min`/`max` lowers to `eig_min`/
  `eig_max`, emitted only for a program that uses one, with the same two tests;
  `f64::min` is no longer reachable from a program.

**Evidence it ships with.** `tests/minmax.test.mjs`, three claims:

1. *Agreement.* Eighteen special values — NaN, both infinities, both zeroes, the
   numbers either side of them, subnormals, `±(2^53)`, `1/3` — crossed with each
   other in both argument orders, plus sixty seeded pairs from a fixed generator,
   so an order-dependent answer cannot hide: 1,536 `min`/`max` calls compared
   line by line, as text, with the interpreter in both compiled backends.
2. *The rule, pinned.* Eighteen literal expectations — the table above, both
   orders of both zeroes, NaN in either position, `min(0.0, 0.0)` (not `−0`),
   infinities against finite values, and two nested calls, so a change of rule
   has to move this list instead of agreeing on both sides.
3. *The ints.* `min`/`max` on `int` operands unchanged, and a mixed call
   (`min(1, 2.5)`) still answers `1` after the checker's widening.

With the two emitters reverted, claims 1 and 2 fail and claim 3 passes: the int
path never was wrong, which is the shape of the claim. Two Rust goldens moved
(33 lines) — the helper block plus `(0.0f64).max(diff)` becoming
`eig_max(0.0f64, diff)` — reviewed line by line.
`tests/backend_conformance.test.mjs` gains the same program as a corpus entry,
so a third backend owes the rule rather than being compared to the second.

**What this does not claim.** That `abs`, `sqrt`, `pow` and the transcendentals
were audited in the same pass: they were not, and each has its own edge
(`sqrt(-0.0)` is `-0` in all three because all three call the same IEEE
operation; `pow` with a non-literal exponent is refused by the C backend by
name). Nor that a NaN *objective* is a value: a search that evaluates to NaN is
refused by name, which is a different rule with its own evidence.

### 1.35 `admit` and `refuse`: a journal entry that executes

`admit x = e` and `refuse x = e` are the two journal primitives
(docs/SYNTAX-v0.2.md §3, §4.11). They were the last *statements* whose meaning
existed in one engine only: the interpreter bound the admission, recorded the
refusal, charged a bit for each, and both native backends refused the statement
by name (`codegen: the native backend does not yet lower: admit`), so a program
that used one had no binary at all. Refusing by name is honest — it is what kept
the H0b defect (a statement that reached the emitter and was dropped as a
comment) from coming back — but it left the accounting one-sided: `erasure_sites`
in src/runtime.mjs has carried `admit` and `refuse` keys since §1.16, and no
binary could ever report them.

The rule both backends now emit, which is the interpreter's rule and not a
second one:

| statement | binds? | what runs | charged |
|---|---|---|---|
| `admit x = e` | yes — the checker puts `x` in scope for the rest of the body | `e` evaluated once, bound to a local | **one bit**, site `admit` |
| `refuse x = e` | no — the checker refuses a later use of `x` (`ES0201`) | `e` evaluated for its effects and discarded | **one bit**, site `refuse` |

Three details are load-bearing, and each is pinned by a test:

1. **One bit, not a width.** `admit n = 7` costs one bit and
   `admit p = P { x: 1, y: 2.0 }` costs one bit too, while *rebinding* that
   record costs 128 (§1.16). An admission is a statement about knowledge — it
   erases the unknown state — and the interpreter has charged it that way since
   the accounting existed; charging the value's storage width instead would have
   been a new rule invented for the emitters.
2. **No `loop_let` slot.** An `admit` in a loop body is charged once per
   execution and nothing more. The loop rule belongs to `let` statements and is
   applied per statement kind by src/runtime.mjs; adding a second charge for a
   different statement kind is how the two reports would start to drift.
3. **`refuse` binds nothing.** No engine has to invent a value for `x`, because
   the checker (`ES0201`) is where the decision lives: the IR node carries the
   name as a label only, and the C emitter declares no variable for it.

The emitted documents name the sites, so a reader does not need the emitter to
know what a count means:

```text
{"thermo":{"bits_erased":3,"rebind":0,"element":0,"field":0,
           "loop_let":0,"admit":2,"refuse":1,"unaccounted":0}}
```

— the same seven site keys the interpreter's `erasure_sites` carries (§1.16),
produced by the same one-bit rule in all three engines. The Rust
`EIG_THERMO` counter grew from nine slots to thirteen (bits for six sites, counts
for six, unaccounted last), which is a mechanical change to every golden that
carries the helper: 21 files, the thermo block only, reviewed line by line.

**The parser bug this slice found.** `admit` could not be written in a `for`
body, and the reason was not the loop: `parseAdmit` accepted *any* identifier
after the expression as a unit suffix (`admit g = 9.81 m`), so

```text
admit d = i + i
total = total + d
```

was read as `admit d = (i + i) total` and failed at the `=` on the next line
(`ES0100`). The statement was unparseable in an ordinary loop body, and the
failure named a token the author could see nowhere near the cause. The fix is
the rule the number lexer already states for `0 s`: a suffix is a unit only if it
is a **known unit on the same line as the statement** (`src/parser.mjs`), so a
name on a later line starts a new statement — and `admit g = 9.81 m` still
adopts its dimension, in all three engines.

**Evidence.** `tests/admission.test.mjs` (seven agreement programs — ints,
reals, bools, strings, records, a rebinding of an admitted name, an admission in
a `while` and in a `for`, a refusal of a call whose effect must survive, and two
admissions inside a function called twice — each compared as stdout and as a
parsed erasure document across interpreter, Rust and C; the one-bit-versus-width
contrast; the `ES0201` rule; the support record, which must have lost exactly two
rows; and the emitted charge lines); three rows in
`tests/erasure_parity.test.mjs` (`admit`, `admit_in_loop`, `refuse`) with the two
new sites in `SITES`, which is where the three reports are compared key by key;
`tests/erasure_parity_corpus.test.mjs` now compares the two sites over the whole
example corpus instead of excluding them; a seeded differential shape `admission`
that replaced `admit` in the *refusal* shapes (the asymmetry test is now
`observe`/`fit`/`service` only); and `tests/native_parity.test.mjs`'s
"refused by name" test, which now stands on `observe`. With the emitters
reverted, three of the five claims in that file fail (the support record, the
emitted charge lines, and the three-engine agreement) and both binary halves of
the erasure-parity test fail — the two that keep passing are the interpreter's
own rules, which is the shape of the claim: what is new is the binary side, and a
refused program is not a compared one.

**What this does not claim.** That `observe`, `fit` or `provide` are closer to
lowering: they are refused by name in both backends, and `docs/SUPPORT-MATRIX.md`
still has a row for each. (`service` and `scope` were on that list when this was
written; §1.39 and §1.40 lowered them, which is why they are not here.) Nor that an admission is
*evidence*: the interpreter records the admitted values and the refusals in its
runtime journal, and neither binary writes one — the erasure line says how many
bits an admission cost, not what was admitted.

### 1.36 `race` and `par`: a scan, and a sequence

`race { A B C }` and `par { A B C }` were the last entry on
docs/SYNTAX-v0.2.md's divergence list, and the entry was not a value rule or a
missing feature — it was a construct with no rule at all. Both native backends
refused them by name ("no engine runs a branch today", said a comment in
`src/esir-expr.mjs` that was not true), and the interpreter ran them, but the
interpreter's answer was an artefact of the microtask queue:

- `runRace` started every branch with `map` before any of them finished, so its
  `settled` flag never stopped a branch from starting. A `race` whose first
  branch printed `1` and returned `1` still ran the other two — which makes
  `race` a synonym for `par`;
- `runPar` was `Promise.all` over `map`, so two chatty branches interleaved
  their output: `1 2 1 2`, where a sequence prints `1 1 2 2`. An interleaving
  nothing but a JS engine's queue could reproduce is not a semantic rule.

The rule both emitters now implement, and the interpreter now has:

| construct | branches evaluated | stops | success |
|---|---|---|---|
| `par { A B C }` | all of them, **to completion, in source order** | never | — (values discarded) |
| `race { A B C }` | in source order, to completion | **between** branches, at the first success | the value is neither `false` nor nothing |

Three consequences, each pinned by a test:

1. **No preemption.** A branch is either evaluated to completion or not started;
   `race` decides *between* branches, never inside one. That is what makes the
   rule implementable twice — both emitters emit a nested `if` per `bool` branch,
   and a branch whose type cannot be `false` ends the scan statically, so the
   branches after it are not emitted at all.
2. **Both are statements.** The parser admits `race`/`par` only where a statement
   goes (`let x = race { … }` and `print par { … }` are parse errors), so their
   values are discarded and the *entire* observable is which branches ran and in
   what order — branches that print are the corpus.
3. **The success rule is stated, not inherited.** "Not `false` and not nothing"
   is not JavaScript truthiness: `0` and `""` succeed, and a void call never does.
   `branchSucceeded` in `src/runtime.mjs` is the one place it is written down, and
   the emitter's `branchOutcome` derives the same three cases (`never`,
   `dynamic`, `always`) from the IR type rather than guessing at run time.

**Evidence.** `tests/concurrency.test.mjs` (five claims: the support record lost
exactly two rows and no others; pinned outputs for the short-circuit and for the
sequence, the second of which is the interleaving fix; the parser rules that keep
the constructs value-less; the emitted shapes — one guard per `bool` branch, one
`{ let _ = … }` per `par` branch, and no emission at all for branches that follow
a statically-decided scan; and seven agreement programs compared as text across
interpreter, Rust and C, covering every branch type, an empty brace list, a scan
inside a loop, and a scan inside a function called from a `par`); the same
ordering rule as an obligation in `tests/backend_conformance.test.mjs`; and a
seeded differential shape `concurrency` whose branches print, so a scan that
stopped in the wrong place would print a different program.

**Falsifier.** With the two emitters reverted, every agreement claim fails at the
compile step (`does not yet lower: race`). With the interpreter reverted, the
pinned `par` claim fails — the old run prints `1 2 1 2` — which is the point of
writing the expectation down as text.

**What this does not claim.** That anything runs on more than one thread. `race`
and `par` are a deterministic scan and a deterministic sequence; they are named
after the intent a reader brings to them, and the language says plainly that the
implementation is sequential. Nor that a `race` branch can be cancelled: a branch
runs to completion or does not start. And `service`, `scope`, `observe`, `fit`
and `provide` are still refused by name in both compiled backends — this slice
moved the last *divergence*, not the last *refusal*.

### 1.37 The corpus performs every effect: a coverage gate, and the defect it found

F6 landed two halves. The derivation half is a closed table (`src/effects.mjs`):
ten effects, a statement table, an expression table, explicit pure lists, and
`assertEffectTotality` refusing any kind the tables do not place. The measurement
half is `bench/effects_sweep.mjs`, which ran the corpus with the interpreter's
trace on and compared what the engine *did* against what the IR *derived*.

That comparison has one direction: `observed ⊆ derived`. It catches an effect the
engine performs that the IR forgot. It cannot catch two things:

- an effect in the vocabulary that **no program performs**, because a derivation
  with nothing to test it looks exactly like a correct one; and
- an effect the engine performs that the tracer **never records**, because the
  check begins from the recorded set.

Both were true at once, and the sweep said so in a line nobody read as a failure:
`observed: [print, scope]`, `unexercised: [admit, fit, observe, par, provide,
race, refuse, replay]` — two of ten, over 35 programs. The slice is closing them.

**The coverage gate.** With the default corpus, the sweep now fails (exit 1) if
any name in the vocabulary was not performed by at least one program it ran; the
JSON carries `coverage` (effect → the files that perform it), `coverage_gated`,
`record_only` and `skipped_files` (with the reason each was skipped — a skipped
program could have been the only one exercising an effect). A caller that names
its own corpus with `--corpus DIR` gets the gaps reported but not gated, because
it asked a question about those programs; `--require-coverage` gates anyway, and
`--allow-gaps` turns the gate off for an ad-hoc run. The gate is the half that
makes corpus rot visible: adding a construct to the language now requires a
program that performs it, or the sweep says which effect is untested.

**The corpus.** Two programs, chosen so the eight gaps are performed by something
that runs:

| program | effects it performs | why there |
|---|---|---|
| `examples/journal_and_scan.es` | `admit`, `refuse`, `race`, `par`, `print` | all four lower in Rust and C (§1.11, §1.36), so the program is an agreement claim in all three engines, not only an interpreter run |
| `bench/workloads/effect_vocabulary.es` | `observe`, `fit`, `provide`, `print` | the record-only three, which no compiled backend runs (docs/SYNTAX-v0.2.md §6) |

`store_chain.es` already performed `replay`; `scope` came from
`capability_scope.es`. After the two additions the sweep reports all ten,
`unexercised: []`, and the erasure-parity corpus compares the new example across
interpreter and C (same stdout, same `bits_erased`).

**The defect the gate found.** Once `store_chain.es` was the only program
performing `replay`, one question was obvious: it performs it with
`print replay log` — the *expression* form. Does the trace see it? It did not.
`src/runtime.mjs` called `rt.replay(...)` from `evalExpr`'s `Replay` case without
`recordEffect('replay')`; only the statement case recorded. The IR derives
`replay` for both (`EXPRESSION_EFFECT.Replay`, §1.1), so the derivation was right
and the observation was a strict subset — the one shape the old sweep could not
see, because it never asks why a derived effect never appeared. Fixed by
recording in the expression path too, with the test asserting both spellings
against the same program.

**The defect writing the corpus found.** `bench/workloads/effect_vocabulary.es`
writes three statements in a row for the first time in the corpus, and
`observe run: amp = 4` followed by another statement failed to parse: the pair's
optional unit suffix ate the *next* statement's first identifier, exactly the
`admit` defect §1.35 fixed. Both now share `unitSuffixAfter(startPos)`: a unit
belongs to the statement that ends there only if it is a **known** unit **on the
same line**. (A bare-number value carries its unit in the literal instead —
`alt = 400 km` — which is the lexer's rule; the suffix path exists for
expressions, `total = a + b m`.)

**The descriptions were wrong too.** `src/effects.mjs` described `observe` as
"attaches an observation to the run's evidence", `fit` as "runs a fit over
declared inputs and records it as evidence", and `provide` as "replaces a service
implementation". None of those is true: `observe` fills the interpreter's
observation table and nothing carries it out of the run, `fit` is a placeholder
that returns the pairs a fit would consider, and `provide` records an intent and
returns. A vocabulary that overstates its effects is the same defect as one that
omits them, so the three carry `recordOnly: true` (surfaced by the sweep's JSON)
and describe what the engine does. `race`/`par` were re-described after §1.36:
"runs branches concurrently" was false in both engines.

**Evidence.** `tests/effects.test.mjs` grew four claims: the corpus test now
asserts `unexercised: []` and `observed == Object.keys(EFFECTS).sort()` against
the sweep's JSON (so coverage is a property the corpus must keep, not a fact
about today's files); a gate test builds a two-effect corpus in a temp directory
and requires the sweep to name the other eight and exit 1 under
`--require-coverage` while exiting 0 without it; a trace test pins that
`print replay log` observes `replay` while `replay log` observes it as a
statement; and a parse test pins that a statement after `observe` parses as a
statement while a same-line known unit is still adopted.

**Falsifier.** Measured, three ways: with `src/runtime.mjs` reverted, 3 of 11
claims fail (the corpus coverage assertion, the gate's expected observation set,
and the expression-replay one); with `src/parser.mjs` reverted, 1 fails (the
`observe` suffix claim); with the two corpus programs removed, 1 fails (coverage).
No claim about the coding of a search, or about any numeric result, is affected —
this slice is about what the corpus *exercises*.

**What this does not claim.** That the programs are exhaustive: one program per
effect is coverage, not thoroughness, and `observe`/`fit`/`provide` remain
record-only — executable in the interpreter, refused by name in both compiled
backends (docs/SYNTAX-v0.2.md §6), so their "coverage" is coverage of the
interpreter. Coverage is not thoroughness, and the notation `f : A → B ! ℰ` —
still proposal-only when this section was written — landed in §1.38.

### 1.38 Declared effects: `fn f(x: int) -> int ! {print}`

F6 derived an effect set for every body and measured it against the engine
(§1.24, §1.37). That is the compiler's claim about code it can see. The other
direction — `f : A → B ! ℰ` — was still a proposal in FRONTIER's appendix: a
notation no program could write and no compiler could refuse. It is now a
declaration on `fn`/`task` signatures:

```text
fn announce(x: int) -> int ! {print} { print x  return x }
fn quiet(x: int)    -> int ! {}      { return x }
fn inferred(x: int) -> int           { return x }     // no declaration: inferred
fn gated(x: int)    -> int requires [net] ! {print} { … }
```

The annotation comes last, after the return type and any `requires` list, so a
signature reads name → arguments → result → authority → effects, the order
`A → B ! ℰ` reads. `! {}` and *no annotation* are different claims and the AST
keeps them apart (`[]` versus `null`).

**Three rules.**

1. **A declaration is a promise.** The checker derives the body's effect set —
   own effects plus, transitively, its callees' — and refuses any effect the
   declaration omits (`ES0801`), naming the effect and, when it arrives through a
   call, the callee it arrives through: `fn 'outer': the declaration '! {}'
   omits 'print', performed via 'mid'`. A *superset* is allowed: declaring an
   effect the body does not currently perform is an honest widening, and the next
   rule is what it buys.
2. **A declaration is used.** A caller folds the callee's *declared* set, not the
   callee's body, when the callee declares one. That is what makes the annotation
   an interface instead of a comment — a body that becomes quieter does not
   silently loosen its callers' obligations, and a checker can verify a caller
   without descending into a callee. `tests/effect_annotations.test.mjs` pins
   this with a pure body that declares `print`: its caller must declare `print`
   too, and the caller's derived closure contains it while the callee's is empty.
3. **Inference is not weakened.** An unannotated function's derived set is folded
   into its callers exactly as before, so adding annotations cannot make an
   existing program's effects disappear from the derivation.

The names are the closed vocabulary of `src/effects.mjs`, and an unknown one is
`ES0802` with the ten names in the message rather than a parse error — the
message is the list.

**Service methods join the fold.** They never declared anything, and their
effects were absent from every caller's closure: a body could `print` inside
`db.get()` while the derivation said it could not, under the caller's name. The
interpreter attributes a method's effects to the *caller's* transform (that is
where the trace is), so the derivation now folds service-method effects through
`serviceCalls`, keyed `service.method`. `bench/workloads/effect_vocabulary.es`
performs `observe` **only** inside a service method for exactly this reason: the
sweep's `observed ⊆ derived` check fails without the fold.

**What the IR carries.** Transform records gain `declaredEffects` (the author's
list, or `null`), and `effectsClosure` is the fold with `assume = declared ??
derived` — the same rule the checker implements. Service method records gain
`effects` and `effectsClosure`. `eigenstate esir` prints a `declared:` line and a
`service effects:` line, both only when there is something to print, so no
existing program's summary changes. Lineage digests keep a declared set (it is
part of a function's interface) but fold `effects: null` to nothing, so a program
written before the notation existed keeps its digests.

**Two implementations, on purpose.** The check cannot run while the declaration
is being typed — it folds the call graph, and a callee may be declared later in
the file. So the checker has its own fold (`src/effectcheck.mjs`) and the IR has
its own (`src/esir.mjs`), sharing the body walk and the effect tables but not the
fixpoint. `tests/effect_annotations.test.mjs` compares the two over the whole
corpus, unit for unit; a shared helper would make that test vacuous.

**Erasure.** Neither backend emits anything for the annotation: the Rust and C
sources are byte-identical with and without it, all three engines print the same
program, and the support records do not move.

**Evidence.** `tests/effect_annotations.test.mjs`, 12 claims: the syntax (order
preserved, `! {}` ≠ absent, after `requires`, on `task`, trailing comma
accepted, malformed lists are parse errors); `ES0801` for a direct body, with
line, declaration and the fix extracted from the message; `ES0801` through two
hops naming the immediate callee; a declaration folded into callers (rule 2); a
vocabulary refusal naming all ten effects and a repeat as `ES0205`; inference
unchanged over a three-hop chain with no annotations; a service method's effects
reaching its caller and the method's own IR record; the two derivations agreeing
over the corpus; byte-identical emission from both backends plus agreement of all
three engines; the CLI (`esir --json` carries `declaredEffects`, the human summary prints
`declared:` only when a program declares one); and the lineage rule — a declared
set is part of a function's interface digest, while `effects: null` folds to
nothing, which is why the 36 committed codegen snapshots (whose lineage digests
travel inside the emitted Rust) did not move when this slice landed.

**Falsifier.** Measured, three ways. With the checker's pass unwired (the loop
over `checkEffectDeclarations` emptied), 5 of the 12 claims fail — the direct
refusal, the transitive one, the folded-into-callers one, the vocabulary one and
the service-method one — while the syntax, erasure and CLI claims still pass,
because nothing about them depends on the check. With the IR's caller→service-
method edge removed (the fold kept, the edge dropped), 2 of the 12 claims fail and
`bench/effects_sweep.mjs` reports exactly one disagreement:
`bench/workloads/effect_vocabulary.es: main performed 'observe', derived [fit,
print, provide]` — the corpus program exists to make that line impossible. With
the checker's fixpoint propagation removed (an unannotated unit's growth no
longer reaching its callers), 1 claim fails — the two-hop refusal — because that
is the only claim whose chain runs through an inferred callee.

**What this does not claim.** That every effect is declared: an unannotated
function is inferred, and nothing forces an annotation. That a declaration is
*tight*: a superset is legal. That the notation is polymorphic: there are no
effect variables, no rows, no inference of a declaration — `ℰ` is a literal list
from a closed vocabulary. And that `scope` bodies or constraints take
annotations; the notation is on `fn`/`task` signatures only.

### 1.39 Services, lowered: one function per method, called directly

A `service` is a named group of methods behind a capability gate. The interpreter
has run those methods since §1.10; both native backends refused the *declaration*
by name (`does not yet lower: service`). So a program with a service was
admissible on one engine and not on the other two, and every earlier document
said the same thing in the same words: refused, and named.

The refusal was never a capability boundary, and saying so is the whole argument
for removing it. `service telemetry requires [net]` is enforced **at the call
site, by the checker** (`ES0502`), before either engine runs: a call from a body
whose `requires` list does not cover the service's list is refused, with the
service, the method and the missing capability in the message. The interpreter
enforces the same rule a second time at run time (`checkCapabilityGate`), which
is why the emitted program does not need a gate — the only programs that reach
emission are the ones whose every call the checker already allowed. And nothing
else about a service is a runtime object: there is no dispatch table, no
injection point, and `provide` records an intent and returns.

**What is emitted.** Each method becomes one function at module scope under a
mangled name, `eig_svc_<service>_<method>` — collision-free because user
identifiers may not begin with `eig_` — with the method's parameters, its return
type, and `mut` on a parameter the body assigns (the same rule a transform body
gets). The IR node is `svcmethod` (§1.12 names it, and §1.8 is when a service became an
IR entry rather than an omission):

```
{ k: 'svcmethod', service: 'db', method: 'twice', args: [...], argTypes: [...], t }
```

and it lowers to a direct call. Rust emits `fn eig_svc_db_twice(...)`;
C emits prototypes for every method first and then the `static` bodies, because
two methods of one service may call each other (`even`/`odd`) and C wants a
declaration before a use. Neither backend emits a lookup, a string, or a table:
a method is a function defined once, and a call is a call.

**Sibling calls are service calls.** Inside `db.a`'s body, a bare `b(x)` names
`db.b`: the interpreter binds a service's siblings into the method's own
environment and resolves *there first*, before any top-level function of the same
name. Three places have to agree about that, and before this slice only one did:
the IR lowering (it emitted `call b`, so rustc reported `cannot find function
'b'` — the differential fuzzer's `effects` shape found it with a program of
exactly that shape), the effect fold (§1.38's `collectFacts`, which recorded the
call as an unknown function and therefore dropped a `print` performed inside the
sibling from every caller's closure), and the interpreter, which had it right.
All three now use one rule, applied where each of them resolves names; the
`service` shape in `tests/generator.mjs` exists to generate the shape.

**What moved in the record, and what did not.** `Service` left `refusedKinds` in
both backends' support records, `'service'` joined `loweredSummary`, and
`docs/SUPPORT-MATRIX.md` changed in exactly four rows (`lowers` where it said
`refuses — service`). `svcmethod` is an **IR-only** kind — the grammar's node is
a `Call` on a `Field` — so it has no support-matrix row: the matrix is generated
over `GRAMMAR_KINDS`, and listing an IR-only name there is a dead key, which
`tests/support_matrix.test.mjs` refuses. `observe`, `fit` and `provide` are still
refused by name, one row each (`scope` left in §1.40).

**Evidence.** `tests/service_lowering.test.mjs`, 7 claims: the support record
moved and only that row moved (with the four other refusals still named); six
corpus programs compared as stdout across interpreter, Rust and C (a plain
service, a service calling another service and two mutually recursive methods, a
record/array/`void` method, a gated service called from a `requires [net]` body,
a sibling call by bare name, and a service call inside a search objective and a
`while` loop, whose objective values are compared from both evidence records); a
method body's journal entries charging the same bits in every engine (`admit`,
a rebinding, an element write and a `refuse` — 130 bits, four sites, identical
JSON in both binaries); the capability gate decided before any engine runs
(`ES0502` from the checker, and the interpreter's runtime refusal when the same
program is run unchecked); the emitted shape (one definition per method, called
by name, prototypes in C); a method not inlined into its call sites (three calls,
one body, and both binaries print the three); and the sibling-call resolution
above, in the IR's `svcmethod`, in `effectsClosure`, and in the emitted text.
`tests/backend_conformance.test.mjs` gained two rows in its shared value corpus —
the cross-service/recursive program and the gated one — so every backend owes
them, a third included. `tests/erasure_parity_corpus.test.mjs` now covers the new
example because it covers `examples/` as a set. `examples/service_gate.es` is the
corpus program: a plain service, a gated one, a `requires [net]` body calling it,
`main` calling it directly (the program's whole authority), and an `admit` inside
a method; it prints `2 8 10` and erases 2 bits in all three engines.

**Falsifier, measured.** (1) With `Service` restored to one backend's
`refusedKinds`, that backend refuses the corpus at the compile step
(`does not yet lower: service`) and 6 of the 7 claims in
`tests/service_lowering.test.mjs` fail; the one that still passes is the gate
claim, which is about the checker and the interpreter and does not depend on a
backend at all. (2) With the `svcmethod` case removed from the C emitter, the
same program prints `COMPILE FAILED: codegen: 'svcmethod' has no C lowering` and
5 of the 7 claims fail (the support record and the gate claim still pass): the
claim is not that the text is pretty but that a node the IR carries reaches the
printer. (3) With the sibling resolution disabled in the lowering, rustc reports
`cannot find function 'get'` — the fuzzer's own failure — the `service`
differential shape fails, and 2 of the 7 fail (the agreement program and the
sibling claim); that is how the bug was found rather than how it was checked.
(4) With `self` removed from `collectFacts`, exactly 1 of the 7 fails — the
sibling claim, at its `effectsClosure` assertion (`[]` instead of `['print']`) —
while every emission claim still passes: the two resolutions are independent,
which is why they are measured separately, and `tests/effect_annotations.test.mjs`
(12 claims) does not notice, because no corpus program calls a sibling.

**What this does not claim.** That a service is a runtime object: there is no
dispatch, nothing is injected, and `provide`/`observe`/`fit` are still refused.
That a capability is *revocable* or attenuable: a `requires` list is a static
check on a call site plus a runtime check in the interpreter, and the emitted
program trusts the checker — a hand-edited binary can call anything, as with
every other check in this toolchain. That gated programs were previously
comparable: they were not, because they did not compile. And that the fuzzer's
`effects` shape still covers services: it does not — `service` left that list for
a shape that compares, which is the difference between a construct that is
refused and one that is lowered.

### 1.40 `scope` bodies run in every engine

`scope audited { capability net  <statements> }` has been a checked declaration
since §1.8: the checker type-checks the body with `held` narrowed to the grant,
the interpreter runs it, and §1.24 gave it an effect set of its own
(`scope:<name>`). Both compiled backends refused the declaration by name. So the
one executable top-level block in the language was the one neither binary could
execute — and a scope body is not a declaration with an intent; it is statements
that run.

**What is emitted.** One function per scope — `eig_scope_<name>` in Rust, a
`static void eig_scope_<name>(void)` in C — holding the body, called from the
emitted `main` after the stores are opened and **before** the user's `main`, in
the order the declarations appear. That is the interpreter's order (src/
program.mjs: bind declarations, run the scope bodies, run `main`, then the
searches), and it is the only order that composes: a scope may call a service
declared after it, because every declaration is bound first in every engine.

A function rather than a block inlined into `main`, because that is what the
interpreter's copied environment gives a scope body: its `let`s are its own and
cannot be read after it. The checker already refuses such a read (`ES0201
unbound identifier`), so the two answers agree — and three scopes may each
declare the same name, as may `main`, without shadowing anything.

**The grant is the checker's.** A call from a body whose grant does not cover the
service's `requires` list is `ES0502` at the call site, naming the *scope* rather
than a function: `service 'db' method 'get' requires capability 'net', which
scope 'sandbox' does not hold`. Two things follow, and both are worth stating:

- **A scope with no `capability` clause holds nothing.** Authority narrows, it
  does not inherit: a `fn` with no `requires` list inherits its caller's
  authority, and a scope is the one body that starts from empty. So `scope s {
  db.get(2) }` is refused while `fn f { db.get(2) }` is not — the asymmetry is
  the language's, not this slice's, and the interpreter's registry (built from
  the grant, not from the caller) has said so since §1.8.
- **The emitted program has no gate, and needs none.** Every call the checker
  allowed by a static rule is a call the body may make; a program the checker
  refuses never reaches emission. The interpreter keeps its narrowed registry as
  the second answer for a program run *unchecked* — the same redundant defence
  §1.39 relies on for services.

**A divergence this slice found and fixed.** The interpreter caught a runtime
failure in a scope body, reported it, and then ran the next scope *and* `main`
anyway. The binaries exit inside the body (a bounds violation, an int outside its
range, a failed store — each exits 1 there), so the same broken program printed
`bad after main` in the interpreter and `bad` in both binaries: the same exit
code, different output. A failure in a body is now fatal to the run in all three
engines — the remaining scopes do not run, `main` does not run, and the
searches do not run. `tests/scope.test.mjs` pins it as one claim, with the
sentence compared to the character.

**What moved in the record, and what did not.** `Scope` left `refusedKinds` in
both backends' support records, `'scope'` joined `loweredSummary`, and
`docs/SUPPORT-MATRIX.md` changed in exactly four rows. The IR's scope node gained
the lowered `body` — until now it carried the grant, the statement *count* and
the effect set, which is all a report and an effect sweep need, and not what a
backend emits. `examples/capability_scope.es` moved *out* of the set of programs
that are refused on purpose and into the snapshot corpus, so its Rust text is
pinned like every other lowering program's.

**Evidence.** `tests/scope.test.mjs`, 6 claims: the support record (only that row
moved, and the IR carries the body rather than a count); six corpus programs
compared as stdout across interpreter, Rust and C — source order, a gated service
called from inside the grant, the journal statements inside a body, aggregates
and `for x in xs`, an empty body with no `main` at all, and a search that runs
after `main` (whose objective values are compared from both records); a body's
erasure accounting (450 bits at the same six sites, identical JSON in both
binaries); the grant decided before any engine runs (`ES0502` naming the scope,
the interpreter's runtime refusal on the same unchecked program, and the
no-grant-clause case); a body that cannot leak a binding plus the emitted shape
(one definition per scope, called in source order before `eig_user_main`/
`eig_fn_main`); and the fatal-failure rule above. `tests/backend_conformance.test.mjs`
gained a row in its shared value corpus (granted body, admit, loop, `main`), so
every backend owes it; `tests/differential.test.mjs` gained a `scope` shape; the
example corpus gained `examples/scope_audit.es` (`6 7 notes main`, 65 bits in all
three engines) and `capability_scope.es` became a lowering program.

**Falsifier, measured.** (1) With `Scope` restored to one backend's
`refusedKinds`, that backend refuses the corpus at the compile step
(`does not yet lower: scope`) and 5 of the 6 claims fail — the one that still
passes is the grant claim, which is the checker's and the interpreter's. (2) With
the scope loop removed from the Rust emitter, the same program fails to compile
(`cannot find function eig_scope_<name>`, because a scope body's calls are
emitted only from the loop) and 4 of the 6 fail. (3) With the scope emission
moved *after* the aggregate renderers are flushed, a body that prints a record
fails to compile with `cannot find function eig_put_0` — the §1.33 ordering trap,
reproduced on purpose by where the loop sits — and 1 of the 6 fails, because the
only scope in the corpus that renders a record is in the agreement table. (4) With the interpreter's
fatal-scope rule reverted, the fatal claim fails and every other claim passes,
which is the shape of that claim: it is about the interpreter, not about the
emitters.

**What this does not claim.** That a scope is a sandbox: it narrows what a body
may *call*, and the compiled program trusts the checker, as every other check in
this toolchain does. That grants can be attenuated per call or revoked (§3 says
no). That a scope can contain declarations: the checker refuses them
(`declaration 'service' cannot be used as a statement here`), so a scope body is
statements and nothing else. And that a scope can appear inside a function body:
the parser refuses it there.

### 1.41 `layout`: the C backend decodes both representations

`layout: layout { aos, soa }` is the one dimension whose value is a *storage
choice* rather than a coordinate. The interpreter enumerates the tag, so
`cfg.layout` is observable and part of the configuration; the native backend
turned the tag into two representations in §1.24's slice. The C backend refused
the dimension by name, with a sentence that said why: it had no AoS/SoA grid
lowering, and lowering the tag as a plain enum would have produced a record that
*looked* right while nothing about the storage differed — a refusal that was
honest, and the last construct refusal in that backend which was not an intent
statement.

**What is emitted.** Three static functions per space with a layout dimension,
in `src/codegen/c.mjs`:

- `eig_grid_soa_<space>(size_t i)` decodes the position from the last dimension
  backwards, dividing by each sample-list length in turn — the order the
  interpreter and the Rust grid enumerate in.
- `eig_grid_aos_<space>(size_t i)` decodes the same position *forwards*, from
  strides computed when the emitter runs, so the two decoders share neither a
  division nor a remainder. It reads the same sample lists and computes a
  different expression.
- `eig_grid_at_<space>(size_t i)` decodes SoA, then replaces the row with the
  AoS one when the selected configuration's tag is `aos`. This is where "the
  representation the search selected is the representation it used" is made
  true rather than recorded.

**The witness runs before anything is evaluated.** `eig_layout_witness_<space>`
compares the two decoders on every position the strategy evaluates — real fields
by `memcmp` of the bits, enum fields by `strcmp`, everything else by `==` — and
a mismatch prints `layout witness mismatch at configuration N` and exits 1
rather than being reported as a successful representation change. It is handed
the draw a `subsample` made and `NULL` for a grid, so the proof obligation is
always O(considered): a subsample builds no more AoS rows than the k it drew, the
same property §1.24's Rust lowering was written for. `layoutGrid` became `true`
in the C support record, and the four matrix rows that mentioned the refusal are
gone.

**One trap, and it is the same one as §1.33.** The transcendental enclosures of
§1.42 call the scalar fdlibm functions of §1.29, and the certified prelude is
emitted before the code that needs it — so `FDLIBM_C` now comes *first*. With
the order reversed, a certified program using `exp` fails to compile with an
implicit declaration, which is exactly the ordering class §1.33 found for the
aggregate renderers.

**Evidence.** `tests/layout.test.mjs`, now six claims about both backends: the
recording claim (no refusal from either backend, no matrix row, both decoders and
the witness present in the emitted C), a three-engine grid comparison on
`examples/layout_grid.es` (six configurations, alternating tags, compared as
records), a `subsample 3` comparison with the witness statically shown to be
handed the draw, a first-position comparison (where a decoder that assumes the
last stride is the only stride gets it wrong), and the witness itself: the test
mutates the *forward* decoder in the emitted source, compiles it, and requires
exit 1 with the mismatch sentence and no stdout — a witness that is decoration
would still print a record. `tests/backend_conformance.test.mjs` gained the same
program as an obligation every backend owes, and `tests/differential.test.mjs`
gained a `layout` shape which decides the dimension's *position* from the seed,
because position is what a decoder gets wrong.

**Falsifier, measured.** (1) Restoring `layoutGrid: false` fails 5 of the file's
13 claims — the recording claim and all four C claims, the native ones
unaffected. (2) Renaming the emitted AoS decoder (so nothing calls it) fails 4 of
13, with C's `implicit declaration` at the compile step. (3) Changing the
*backward* decoder's modulus — one character of emitted text — fails exactly the
three parity claims and leaves the witness claim **passing**, because a run whose
AoS row is mutated is still caught: that is the separation the two kinds of claim
exist for, and it is why (3) breaks the other decoder rather than the one the
witness claim mutates.

### 1.42 The certified fragment in C reaches the transcendentals

§1.13 lowered `certify` in the native backend; §1.29 made C's scalar
`exp`/`log`/`sin`/`cos` the *same function* as the interpreter's by emitting
V8's fdlibm; the C certificate then still refused those four builtins inside a
certified objective, and the sentence said why: scalar agreement is not an
interval. An enclosure built on glibc's `exp` differs by an ulp from one built on
fdlibm's on some arguments, and an ulp of enclosure is the whole difference
between proving a bound and reporting one — so a C search using the host `libm`
would have proved a different gap under the same name.

**What is emitted.** The four enclosure rules of `src/interval.mjs`, in C, over
the fdlibm endpoints this backend already carries: `eig_iv_exp` and
`eig_iv_log` widen each end by one float because the functions are monotone
(`log` returns `[-inf, log(hi)]` when the box's lower end is not positive);
`eig_iv_sin` and `eig_iv_cos` take the endpoints' images and then retain ±1 when
the box contains a critical point, decided by `eig_phase_contains`, which
encloses `phase + k·period` outward instead of testing it in floating point and
gives up to `[-1, 1]` when the coordinates are too large for the question to be
answerable. `eig_down_to`/`eig_up_to` leave an exactly-representable end alone,
so the enclosure does not grow for nothing. `certifyPrelude` gained the flag that
emits them, `ivExpr` maps the four builtins to them, and `certifyCBlockers` lost
that refusal. The support record's column value changed from `'algebraic'` to
`'unconstrained'` here, and to `'constraints'` in §1.43, which is what it is now.

**What was still refused here, and where it went.** Constraints and profile
reads inside a certified search: the reference narrows each box with bisection
and HC4 inverse propagation before sampling it, and neither pass was emitted in C.
A C search that skipped them would split a different box order and report a
different certificate under the same name. `examples/certified_beam.es` was
therefore a two-engine certificate at the end of this slice; §1.43 closed the
constraint half, and §1.44 the profile read — after which this backend refuses
nothing about `certify` that the native backend does not.

**Evidence.** `tests/certify_c.test.mjs` grew three things. (1) A direct
enclosure-parity claim: the test assembles a probe out of the same two preludes
the emitter uses, compiles it, and compares `exp`/`log`/`sin`/`cos` *bit for bit*
against `src/interval.mjs` on seventeen intervals and four rules (sixty-eight
comparisons) — including a box wider than a period, boxes straddling ±π/2, 0 and
π, a non-positive log end, coordinates at 1e16 and 1e300, and signed zero; the
probe prints bits, not text, so the comparison is not a question about `printf`.
(2) Three programs added to the field-for-field table (`exp(-x) + sin(x)`;
`cos` over a box wider than a period; `sin` beside `cos` on two dimensions), each
comparing the whole `certified` block — gap, boxes, splits, evaluated, remaining,
status and the claim sentence — against the interpreter. (3) The refusal test
became a lowering test that asserts the refusal is gone *and* that the emitted
call is the enclosure, not the scalar. `tests/backend_conformance.test.mjs` added
a certified transcendental row, so a third backend owes it.

**Falsifier, measured.** (1) Building `eig_iv_exp` on the host `exp` instead of
the fdlibm endpoint fails the enclosure claim — 1 of the file's 17 — and leaves
the three certificate comparisons **passing**, which is exactly the point: a
certificate can agree on the configurations a run happens to visit and still rest
on a different function. (2) Deleting the outward rounding (`eig_down_to`/
`eig_up_to` reduced to the identity) fails 3 of 17: the enclosure claim and two of
the three certificate rows, because an enclosure that does not widen stops being
an enclosure and the gap moves. (3) Restoring the refusal sentence fails 4 of 17 —
the lowering claim and the three transcendental table rows — and leaves the
enclosure claim passing, because that one is about the emitted code, not about
the record.

### 1.43 The C certificate carries constraints, narrowed the same way

The last thing the C backend refused about `certify` was `subject to`. It refused
it by name (§1.42), and the sentence was the right one: a certified search's
answer is not a row but a certificate, and a box that one engine narrows before
sampling is split, sampled and counted differently from a box it does not — so
two engines could each prove a *correct* bound, differ by a few parts in a
thousand, and both call it proven. Closing the gap meant emitting the narrowing,
not approximating it.

**What is emitted.** The prelude of `src/codegen/c_certify.mjs` gained the
reference's constraint machinery in C, statement for statement:

- `eig_iv_cmp`/`eig_iv_eq`/`eig_tri_and`/`eig_tri_or`/`eig_tri_not`: the
  three-valued image of a predicate over two enclosures (`src/certify.mjs`'s
  `tri`). A constraint refutes a half of a box only when this answers *false*, so
  anything wider here would not be a small error — it would discard feasible
  configurations.
- An `EigHc4Node` table (one per encoded predicate, emitted as data) and
  `eig_hc4_eval/intersect/has_zero/coord_eq/narrow_coord/revise/relation/compare`:
  HC4 inverse propagation (`src/hc4.mjs`), including the rules that are *not*
  obvious — a square cannot be negative and a sign-changing input has two
  disjoint inverse branches whose hull is sound while choosing one would not be;
  each inverse direction of a product or quotient is kept independent so a
  zero-crossing sibling does not disable the other direction.
- `eig_refutable_<idx>`: the disjunction over the search's predicates that the
  search asks before spending an evaluation, and inside narrowing.
- `eig_narrow_<idx>`: HC4 first, then the six-round per-dimension bisection,
  in the reference's order, with its commit rule — the counters are collected
  locally and added **only when narrowing succeeds**, because the reference
  returns before adding what a failing pass accumulated.

The search loop then follows the reference at each of the five points where the
order is observable: narrow the root before sampling it (an empty root is not
sampled, and reports `proven_infeasible` with zero evaluations), narrow a child
before sampling it, drop an infeasible child (`pruned_infeasible`), check the
refutation again on the pop path before the budget check, and check
admissibility at a sampled point **before** the objective — with the scalar
predicate the constrained-strategy path already emits, not the interval image of
it, which rounds outward and would admit a point the interpreter rejects.

**One shared encoder, because two would drift.** `src/codegen/hc4-ir.mjs` now
holds the neutral expression language (`Num/Var/Neg/Square/Add/Sub/Mul/Div`),
`sameIrExpr`, the flattening, and the predicate collection, with the relation
opcodes in one table. The native emitter imported these privately since §1.13;
they moved out so the two backends encode *the same tree* and can only differ in
syntax. That is also why `eig_hc4_*` is emitted as data plus one generic
traversal rather than generated control flow per predicate.

**A divergence this found, and fixed on both sides.** Widening the corpus to a
chain of three constraints that narrows partway exposed a counter bug that the
native backend had all along: it committed a partial tightening count where the
reference drops it, so it reported `revised: 17` where the interpreter reported
16 — the certificate agreed, the record did not (things like gaps and boxes were
identical). Both emitters now commit on success. The divergence was invisible
because no program in either corpus reached a narrowing that fails partway; the
new program is in both tables now, `tests/certified_parity.test.mjs` and
`tests/certify_c.test.mjs`.

**Evidence.** `tests/certify_c.test.mjs` grew from 17 claims to 29 (32 after
§1.45–§1.46 added rows). Ten programs are compared field for field against the
interpreter — the half-plane, an `==` on
an integer dimension, a disjunction (which is the one that proves *bisection* is
emitted: `narrowed: 224`, HC4 has no rule for `||`), a negated conjunction, a
product, a quotient, a square, a three-constraint chain (the only one in the
corpus with `pruned_infeasible: 1`), a root the constraints refute
(`proven_infeasible`, zero evaluations), and three constraints where one HC4
round is not a fixpoint — each comparing the entire `certified` block, the row,
the `constraint_results` evidence list and the `classification` map, with the
interpreter's own counters pinned so a stale expectation fails. One claim is the
refusal list (empty for a constrained search, and for a profile-reading one —
§1.44, which deleted the last sentence in `certifyCBlockers`);
one is the example: `examples/certified_beam.es` is compared across **three**
engines (interpreter, native, C) on the full record, with the header's own
numbers (55 boxes, 173 evaluations, gap 9.114583333334064e-6, 13 revisions)
pinned so the prose cannot drift. Two obligations were added outside that file:
`tests/backend_conformance.test.mjs` gained a constrained certified row (the
returned configuration, the region count and the proven gap, owed by any third
backend), and the differential fuzzer gained a `certify_constrained` shape whose
seed picks the space and the constraint form — half-plane, product, difference,
square — so each narrowing rule is fuzzed and the whole `certified` block is
compared interpreter against native on every seed. The support record's column
value changed from `'unconstrained'` to `'constraints'` (and to `'full'` in
§1.44, when the last refusal went), and the committed matrix in
`docs/SUPPORT-MATRIX.md` was regenerated from it.

**Falsifier, measured** — each defect introduced into the emitter, the suite run,
the tree restored:

| defect | claims that fail |
| --- | --- |
| the HC4 call dropped from `eig_narrow` | 8 of 29 (seven of the ten constrained programs, plus the three-engine example) |
| one HC4 round instead of `HC4_ROUNDS` | 1 (three constraints where one round is not a fixpoint) |
| the quotient's two inverse directions swapped | 1 (a quotient) |
| the square's inverse rule collapsed to its hull | 1 (the three-engine example — its `h·h·h·w` is where a square rule fires) |
| a root the constraints refuted sampled anyway | 1 (a root the constraints refute: `proven_infeasible`, 0 evaluations) |
| the HC4 count committed before the box is proven non-empty | 1 (a chain that gives out partway) — and the same defect in the native emitter fails 2 in `tests/certified_parity.test.mjs` |
| the two `pruned_infeasible` sites dropped | 1 (the chain, which is the only program that reaches them) |
| `eig_hc4_eval`'s `Div` case replaced by a whole line | **none at the time** — §1.46 closed this |

The last row was stated rather than hidden: at the end of this slice no program in
the corpus distinguished the `Div` node's *enclosure* from an unbounded one,
because in every predicate we had, the allowed interval computed from it
dominated. The `Div` *inverse* rule is pinned (row three), and the `div` enclosure
itself is pinned elsewhere (§1.42's bit-exact probe), but the HC4 evaluation of a
division node was covered only by construction. §1.46 is the program that
division needed, and it closes this row.

### 1.44 The C certificate reads profiles, and that is the last `certify` refusal

`certifyCBlockers` had one sentence left after §1.43: a certified search that
reads a profile. The reason it gave was true of the emitter and false of the
language — a profile is a **compile-time constant record**, so a read of
`profile.alpha` inside an enclosure is a point, not an interval, in every engine
(`src/certify.mjs` `encloses` it that way). Nothing about the semantics needed
approximating; the C emitter simply had no path for the node.

**What changed.** `ivExpr` learned the field (`eig_point((double)(profile->f))`),
and the profile is threaded through the emitted certify functions as a pointer —
`eig_iv_obj_<idx>`, `eig_bounds_<idx>`, `eig_iv_ck_*`, `eig_refutable_<idx>`,
`eig_narrow_<idx>`, `eig_consider_<idx>`. The three spellings the emitter needs
are named in the code so they cannot be mixed up: `profArg` (inside the emitted
functions, where the record is a pointer), `profPass` (from the search, where it
is a local value), and `profDeref`/`profValue` for the scalar predicate and
objective functions the constrained-strategy path already emits, which take the
record **by value** because their signatures are shared with that path and are
not this module's to change. A search without a profile emits byte-identical code
— all four strings are empty — which the snapshot corpus checks. The record's
`profile` field is the profile's name now instead of `null`, which is what the
interpreter and the native binary already reported.

**The claim this closes.** `certifyCBlockers` (and its `'constraints'` column
value) is deleted: `BACKEND_SUPPORT.c.certifyOverIntervals` is `'full'`, the
per-reason walker for both compiled backends is `certifyNativeBlockers`, and the
C backend now refuses **nothing** about `certify` that the native backend does
not — a discrete dimension, a second objective, a builtin with no enclosure, or
an undeclared profile. The support matrix's C section is the native section, and
the docs say so with one sentence instead of two paragraphs.

**Evidence.** `tests/certify_c.test.mjs` (29 claims) gained one: a certified
search whose constraint *and* objective both read `profile.alpha`, compared field
for field against the interpreter (the numbers of that day: 239 boxes, 725
evaluations, 148 halvings, gap 8.461028337494736e-5. §1.50 folded the profile read
— 691 boxes and 236 revisions under §1.55's rule — and §1.55 moved both columns,
so treat the pair as a shape, not as a ratio; §1.50's table is the re-measured
one), plus the
record's `profile` field. The refusal claim
became a lowering claim that asserts the refusal list is empty for both a
constrained search and a profile-reading one, and that what *is* still refused —
a discrete dimension — is refused with the same words by both backends
(`assert.deepEqual` of the two lists, which is the strongest form of "the
walkers are one list"). `tests/backend_conformance.test.mjs` gained the same
program as an obligation for any third backend.

**Falsifier, measured.** (1) Enclosing a profile read as a whole line instead of
a point fails the profile certificate claim — 1 of 29 — and leaves the other 28
green. (2) Reporting `profile: null` in the record, which is what C did before,
fails the same claim. (3) Passing the pointer where the by-value scalar functions
expect the record does not merely fail a claim: it fails the **build**, with
twelve `cc` errors naming each site — the exact failure this threading had to be
written against, and the reason the three spellings are separate constants rather
than one.

### 1.45 The constraint pass travels with the constraints

Both compiled backends emitted their constraint machinery — the neutral-node
evaluation, the four inverse rules, the three-valued relation images — once per
program that certified at all, whether or not any search had a `subject to`
clause. Nothing called it in the unconstrained case (`eig_narrow` guards its HC4
call, and a search without predicates emits no `eig_hc4_ck_*`), so it was dead
code: harmless to the answer, expensive to the reader, and exactly the kind of
"it works because nothing uses it" that this repository keeps finding behind a
divergence.

**What changed.** `certifyPrelude(needsFdlibm, needsConstraints)` and the native
emitter's `certifyHc4Prelude()` call are both gated on
`some(certify search has constraints)`, computed per program. The interval
arithmetic, the heap, the splitting rule and the sampling stay unconditional:
they are what an unconstrained certificate is made of.

**Measured.** The same two programs, emitted before and after, in both backends —
an unconstrained two-dimensional certified search (`minimize (x-0.3)² + (y-0.7)²`,
tolerance 1e-4) and the same search with one `subject to` clause:

| | C source | C binary | Rust source | Rust binary |
| --- | --- | --- | --- | --- |
| unconstrained, before | 38,073 B | 25,320 B | 32,980 B | 3,749,232 B |
| unconstrained, after | **29,178 B** | 25,320 B | **24,381 B** | 3,749,240 B |
| constrained, before = after | 40,417 B | 34,032 B | 34,554 B | 3,764,920 B |

The source shrinks 23.4% (C) and 26.1% (Rust) and the constrained program is
byte-identical. The **binary does not shrink** — both compilers drop the unused
statics, so this is an audit-surface and compile-input claim, not a footprint
claim, and the row says so rather than rounding it into one. The committed Rust
golden for `examples/certified_transcendental.es` (an unconstrained certified
search) lost exactly the 167 lines of the pass; the constrained
`examples/certified_beam.es` golden did not move.

**Evidence.** `tests/certify_c.test.mjs` gained one claim: for an unconstrained
certificate the emitted C contains none of `eig_hc4_eval`, `eig_hc4_revise`,
`eig_hc4_narrow_coord`, `eig_iv_cmp`, `eig_tri_and` and still contains
`eig_iv_add`, `eig_heap_push`, `eig_split_at` and `eig_consider_`, while a
constrained one contains all of them; `tests/certified_parity.test.mjs` gained the
native half plus a re-statement that the gate changes no certificate (both
programs still prove the interpreter's bound field for field).

**Falsifier, measured.** (1) Removing the C gate fails that claim (1 of 30). (2)
Closing the gate — never emitting the pass — fails 14 of 30: every constrained
certificate no longer builds, which is the boundary the gate has to stay inside.
(3) Removing the native gate fails the native claim (1 of 23).

### 1.46 A quotient whose enclosure is narrower than what it is compared to

§1.43 ended with one measured honesty note: replacing `eig_hc4_eval`'s `Div` case
with a whole line failed **no** claim, because every predicate in the corpus had a
division whose enclosure was wide enough that the allowed interval computed from
it dominated. That is a coverage hole, not a defect — the code was right and
nothing proved it — and a hole stated in a document is a hole to close.

**What closes it.** A quotient whose *upper* bound is tighter than the value it is
compared against, and which is therefore the side that decides the allowed
interval. Two programs, both `cfg.x / cfg.y <= 0.5` with an absolute-value
objective so the enclosure does the work rather than the incumbent:

- `x ∈ [0.5, 2]`, `y ∈ [1, 4]`: the node encloses `[0.125, 2]`, the comparison is
  against `0.5`, so the allowed interval is `[0.125, 0.5]` and not `[0.125, ∞)`.
  29 boxes, 95 evaluations, **13** revisions — against **10** when the node is
  enclosed as a whole line.
- the same predicate over `x ∈ [-1, 2]`, `y ∈ [-2, 2]`, where the quotient
  crosses zero and the inverse rule declines to divide: 43 boxes, 137
  evaluations, **18** revisions against **10**.

**Evidence.** Both are rows of `tests/certify_c.test.mjs`'s constrained table now
(32 claims in the file), compared field for field against the interpreter with the
counters pinned.

**Falsifier, measured.** Replacing the `Div` enclosure with `eig_whole()` — the
same defect that failed nothing in §1.43 — now fails **2 of 32**: both new rows,
and nothing else, which is what a targeted corpus addition should look like.

### 1.47 A status nothing had ever reached, and the record it printed

`certify` has four statuses when there is no incumbent to certify: `proven_infeasible`
(the constraints refute the whole space, zero evaluations) and
`no_feasible_point_found` (the budget ran out first). The first was covered in
§1.43 by folding a constraint that is false everywhere. The second had never been
reached by any test, in any engine — nothing in the corpus exhausted a budget
before finding an admissible point.

**Reaching it.** A band `0.6 <= x + y <= 0.65` over `[0, 1]²`: the sample grid's
sums are `0, 0.25, 0.5, 0.75, 1, …`, and no pair lands inside the band, so all
eleven shipped samples are inadmissible. HC4 narrows nothing (`x + y >= 0.6`
allows the whole box on each axis), and one box of budget expires before the split
finds a feasible pair. `boxes 1, splits 0, evaluated 11, remaining 1, narrowed 0,
revised 0, status no_feasible_point_found`.

**The defect it found.** C printed the record as
`"gap":Infinity` — `eig_num_text` writes `Infinity` for a non-finite double, and
the gap *is* infinite when there is no incumbent. That is not JSON; `JSON.parse`
refuses it, and the reference prints `null`, because that is what
`JSON.stringify` does with a non-finite number. The native emitter has gone through
`eig_json_f64` (finite → text, else `null`) since it was written; the C path
printed the claim text field and the record field with the same helper and only
the claim wants `Infinity`'s spelling. **Fixed:** the gap field now writes `null`
when it is not finite, and every row of the constrained table asserts that the
record it printed parses as JSON.

A record that only *looks* like JSON is the failure mode this repository keeps
treating as a class rather than an incident: a consumer downstream of the C
binary would take the whole record as garbage, not just one field.

The class has one other member, and it is closed by a refusal rather than by
formatting: an objective that evaluates to a non-finite number never reaches a
record, because the evaluation layer refuses it by name — `grid` and `subsample`
say *non-finite objective value for objective 'err' at configuration index 8*,
`certify` says *non-finite objective value at configuration {"x":0}; search
refused*. So the only non-finite number a record can carry is a gap with no
incumbent behind it, which is exactly the one just fixed.

**Evidence.** One new row in `tests/certify_c.test.mjs` (33 claims), compared
field for field and text for text with the interpreter, plus the parse assertion
applied to all twelve constrained rows.

**Falsifier, measured.** Restoring `fputs(gaptext, …)` fails that row (1 of 33),
and only that row — the other eleven certificates have finite gaps, which is
exactly why the hole lasted this long.

### 1.48 Which pass each constraint gets, and the two encoders that decide it

The record counts two passes — `narrowed` (bisection halves discarded) and
`revised` (inverse coordinate tightenings) — but it never said *which* pass a
given constraint was eligible for. A reader could see `revised: 448` and not know
whether every constraint contributed. The predicate subset that has inverse rules
is small (numbers, `+ - * /`, unary minus, `cfg` fields, `PI`, relation
operators), and a constraint outside it narrows only by bisection.

**The field.** `certified.narrowing` is a list in declaration order, one entry per
`subject to` constraint:

```
"narrowing":[{"constraint":"hp","method":"inverse_rules"}]
"narrowing":[{"constraint":"either","method":"bisection_only"}]
"narrowing":[]
```

It sits directly after `revised` in the record, so the two counters and the
statement of which pass produced them are adjacent. All three engines emit it —
the list is a static property of the predicate, so each emitter derives it from
its own encoder and the field is a *cross-check* of the encoders rather than a
constant: an engine that disagreed about the subset would print a different list
under the same name, and `tests/certify_c.test.mjs` compares the record text.

**What the field is worth, measured.** The half-plane program of §1.43, run with
the inverse rules and with the interpreter's encoder switched off (so the record
says `bisection_only`, exactly as a backend without the subset would):

| program | method | boxes | evaluated | narrowed | revised | gap |
| --- | --- | --- | --- | --- | --- | --- |
| half-plane `x + y >= 1` | inverse_rules | 1,721 | 5,171 | 0 | 575 | 9.823404252651269e-9 |
| the same | bisection_only | 2,801 | 8,399 | 6,432 | 0 | 9.823404252651269e-9 |
| product `x*y >= 1` | inverse_rules | 15 | 53 | 0 | 7 | 4.441473476047003e-6 |
| the same | bisection_only | 33 | 107 | 22 | 0 | 1.9073486328125e-6 |
| `1 <= x + y <= 1.6` | inverse_rules | 1,869 | 5,615 | 0 | 647 | 9.962241165478725e-9 |
| the same | bisection_only | 2,801 | 8,399 | 6,433 | 0 | 9.823404252651269e-9 |

Two things to read there. The inverse rules buy 1.6× fewer boxes and 1.6× fewer
evaluations on the half-plane, and 2.2× on the product — but they change the
*proven gap* too (4.44e-6 against 1.91e-6 on the product, 9.96e-9 against
9.82e-9 on the two-constraint program), which is the §1.43 point restated: two
engines that disagree about this subset do not disagree about an internal
counter, they certify different numbers under the same status.

**The audit the field demanded.** The subset is decided twice — `src/hc4.mjs`
`encodeAstPredicate` over the parser AST for the interpreter, and
`src/codegen/hc4-ir.mjs` `encodeHc4IrPredicate` over the checked IR for both
compiled backends. Two implementations of "which predicates have an inverse rule"
is two answers to a question that decides certificates. `tests/hc4_encoders.test.mjs`
now checks them *against each other*: same null-ness, and the same node table
node for node when both accept, over a 27-predicate family (17 accepted, 10
rejected), a seeded 60-predicate generated sweep (22 accepted, 38 rejected) and
every constraint in `examples/` (37 constraints, 37 predicates). **Result: zero
disagreements** — the audit found nothing, which is stated rather than implied,
because an audit that reports only when it finds something is not an audit.

**Falsifiers, measured.** (1) The compiled encoder accepts nothing: 11 of 33
certify claims fail, because the C text no longer matches the interpreter's.
(2) The interpreter's encoder accepts nothing: 3 of 3 encoder-audit claims fail.
(3) The C record's method list inverted (`inverse_rules` ↔ `bisection_only`): 16
of 33 fail. Falsifier (3) is the one worth keeping: the list is compared as text,
so a *plausible* list that names the wrong pass is caught, not just a missing one.

### 1.49 The record's method list is checked against the code that was emitted

§1.48's `certified.narrowing` is computed from a static predicate encoding and
printed by the record writer — two different code paths, one claim. A list that
says `inverse_rules` is a statement about the emitted program: a rule function
must exist for that constraint, named with its index. `tests/record_vs_code.test.mjs`
reads the emitted source and holds the claim to it, in both backends:

- five constraints in one search — a quotient, a ring, a disjunction, a negated
  conjunction and a `sin` — are listed `inverse_rules`, `inverse_rules`,
  `bisection_only`, `bisection_only`, `bisection_only`, and the source contains
  `eig_hc4_ck_0_<ci>_<k>` for exactly the first two;
- an unconstrained certificate lists nothing and emits no rule at all.

The check is on the *indexed* name, not on the word, so a rule emitted for the
wrong constraint is caught as well as a missing one.

**Falsifier, measured.** The list cannot be broken into the two claims separately
here, because inverting it is what §1.48's falsifier already did (16 of 33); what
this slice adds is the artifact half, which fails if the emitter stops emitting a
rule it promised.

### 1.50 A profile read costs a certificate nothing

A profile is a compile-time constant record (§1.44: its enclosure is a point). But
the inverse-rule encoder saw `profile.alpha` as a *field read* on something that is
not `cfg`, so it refused the predicate: a constraint written in terms of the
profile narrowed by bisection only, and the record said so since §1.48. The
hand-folded program — the same search with `0.5` written where `profile.alpha`
stood — certified far better:

| program | method | boxes | evaluated | narrowed | revised | gap |
| --- | --- | --- | --- | --- | --- | --- |
| `profile.alpha * (x+y) >= 0.6`, tol 1e-4, fold disabled | bisection_only | 825 | 2483 | 488 | 0 | 9.78756695987626e-5 |
| the same, with the fold | inverse_rules | **691** | **2081** | **0** | **236** | 9.993314743061976e-5 |
| `0.5 * (x+y) >= 0.6`, written by hand | inverse_rules | 691 | 2081 | 0 | 236 | 9.993314743061976e-5 |

The third row is the claim: after the fold, the two spellings produce the **same
certificate, digit for digit** — and the same emitted C record, except for the one
thing that *should* differ, the evidence quoting the predicate as the program
spelled it. A profile read costs 1.19× the boxes and 1.19× the evaluations of the
literal spelling, and the proof is the same proof.

**The absolute numbers in the first two tables moved in §1.55, and the direction of
the story changed with them.** When §1.50 was written the search reported 73 boxes
against 239 and a gap of 1.7e-16 against 8.5e-5 — a factor of 3.3 and eight orders
of magnitude. Both of those ratios were artifacts of the pruning bug §1.55 fixed:
the broken rule stopped the *profile* program early (its `inverse_rules` fold made
the boxes it wrongly discarded look settled sooner), so the fold looked far more
valuable than it is. Re-measured under a correct pruning rule the fold is worth
20% of the work and nothing at all in proven accuracy, because the accuracy was
never the fold's to give. The claim §1.50 actually makes — one certificate for two
spellings — is unchanged and is still exact; the cost claim is now the measured
1.19×, not 3.3×.

**What changed.** Both encoders take a profile-value map (`src/hc4.mjs`,
`src/codegen/hc4-ir.mjs`), and all three engines pass it: the interpreter from
`env.profile`, the emitters from the IR's own `module.profiles` literals. The
unbound case (a caller that forgets the map) still refuses the predicate in both
encoders, so the fold cannot silently become a guess about a value nobody has.

**Evidence.** `tests/certify_c.test.mjs` (35 claims): the profile certificate is
re-pinned at 691 boxes / 2081 evaluations / 236 revisions / `inverse_rules` (the
§1.55 re-measurement; the day's pins were 73 / 227 / 13), and a new
claim compares the profile program's `certified` block — and its C record, modulo
the quoted predicate — against the hand-folded one. `tests/hc4_encoders.test.mjs`
grew the encoder half: four profile/literal pairs must encode to the *same node
table* in both encoders, and an unbound profile field is refused by both.

**Falsifiers, measured.** (1) The compiled encoders handed no profile values:
2 of 34 certify claims fail. (2) The interpreter handed no profile values: the
same 2 fail. Both directions are needed, because the failure they produce is a
*different certificate under the same status*, not a crash.

### 1.52 The record agreed with its own text about a gap — until it didn't

§1.47 fixed a real defect: C printed `"gap":Infinity` where the reference prints
`null`, because a certificate with no incumbent has no finite gap and
`JSON.stringify` writes a non-finite number as `null`. What §1.47 did not check is
the other end of the same wire: the interpreter's **in-memory** record kept
`Infinity`, so the object and the text it serialises to disagreed. Every test
compared texts (which agree) or numbers by `deepEqual` (where `Infinity === Infinity`
holds), so nothing saw it.

**What found it.** Not a hand-written test — a seeded differential shape. The new
`certify_profile_constraint` generator emits four variants (a profile-bound
constraint, a quotient, a squeezed band under a one-box budget, and a foldable and
non-foldable pair), and the `squeezed` variant reaches `no_feasible_point_found`.
`tests/differential.test.mjs` compares the interpreter's record object against the
*native record parsed from its own stdout*, so `Infinity` against `null` failed at
seed 73.

**Fixed** at the boundary where the certified record is built (`src/solver.mjs`): a
`gap` that is not finite becomes `null` in memory, which is what all three engines
already print. The record is now JSON-safe as an object, not only as text, and the
new claim asserts the round trip: `JSON.parse(JSON.stringify(record))` equals the
record, with `gap === null` for both no-incumbent statuses.

**Evidence.** `tests/certify_c.test.mjs` (35 claims) gained the round-trip claim and
the `null` assertion in both engines; `tests/differential.test.mjs` gained the shape
that found it, and `--fuzz 200` is green with it (5 of 5 claims, 200 seeds).

**Falsifier, measured.** Restoring `Infinity` in memory fails the new claim **and**
the seeded shape (2 failures), because the seed that reaches the status is part of
the default 25-seed run now, not only of `--fuzz`.

### 1.55 The pruning rule discarded the boxes that were right

Branch and bound keeps a box only if something inside it can beat the incumbent.
§1.49–§1.53 built a certificate that carries a proof of how much better than the
incumbent the unsampled space could still be, and three engines that agree about it
to the last digit. None of that checks the *rule*: `certify` was pruning with

```js
cannotBeat = (upper) => upper <= sign * incumbent + tolerance   // `upper` = enc.hi
```

where `bounds()` returned `{upper: enc.hi, floor: enc.lo}`. For a minimization the
box's **best** score is `enc.lo`, and `enc.hi` is its *worst*; the test therefore
dropped every box whose worst point failed to be better than the incumbent — which
is most boxes, and in particular every box in which the objective rises steeply
away from a flat optimum. The boxes it kept were the ones it had already refuted
by sampling. The search then reported a `gap` computed from the survivors, so the
record looked self-consistent: a small gap, a matching status, three engines that
agreed, a parity suite with 23 green claims.

**What found it.** The first program in `tests/known_optima.test.mjs`, asked of a
closed form rather than of another engine:

| program (tol 1e-4, resolution 16) | before §1.55 | after §1.55 | closed form |
| --- | --- | --- | --- |
| `min 2a+3b s.t. ab >= 0.15` | 1.9000237335811494, gap 9.68e-5 | **1.8973681019170976**, gap 9.93e-5 | 1.8973665961010275 |
| `min a²+b² s.t. ab >= 0.15` | 0.34000827224889835, gap 9.61e-5 | **0.3000000082460742**, gap 9.93e-5 | 0.3 |
| `min 2a+3b s.t. a+b >= 0.5` | 1, gap 6.10e-5 | 1, gap 6.10e-5 | 1 |
| `min (a−0.7)²+(b−0.7)² s.t. a+b <= 1` | 0.07999999999999996, gap 9.76e-5 | 0.07999999999999996, gap 9.76e-5 | 0.08 |

The two rows that do not move are the ones the broken rule happened to get right:
`2a+3b` on `a+b >= 0.5`, whose optimum (0.5, 0) is an endpoint of the initial box
that the sampler lands on exactly, and the quadratic on `a+b <= 1`, whose
unconstrained minimiser (0.7, 0.7) lies outside the half-plane so the optimum sits
on the shaved boundary at (0.5, 0.5) — a point the bisection path reaches before any
bound is consulted. All four keep
`certified_optimal`, which is exactly why the status was no help: at tol 1e-4 the
wrong answers are *within two orders of magnitude* of what the tolerance allows,
and only the closed form separates them from the right ones.

The first row is the one that matters: 2.6e-3 of error under a 1e-4 tolerance —
26× the promise — with the status `certified_optimal` on it. `examples/
certified_mixer.es` is that program.

**Two bugs, not one.** Fixing the sign exposed the second: the tolerance was folded
into the pruning rule (`upper <= sign·inc + tol`). Pruning on `inc + tol` discards
boxes that can hold a point better than the incumbent by up to `tol`, and the gap
is then computed over the boxes that survived — so `gap` was never a bound on the
space, it was a bound on the survivors. `tests/certified_search.test.mjs`'s dense
cross-check caught it immediately after the sign fix:

```
trial 2 (centre 0.21): a grid point 7.7e-34 beat the proven bound 0.0016
```

with the record claiming `certified_optimal`, `gap: 0`, incumbent 0.0016 and the
true optimum 0 at `x = 0.21`. Pruning is now exact (`best >= sign·inc`, no
tolerance in it) and the tolerance is only the *stopping* rule
(`provenGap(heap) <= tolerance`). Consequences, all measured: a `certified_optimal`
certificate now usually carries a small positive gap instead of a decorative 0
(the surviving boxes are what the gap is a bound over), and `gap = 0` now means
what it says — the queue emptied.

**Three engines, one rule.** `src/certify.mjs`, `src/codegen/rust.mjs` and
`src/codegen/c_certify.mjs` each carried the same wrong comparison, faithfully
ported; `eig_bounds_*` now returns `(best, worst)` in score space,
`eig_cannot_beat(best, …)` reads `best >= sign·v`, and the heap keys are `best` at
the root, the pop, the child and the budget-repush site. The goldens of
`examples/certified_beam.es` and `examples/certified_transcendental.es` moved by
exactly those lines and nothing else.

**Evidence.** `tests/known_optima.test.mjs` (6 claims, new; §1.56 adds the
randomized half): four programs with closed-form optima, each checked twice —
against the closed form and against a dense 201×201 feasible grid that must not
beat the certified value — the same closed forms asked of the compiled Rust and C
binaries, and 40 random linear programs against vertex enumeration. `tests/certified_mixer.test.mjs`
(4 claims, new) pins the §1.54 example at 1.8973681… and shows the tolerance
following the gap (1e-4 → 9.93e-5 in 1453 boxes; 1e-6 → 9.98e-7 in 13605 boxes).
`tests/certify_c.test.mjs` re-pinned 20 rows.

**Falsifiers, measured.** (1) On the tree before this section, `tests/
known_optima.test.mjs` fails 3 of 5 — the two hyperbolic programs and the compiled
row — with `1.9000237335811494` against a closed form of `1.8973665961010275`, and
`0.34000827224889835` against `0.3`.
(2) Keeping the tolerance inside the pruning rule after fixing the sign fails
`certified_search`'s dense cross-check (grid `7.7e-34` against a claimed bound of
`0.0016`), which is why the fix is two rules and not one. (3) Disabling the
narrowing pass does not change either failure, which is how the sweep knew the
defect was not in the HC4 work of §1.49–§1.52.

**What this costs, stated plainly.** A correct rule searches more: the beam example
is unchanged at 55 boxes, but the profile program of §1.50 went 73 → 691 boxes and
the mixer needs 1453 boxes (4367 evaluations) to certify 1e-4, and 13605 (40823) for
1e-6. That is the price of a certificate that is a bound on the *space* rather than
on what survived the search. The §1.50 story it falsifies is corrected above.

### 1.56 A hand-picked optimum is a demonstration, not a sample

§1.55 was found by four closed forms. Four is enough to *find* a wrong rule and not
enough to trust a right one: the defect it exposed was wrong for a subclass of
programs, and no argument says the fix does not leave another subclass behind.

So the truth check is drawn from a distribution. `tests/known_optima.test.mjs`'s
last claim generates 40 random two-dimensional linear programs — a box cut by one
or two half-planes, coefficients on a 0.05 grid, a random linear objective, both
directions — computes each optimum **by enumerating the polygon's vertices** (a
linear objective over a compact convex set attains it at one; the enumeration is
computed from the coefficients, not from the search), and asks the certificate to
reproduce it inside the declared tolerance 1e-3. The sample is asserted to contain
a maximization *and* a minimization, because §1.55's error was one-sided and a fuzz
that only minimizes tests half of the `sign *` handling.

**Measured.** On the tree before §1.55, **8 of 60** drawn programs were certified
wrong while carrying `certified_optimal` — 13% of a class of programs a user
writes casually, with the worst case returning `0.16380952380952382` for a true
optimum of `0.02424242424242427` and a gap of `2.7755575615628914e-17`. After the
fix: **0 of 40** in the suite (0 of the 60 measured by hand), and the vertex
enumeration and the intervals agree on every vertex it visits.

**What this does not cover**, in the same breath: the generator only draws
polytope constraints and linear objectives in two dimensions; nonlinear objectives
are covered by the four fixed closed forms, and integer dimensions, disjunctions
and non-convex constraints are covered by pins in `tests/certify_c.test.mjs`
rather than by a closed form — those have no vertex to enumerate, so what is
compared there is the certificate's internal consistency and its three-engine
reproduction, which is exactly the class of evidence §1.55 proved insufficient on
its own. Stating which half of the fragment is checked against an independent
answer is part of the claim.

### 1.57 Maximization is the other half of `sign`, and it had never been asked

Every closed form §1.55 and §1.56 checked minimizes. `sign` flips which end of a
box is its *best* score, so the maximization path runs the opposite arithmetic in
all three engines — and it was the exact half a one-sided bug would leave behind.
Three cases now pin it, in the interpreter and in both compiled binaries:

| program (tol 1e-4) | optimum | where it is |
| --- | --- | --- |
| `max a+b  s.t. a²+b² <= 0.4` | √0.8 = 0.8944271910 | on the circle, at (√0.2, √0.2) |
| `max a·b  s.t. a+b <= 1` | 0.25 | at (0.5, 0.5), an interior point of no box |
| `max √a·b  s.t. a+b <= 1` | 2/(3√3) = 0.3849001795 | at a = 1/3, where `√a(1−a)` is stationary |

The third was written wrong first: the closed form was given as `√(2/3)/3` and the
search returned 0.38490017730904064, which failed the new assertion. The engine was
right and the test was wrong — worth recording, because "the test disagreed with
the code" is the moment most likely to produce a wrong fix. `√a(1−a)` is stationary
at `a = 1/3`, not `2/3`.

**Falsifiers, measured.** (1) Inverting the pruning comparison
(`best <= sign·inc`) fails 6 of 9 claims, including three of the four new
maximization rows. (2) Dropping the direction (`sign = 1` always) fails exactly
the three maximization rows — the minimization rows do not see it, which is the
point of adding them.

### 1.58 The differential suite gains a shape whose oracle is not another engine

`tests/generator.mjs` has described program *shapes* for the two engines to
compare. It now has one shape that describes an **answer**: `certify_truth` draws
a random linear program, computes its optimum by vertex enumeration, and carries
that optimum in the generated case. `tests/differential.test.mjs` asserts that the
interpreter's certificate returns it inside the declared tolerance, that the
direction matches, and that the returned `gap` covers the distance the oracle
found. The native half still compares the two engines as it does for every shape;
the new assertion is the one that does not depend on them agreeing.

**Measured detection power, stated plainly.** One case is drawn per 30 seeds, so
the default run sees one and `--fuzz 200` sees six. Run against the pre-§1.55
tree over 400 seeds, the shape caught **1 of 13** drawn programs (seed 346:
certified 1.4488820036814718 for a true 1.447212276214834, an error of
1.7e-3 against a declared 1.0e-3). That is real but thin: it is why §1.56's fixed
cases and §1.57's direction rows exist, and it is the honest reason not to read
"`--fuzz 200` is green" as "the search is right".

### 1.59 The report prints the bound the gap implies

`proven gap 9.932656338223728e-05` is a distance; the certificate's claim is an
inequality. A reader — and a language model reading the report — does the
subtraction or does not, and the safe assumption is that they do not. The report
now prints it:

```
  mix [one]: 1 feasible, 1 returned, 4367 evaluated
    guarantee: certified_optimal_within_tolerance (certify)
    bound: no configuration is below 1.8972687693537154 (304 box(es) still open)
    proof: no configuration in the space is smaller than the reported value by more than the 0.0001 tolerance
    narrowing: purity(inverse_rules)
```

The number is checked, not decorative: `tests/certified_mixer.test.mjs` parses the
line, recomputes the record, and asserts `value − bound == gap` to 1e-12,
`bound <= OPTIMUM` (the true closed form) and `OPTIMUM − bound <= tolerance`. It
appears in both report forms (the one-line `run` and the detailed one) and only
when there is a returned point to bound.

### 1.60 The effect classification, as numbers rather than tables

`esir --effects` printed two tables and a vocabulary. A table is inspectable and
is not an answer to the only question F6 asks: is anything unclassified? The new
`effectManifest()` (`src/effects.mjs`) returns counts recomputed from the grammar
on every call — `25 of 25 statement kind(s)`, `15 of 15 expression kind(s)`,
`10 effect(s) over 7 sink(s)`, `0 unclassified` — and `esir --effects --json`
carries it as a `manifest` key. It is fail-closed by construction: the manifest
runs `assertEffectTotality` first and throws on an unclassified kind, so there is
no code path that prints `unclassified: 1` as if it were a statistic. A manifest
that could report one would be a manifest that let the program through, which is
the opposite of what F6 asks for.

### 1.61 `guide claims` gains the rule this section broke

The guide's "what may never be claimed" list forbade an unmeasured speedup, a
sampled search called optimal, an energy figure the counter did not produce, and a
contract called proved. It did not forbid the sentence this repository spent three
slices telling itself: *the two engines agree, so the answer is right.* It does
now, with §1.55 as the citation and `tests/known_optima.test.mjs` / the
`certify_truth` shape as the way to do it properly. `tests/agent_cli.test.mjs`
asserts the paragraph exists and that every file it names is a real file.

### 1.62 The cost of a certificate is a command, not a sentence

`npm run measure:certify-cost` (`bench/certify_cost.mjs`) rewrites the tolerance in
a program's source for 1e-2 through 1e-6 and prints what each one costs on this
machine. Measured here:

| tolerance | mixer: gap | boxes | evaluations | wall | beam: gap | boxes |
| --- | --- | --- | --- | --- | --- | --- |
| 1e-2 | 9.49e-3 | 123 | 377 | 28 ms | 8.29e-3 | 1 |
| 1e-3 | 9.72e-4 | 405 | 1223 | 51 ms | 7.08e-4 | 19 |
| 1e-4 | 9.93e-5 | 1453 | 4367 | 85 ms | 7.29e-5 | 35 |
| 1e-5 | 9.95e-6 | 4409 | 13235 | 184 ms | 9.11e-6 | 55 |
| 1e-6 | 9.98e-7 | 13605 | 40823 | 456 ms | 5.70e-7 | 75 |

`tests/certify_cost.test.mjs` runs the same command and asserts what the prose
depends on: every gap is inside the tolerance it was asked for, and tightening the
tolerance costs **strictly** more boxes for both programs. Those are observations
of one machine on one day, and the table says so; the assertion is about the shape
of the trade, not about the milliseconds.

### 1.63 A budget-limited certificate still bounds the space

`certified_gap` is the status that exists for a search that ran out of boxes, and
the promise attached to it is that the number it prints is still a bound. Three
boxes and a tolerance of 1e-9 on `min (a−0.3)² + (b−0.7)²` cannot reach the
optimum at 0, so the search says `certified_gap`, and the claim is checked against
a 201×201 grid: no feasible point below `value − gap`, and the true optimum inside
it.

**What this claim does and does not catch, measured.** It passes on the pre-§1.55
tree as well as on this one: the exhausted-budget path in that program did not
prune the boxes the grid can see, so the old rule got this case right by luck. It
is coverage of a status whose promise had never been checked against an oracle, and
the honest label for it is coverage — not a falsifier. The falsifiers for the
search rule itself are the closed forms above and the mutation table in §1.57.

### 1.64 A non-convex space is certified against a grid

`!(a <= 0.4 && b <= 0.4)` has no rule in the HC4 subset (`||` is outside it) and
no vertex to enumerate, so the record says `bisection_only` and the only
independent witness is sampling. The claim is the same claim — nothing in either
lobe beats the answer by more than the tolerance — and the grid check is a 301×301
sweep of both lobes, asserting that the search did not certify from the lobe its
first split happened to keep. This is the weakest of the three oracles (a grid can
miss a narrow spike), and it is stated as such: it witnesses, it does not prove.
It too passes on the pre-§1.55 tree, and for the same reason as §1.63 — labelled
coverage, not a caught bug.

**Where the falsifiers for this batch are, then, is not where the bugs were.** Four
of the eight sections are coverage: §1.57, §1.63, §1.64 and the report/manifest/guide
surfaces (§1.59–§1.61), whose falsifiers are mutations of the code they document
(remove the bound line, let the manifest report an unclassified kind, delete the
claims paragraph, repeat a tolerance in the cost table — each fails exactly one
claim, measured). §1.58 is the only one of the batch with a defect behind it, and
its detection power is stated above at 1 in 13. A slice that closes a coverage hole
is worth less than one that finds a bug, and this document should say so once
rather than imply otherwise eight times.

### 1.66 The obvious optimization is worse, and now it is measured

Branch and bound picks one coordinate per halving, and the rule is "the widest
unsettled coordinate". The rule one would *guess* is better — halve the axis whose
split leaves the smaller child bound — is now measured, and it loses:

| program (tol 1e-4) | widest coordinate | bound-flattering |
| --- | --- | --- |
| `certified_mixer.es` | 1453 boxes, gap 9.93e-5, optimal | **20001 boxes, gap 0.603**, budget exhausted |
| `skewed-quadratic` (`100·(b−0.7)²`) | 357 boxes, gap 9.54e-5, optimal | **20001 boxes, gap 21.25**, budget exhausted |
| `quadratic-3d` | 307 boxes, gap 7.69e-5, optimal | **20001 boxes, gap 0.953**, budget exhausted |
| `hyperbola-3d` | 3549 boxes, gap 9.97e-5, optimal | **20001 boxes, gap 0.603**, budget exhausted |
| `certified_beam.es` | 55 boxes, gap 9.11e-6, optimal | **29 boxes**, gap 9.11e-6, optimal |

Four losses and one win, and the win is the interesting part: on the beam — a
monotone objective over a constraint aligned with the box — the heuristic halves
the work for the same gap. A rule that wins a program and exhausts the budget on
the next is not a better default, and the table is why nobody has to re-discover
that. The mechanism (a hypothesis, labelled as one): halving the axis that
flatters the bound leaves the *sensitive* axis wide, so boxes that cannot be
pruned never become thin, and the search spends its budget widening a shape
instead of closing a gap.

`node bench/split_rule.mjs` reproduces the table, `tests/split_rule.test.mjs`
pins both directions of it (the four losses and the beam's win), and the option
that selects the rejected rule (`certifySplit: 'bound'`) is reachable from the API
and from nothing else — no CLI flag, neither emitted backend. That containment is
tested, not asserted.

### 1.67 An unknown option is refused by name

`run f.es --certify-split bound` printed a full report and exit status 0: an
argument starting with `--` that the CLI did not recognise fell through to the
*file* list, and every command ignored extra files. A user who mistyped a flag
believed the setting took effect, which is the same failure as a certificate
reporting a gap it cannot prove — the report says something happened that did not.

Now every command refuses an unknown `--flag` before doing anything:

```
$ eigenstate run examples/certified_mixer.es --certify-split bound
unknown option '--certify-split'
available: --resolution, --runs, --energy, --idle-ms, --profile, --json, …
$ eigenstate check examples/certified_mixer.es --jsn
unknown option '--jsn' — did you mean '--json'?
```

The suggestion is a claim and is bounded like one: the nearest known flag within
two edits, never an invented one (`--certify-split` gets no suggestion). Exit
status 2, nothing runs, and a command without the flag still works — the test
asserts all three, because a refusal that also breaks the working path would be
worse than the silence it replaces.

**Falsifier, measured.** Reverting the one `else if (a.startsWith('--'))` line
restores the silent path and fails the CLI claim and §1.66's containment claim
together.

### 1.68 Three dimensions, where a vertex is a plane intersection

Every closed form in §1.55–§1.57 lives in two dimensions. A third axis changes the
arithmetic the search does per box — three enclosures, three candidate halves, a
sample pattern that iterates dimensions — which is where an index- or
order-dependent bug hides. Two programs are checked against a plane-intersection
oracle (a linear objective attains its optimum at a vertex, and a 3-D vertex is
where three boundary planes meet):

| program (tol 1e-4) | engine | oracle |
| --- | --- | --- |
| `min a + 2b + 5c  s.t. a+b+c >= 1` | 1.00006103515625 | 1 |
| `max c  s.t. a+b+c <= 1` | 0.99993896484375 | 1 |

Both certify inside the tolerance, and in both the returned gap covers the
distance to the oracle — the check §1.56 makes in two dimensions, asked again one
order up.


### 1.69 With `--json`, a refusal is a record — on every command

`--json` was a promise kept only when the command succeeded. Six failure paths on
five commands answered in prose instead, while `check --json` answered the same
file with a document:

| command (with `--json`) | before | now |
| --- | --- | --- |
| `run` on a file that does not parse | `CHECK FAILED …` on stderr, empty stdout, exit 1 | one document, `ok: false`, `exit: 1`, `diagnostics` |
| `esir`, `run`, `compile` on a program that fails the check | `CHECK FAILED in f (1 error(s)):` on stderr | the same document `check --json` returns |
| `run`, `check`, `esir`, `lineage`, `solve`, `measure`, `compile` with no file | `run: missing <file.es>` on stderr | `{ok: false, exit: 1, error: {category: "usage", message: …}}` |
| `measure --backend cobol`, `compile --emit-rust … --backend c` | prose | record with `error.category: "usage"` |
| `guide no-such-topic` | prose listing topics | record whose message lists the topics |
| `measure --energy` with no readable counter | the measurement document **and** the prose, two answers to one question | one record carrying `probed` |
| `promote` of a candidate without an executable verifier | prose | record with `error.category: "promotion"` |

The rule the tests pin (`tests/json_refusals.test.mjs`, 5 tests): under `--json`,
a refusal is exactly one JSON document on stdout, with `ok: false`, an `exit`
equal to the process status, and either `diagnostics` (a program that failed to
read, parse or check) or `error: {category, message}` (a usage refusal). Under
the flag the human sentence is *gone*, and without the flag it is byte-identical
to before — both directions are asserted, because a "fix" that moves the human
path would be a second bug wearing the first one's clothes.

What is deliberately *not* changed: the success shapes. `run --json` still prints
the report, and `solve --json` still prints the array of searches. Wrapping them
in an envelope with `ok`/`exit` was tried first and reverted — the promotion
suite caught it, correctly: the retained realizations compare stdout digests, so
changing a success document invalidates admitted records. A caller wanting the
verdict on a success path still reads the exit code; the document is the report,
not a status.

### 1.70 A flag that says "integer" is refused when it is not one

Three numeric options were validated with `Number.isFinite` and `Number(x)`:

| argument | before | now |
| --- | --- | --- |
| `--resolution 1.5` | accepted, and the grid loop truncated it: a 2-field `grid` program reported `total: 4` — the same 2×2 sample as `--resolution 1`, objective 0.18 instead of 0.08 | exit 2, `Invalid --resolution value: '1.5' — expected an integer >= 1` |
| `--resolution abc` | exit 1, `Invalid --resolution value: NaN` (names neither the argument nor the fault) | exit 2, `Invalid --resolution value: 'abc' — expected an integer >= 1` |
| `--runs 2.5`, `--idle-ms -5`, `--idle-ms abc` | `NaN` in the message where the text was not a number; `2.5` refused by `Number.isInteger` but never as text | the text as typed, and the requirement is stated |
| `--resolution` as the last argument | `args[++i]` was `undefined`, so the message read `Invalid --resolution value: NaN` | exit 2, `option '--resolution' needs a value` — for all 15 value-taking options |

The measurement is the first row: the defect is that a fraction was *partially
honoured*. The evidence is a program whose grid is countable, so a truncation
changes the answer instead of merely the pacing — resolution 1 gives `total: 4`
and objective 0.18, resolution 2 gives `total: 9` and 0.08, and 1.5 gave 1's
answer while echoing nothing. `tests/agent_cli.test.mjs` pins all four values
(`1.5`, `abc`, `0`, `-1`) plus the missing-value refusals for six options.

### 1.71 An option the command does not read is refused by name

`parseFlags` accepted all 25 options on every command, and each command then read
the handful it used. The rest were dropped without a word:

| command line | before | now |
| --- | --- | --- |
| `check f.es --profile lto` | exit 0, checked, flag ignored | exit 2, `unknown option for 'check': --profile (used by: measure, compile)` |
| `run f.es --runs 9` | exit 0, flag ignored | exit 2, `unknown option for 'run': --runs (used by: measure)` |
| `esir f.es --energy`, `run f.es --effects` | exit 0, flag ignored | exit 2, naming the command that reads it |
| `compile f.es --cache /tmp/x` | exit 0, flag ignored | exit 2 (the cache is the interpreter's; the compiled binary evaluates once) |
| `support-matrix --json` | printed Markdown, exit 0 | exit 2 — the command takes no options at all |

`--profile` is the sharpest case: on `measure` it selects the build profile
(`default`, `strip`, `lto`, `abort`, `small`), while on `check` and `run` a
program declares its own profiles in source — so the flag had nothing to act on
and the report silently disproved the command line that produced it.

The table is `FLAG_SCOPE` in `bin/eigenstate.mjs`, one line per option, and it was
derived from the code rather than from the usage text — which caught two
documentation bugs in the same sweep: the usage synopsis for `compile` advertises
`--profile` (it *is* read, and the first draft of the table wrongly refused it),
and `--resolution` was missing from the `verify` line (it is read there). The
check lives in `parseFlags`, so a new command cannot forget it; the message ends
with `(used by: …)`, so a caller who picked the wrong command is told which one
to use. `tests/agent_cli.test.mjs` pins seven refusals, five options that still
work, and the record shape under `--json` (`ok: false`, `exit: 2`).

### 1.72 What seven hunts found, and what they did not

The three slices above came from bug hunts rather than from a specification. The
hunts are committed (`hunt/`, `npm run hunt`) so the negative results are
reproducible, and they are reported as carefully as the positive one:

| hunt | what it compares | seeds run | problems |
| --- | --- | --- | --- |
| `certify_hunt.mjs` | random LPs (2–3 fields, 1–3 half-planes, min/max, budgets) against vertex enumeration, plus record invariants | 1010 programs, tolerances 1e-3/1e-4/1e-5 | 0 |
| `nonlinear_hunt.mjs` | `abs`/`sqrt`/`pow`/`exp`/`log`/`sin`/quadratic objectives × hyperbola/band/abs-band constraints, with an `int` axis | 280 programs, against a 120×120 grid | 0 |
| `compiled_hunt.mjs` | `certify` in the interpreter, in Rust and in C, against each other and the oracle | 22 programs, three engines | 0 |
| `cli_hunt.mjs` | 41 examples × `check`/`esir`/`run`/`compile`: JSON validity, exit-code agreement, determinism across two runs, the refusal record, every `guide` topic | all 41 | 0 |
| `cache_hunt.mjs` | cold vs warm vs no cache over 4 configurations × 3 programs, a shared cache across two profile values, and a corrupted entry | 3 programs, 4 configs | 0 |
| `reuse_hunt.mjs` | `constraintReuse` × `nodeMemo`, four settings, field-by-field on the verdict (value, config, gap, boxes) | 310 programs | 0 |
| `fuzz_hunt.mjs` | 246 mutated programs (truncated, byte-flipped, token-spliced, duplicated lines) through `check`/`esir`/`run`, expecting refusals and never a stack trace | 41 examples × 6 rounds | 0 |

The negative result is worth stating plainly: the search, the certificate and the
two acceleration switches survived every hunt without a disagreement, and the
defects were all on the *surface* — the interface a caller automates against, not
the arithmetic it depends on. That is also the shape of the risk that remains:
`hunt/compiled_hunt.mjs` covers 22 programs, not the space of programs, and the
grid oracles only run in two dimensions (`certify_hunt.mjs` adds a 3-field
vertex oracle, `nonlinear_hunt.mjs` does not).


### 1.73 `lineage --json` lost the key and the digests

The text report has always printed the key a search is stored under, and the
per-declaration digests folded into it:

```
search cruise#0: key a579671fa0e1
  closure: a68324a43221 Eigenstate:#3
           5fba5de37ec1 Constraint:purity
```

The JSON record — the form a caller automates against — printed neither. `key`
was never added to the object, and `digests` was a `Map`, which
`JSON.stringify` writes as `{}`:

| `lineage --json` | before | now |
| --- | --- | --- |
| `searches[0].key` | absent | `a579671fa0e1…` (64 hex) |
| `searches[0].digests` | `{}` | `{"Eigenstate:#3": "a68324…", "Constraint:purity": "5fba5d…", "Profile:grade_b": "ca2ec5…"}` |

The three surfaces now agree on one number: the text key, the JSON key and the
key the cache stored the result under are the same `a579671fa0e1`. That equality
is what `hunt/surface_parity_hunt.mjs` checks (it compares the key `lineage`
prints with the key `run --cache` reports), and `tests/lineage.test.mjs` pins all
three. A digest nobody can read is a claim, not a record.

### 1.74 A failed run says so in its own document

§1.69 made every *refusal* a record. The runtime failures were left behind, and
they failed in a worse way than prose: they failed **silently in the document**.

| command | before | now |
| --- | --- | --- |
| `solve --json` on `1.0 / cfg.x` over `[-1, 1]` | `[]` on stdout, exit 1, the reason in English on stderr | one record: `ok: false`, `exit: 1`, `error.category: "runtime"`, `errors: [...]` |
| `solve --json` where one of two searches fails | `[]` — the search that *did* answer was indistinguishable from the one that did not | the record keeps `eigenstates: [<the search that answered>]` next to `errors: [...<the one that did not>]` |
| `run --json` on the same program | the report, with `errors`, and no verdict field | the report **plus** `ok: false` and `exit: 1` |

The success shapes are untouched, deliberately and for a measured reason: the
promotion journal compares the stdout digest of a retained realization, so adding
a field to a successful `run --json`/`solve --json` document invalidates admitted
records. A caller wanting the verdict on a success path still reads the exit code.
The tests assert both directions — the failure document carries `ok: false`, and
`solve --json` on a program that succeeds is still the array it has always been
(`tests/json_refusals.test.mjs`, 7 tests).

### 1.75 Eight more hunts, and the one thing they found in the words

The hunts now in `hunt/` (all reachable through `npm run hunt`) were extended past
the search into the surfaces that describe it, the words that document it, and the
ends of the number line:

| hunt | what it holds to what | coverage | problems |
| --- | --- | --- | --- |
| `docs_hunt.mjs` | every backticked path, `npm run <script>`, `§1.N` cross-reference and diagnostic code against the tree | 11 docs, 189 paths, 28 scripts, 29 codes, 51 modules, 77 test files | 1 (below) |
| `int_hunt.mjs` | discrete domains against brute-force enumeration: negative ranges, single points, ranges wider than the budget, mixed real+int | 80 programs | 0 |
| `units_hunt.mjs` | every unit-typed program against its base-unit twin: same configuration, same status, gap scaled by the factor | 40 pairs | 0 |
| `compiled_units_hunt.mjs` | the same twin comparison in the interpreter, Rust and C, plus the vertex-enumeration optimum of the twin | 12 programs × 3 engines | 0 |
| `digest_hunt.mjs` | cosmetic edits (comment, blank line, reformat, reorder) must move nothing; semantic edits inside a search's closure must move its key; an edit outside the closure must move its own node and nothing else; `0.0`/`0.00`/`1e0` must not matter | 15 edits | 0 |
| `overflow_hunt.mjs` | `exp(1000·x)`, `1e300·x·y`, `1e200/(x+1e-3)`, `pow(x+2, 400)` — no NaN, no infinite "optimum", no `certified_optimal` over a value the search could not evaluate | 40 programs, 24 shapes | 0 |
| `surface_parity_hunt.mjs` | `run` vs `solve`, two runs of one command, `lineage`'s key vs the cache's key, `--no-constraint-reuse`, refusal-aware `--evidence` | 5 programs, 20 comparisons | 1 (§1.73) |
| `support_hunt.mjs` | "will this compile?" from `check --json`, `esir --json` and `compile --support --json`, for both backends | 39 programs × 3 commands × 2 backends | 0 |

The one documentation defect is the shape of the risk the hunt exists for: §1.66
told the reader to reproduce the axis-rule table by handing npm the *path* to the
benchmark, which is not a script name — npm looks for a script with that name and
finds none, so the sentence was a command that could only fail. The command that
works is `node bench/split_rule.mjs`, which is what the section says now. Nothing
failed when that sentence rotted; `docs_hunt.mjs` fails now.

Two negative results are worth naming because they were the ones expected to
break. Overflow: every program whose enclosure leaves the finite doubles is
refused with `non-finite objective value at configuration …; search refused`,
never certified over an `Infinity`. Digests: a declaration moved to the top of a
file changes its *node id* (`Eigenstate:#3` → `Eigenstate:#4`, positions are
positional) and changes no digest, while a literal inside a closure changes the
key — which is what the cache's safety depends on and what the first draft of the
hunt got wrong by keying digests by id instead of by name.


### 1.76 A candidate that is not an object was dereferenced before it was checked

`promote` read `candidate.admission` to default the admission record, and the
shape of the artifact was validated later, inside the promotion module. A file
containing `null` therefore died before validation could refuse it:

```
$ eigenstate promote null.json --promotion dir
TypeError: Cannot read properties of null (reading 'admission')
    at promoteCmd (bin/eigenstate.mjs:…)
```

Exit 1, no record, and nothing a caller could act on — the least useful way for a
command that exists to validate artifacts to fail. `readCandidateJson` now
refuses the shape by name, for `null`, a number, a string and an array alike:

```
candidate: 'null.json' is null, not a JSON object; a candidate artifact is an
object with at least 'kind' and 'payload'
```

and under `--json` that refusal is the record §1.69 defines
(`ok: false`, `exit: 1`, `error.category: "promotion"`). Nothing is written to the
journal on any of those paths — `tests/promotion.test.mjs` asserts the replay is
still empty after four malformed candidates.

### 1.77 The depth limit of an engine is a diagnostic, not a traceback

A flat sum is not a syntax error, but it recurses once per operator in the
checker, and the engine's stack is finite. The measured boundary on this machine:
**975 summed terms check, 1000 do not**. At 1000 the process used to die like
this:

```
RangeError: Maximum call stack size exceeded
    at checkExpr (file:///…/src/check.mjs:924:21)
    at unifyNumericPair (…)
    at checkBinary (…)
```

— exit 1, no diagnostic, no code, and no way for a caller to distinguish "your
program is too deep for this engine" from "the compiler is broken". The checker
is now wrapped: a stack overflow becomes `ES0110`, category `resource`, with the
fix in the record:

```
CHECK FAILED in deep.es (1 error(s)):
  deep.es  ES0110  the checker recursed past this engine's stack: the program
  nests deeper than the engine can follow (a resource limit, not a syntax error —
  split the expression into named values)
      fix: split the expression into named values, or flatten the nesting
```

`check`, `run`, `esir` and `compile --support` all answer this way, in text and
under `--json` (`tests/checker.test.mjs`). The parser keeps its own limit and its
own code — 5 000 nested parentheses still report `ES0100`, because that failure
happens while reading the source and the source really is beyond the grammar
reader's depth. The two limits are different limits and the codes say so.

### 1.78 The guide's code table had drifted from the code table

`guide diagnostics` printed a table typed out by hand. It was missing three codes
the checker already produced — `ES0408`, `ES0801`, `ES0802` — so an agent that
followed the offline guide could read its own `check --json` result and find no
row for the code. The table is now generated from `CODES` (one code per line, in
code order), which is the same object `docs/DIAGNOSTICS.md` is held to, so the
two cannot part company again. `tests/agent_cli.test.mjs` asserts the direction
that failed (every code appears with its summary) and the one that would be
worse: the guide mentions no code the table does not have.

### 1.79 Two more hunts: artifacts and scale

| hunt | what it feeds | coverage | problems |
| --- | --- | --- | --- |
| `artifact_hunt.mjs` | `candidate`, `promote`, `ontology` with eleven malformed JSON artifacts each, `verify` with five damaged journals — truncated, wrong-typed, hand-edited | 78 cases | 1 (§1.76) |
| `scale_hunt.mjs` | shapes the corpus does not contain: 100 / 975 / 1000 / 5000-term sums, 300 and 5000 nested parentheses, 400 functions, a 2000-call chain, a 20-field space, 30 constraints, a 500-element array, a 10 KB string literal — each through four commands | 12 shapes × 4 commands | 1 (§1.77) |

Both hunts are written to the failure mode rather than the feature: an artifact
hunt exists because a reader's input is hostile by default, and a scale hunt
because a compiler that answers a hard program with a traceback has failed in the
way that costs the caller the most time.

### 1.80 A string literal is the bytes it names

The lexer implemented five escapes (`n`, `t`, `r`, `"`, `\\`) and, for anything
else, appended the character and dropped the backslash. So a Windows path lost its
separators — writing `"C:\path"` printed `C:path` — and `"\u00e9"` printed
`u00e9`, while the surface table in this document advertised `\u{…}`. A string
literal is the one place a compiler can rewrite the user's bytes without any
number moving, so the failure is invisible in every test that compares results.

| literal | before | now |
| --- | --- | --- |
| `"C:\path"` | `C:path` (backslash eaten) | `ES0100`: unknown escape, naming it |
| `"\u00e9"` | `u00e9` | `é` |
| `"\u{1F600}"` | `u{1F600}` | 😀 |
| `"\u0048"` | `u0048` | `H` |
| `"\u12"`, `"\u{}"`, `"\u{110000}"`, `"\u{zz}"`, unterminated `"\u{12"` | `u12`, `u{}`, `u{110000}`, `u{zz}`, `u{12` | refused by name: four hex digits, 1–6 hex digits, `U+10FFFF`, not hex, unterminated |
| `"\t"`, `"\r"`, `"\\""` | tab, CR, quote (already correct) | unchanged |

`\uXXXX` and `\u{…}` are implemented rather than removed from the table because
the table is the promise and printing text is not an optimisation: the escapes are
the only way to put a code point in a literal that the source file cannot hold
directly. The refusal is the other half — an escape the language does not define
is `ES0100` at its position, with the supported set in the message, so a caller
gets a byte it did not intend only by asking for it.

`tests/aggregate_text.test.mjs` pins fourteen well-formed literals (through
`run --quiet`, comparing bytes) and eight refusals — including an unterminated
`\u{12`, which an earlier draft of the fix reported by scanning to the next `}` in
the file and naming the swallowed source as the code point, and `hunt/text_hunt.mjs`
compares the interpreter's bytes with the compiled binary's for the same literal:
a text bug in an emitter would otherwise be a bug only half the engines have.

### 1.81 One measurement, one workspace

`measure --out <dir>` was honoured for the binary and not for the stripped copy
the footprint is measured on: `strippedCopy` made a fresh `es-strip-XXXXXX`
directory inside the workspace on every run and never removed it.

| `measure … --out /tmp/same` twice | before | now |
| --- | --- | --- |
| workspace contents | `eigenstate-rust-default`, `es-strip-dyc72j`, `es-strip-qPYpUL` | `eigenstate-rust-default`, `stripped` |
| `footprint.executable` | a different path each run | `/tmp/same/stripped/executable.stripped` |
| `footprint` (two runs, same workspace) | unequal — the record named a path that moved | equal |

Timings are noisy by nature and the footprint is not: the same program built the
same way occupies the same bytes. A record whose artifact paths change between
runs cannot be compared with itself, and a workspace that grows a directory per
measurement is a leak with a schema. `hunt/measure_hunt.mjs` now holds all three
claims: two runs into one workspace produce an identical footprint with no growth,
`--runs N` changes only the sample count, and every path the record names exists.

### 1.82 Two more hunts: text and measurement

| hunt | what it holds to what | coverage | problems |
| --- | --- | --- | --- |
| `text_hunt.mjs` | fourteen well-formed literals against the text they name, eight escapes that must be refused, and the interpreter's bytes against the compiled binary's | 22 cases + 1 engine comparison | 1 (§1.80) |
| `measure_hunt.mjs` | footprint reproducibility across two runs in one workspace, workspace growth, `--runs N`, the median against its own samples, and that a record without `--energy` carries no joules | 3 groups, 6 programs measured | 1 (§1.81) |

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
| 1. ESIR construction | **Done.** Construction is total (every construct lowers or throws by name), and the Rust backend consumes ESIR alone: expressions and statements are IR nodes (§1.12), as are the support contract, objective names, strategy, sample budget, guarantee, cost model, dimension bounds and type information. Exit condition met twice over: byte-identical output against the last AST-walking generator on five programs, and byte-identical output when compiling from the IR while the AST's declarations are emptied. Five golden snapshots pin it. |
| 1b. A second backend (§1.9's claim) | **Done, and small on purpose.** `src/codegen/c.mjs` emits C99 from `ir.module` alone — spaces, constraints, laws, profiles, functions (statements, calls, fixed-size arrays and records as value structs, `@derive Memo` wrapper caches, user `main`), `grid` searches with `all`/`one`/`pareto` and a limit — and refuses the rest by name through `BACKEND_SUPPORT.c` (`observe`/`fit`/`provide`; services left that list with §1.39, `scope` with §1.40, tasks, budgets, contracts and `subsample` on 2026-12-30, `certify` on 2026-12-31, `store`/`replay` with §1.23's C port, `race`/`par` with §1.36, and `admit`/`refuse` with §1.35). It is not a port of the Rust emitter: it is written against the same IR, which is what makes it evidence. `tests/backend_conformance.test.mjs` runs one table of obligations against every backend (record equality with the interpreter, refusal-by-name, two-run byte equality, the non-finite refusal), so a third backend joins by adding one descriptor to `src/codegen/backend.mjs` (the ARCHITECTURE-v1 §7 Backend interface: `emit`/`build`/`detect`/`supportKey`/`profiles`, consumed by the CLI and this kit) and one support record here, rather than by imitating the first. The sampling rule itself moved to `src/codegen/sampling.mjs` so the two backends cannot disagree about which points a resolution means — the class of bug this repository keeps finding. |
| 2. Status lattice | **Done** for printing, and done twice over for refusal-by-name. The refusals are derived from positive capability records (`BACKEND_SUPPORT.lowersKinds`/`inertKinds`/`unreachedKinds`/`expressionKinds`/`structuralKinds`/`refusedKinds`), not a private negative list: a kind with no recorded disposition is **fail-closed-refused** with a default sentence and fails `tests/support_matrix.test.mjs` until classified. Membership in `GRAMMAR_KINDS.expressions` or `.structural` is not itself a pass; synthetic future expression and structural kinds prove that both the walk and matrix stay unclassified until each backend records a decision. The probation rule reads the S1 status lattice entry: a backend does not emit a declaration whose status is `registered` (inert kinds exempt — registering intent is their declared role). `docs/SUPPORT-MATRIX.md` is generated from `GRAMMAR_KINDS` + the records, and CI asserts the committed file equals the regeneration (M0 slice c). The dead-key test found two rows that had never fired: `Derive` (a `@derive` is a declaration property, never a node kind) and the capitalized `Race`/`Par` keys — the parser produces lowercase kinds, so a checker-admitted race/par statement crashed IR construction ("no mapping for statement kind 'race'") instead of being refused by name. Both fixed: the IR maps race/par (`src/esir-expr.mjs` — the IR describes the whole language), both backends refuse them by name, and the reference interpreter now executes what it admits (`evalStmt` gained the lowercase cases; `runRace`/`runPar` existed all along). |
| 3. Evidence classification | **Done** for constraints and searches (classification, strategy, guarantee, provenance, both engines, compared by the differential suite). Independent-reference measurement does not exist, so no `independent_reference` class is emitted. |
| 4. Cost-model typing (C-3) | **Done** syntactically and in evidence, including measured provenance: a calibrated declaration must carry `measured_on`/`method`/`samples`/`uncertainty` (`ES0408`), and the four fields travel in ESIR, the interpreter's `cost_model` and native evidence (`tests/cost_calibration.test.mjs`). The flagship's `work_model` is calibrated against measured wall time (`calibration: "affine-held-out"` with provenance) from `bench/orbital_calibration.mjs`, a benchmark-local affine timing calibration with held-out evidence; no canonical objective is calibrated against energy, and the label travels with its machine/method provenance rather than implying a portable time model. The Crucible (`bench/crucible_orbital.mjs --out <file>`) writes machine-readable JSON with T/B/V/P reported as separate dimensions and M/E explicitly `null` (not measured by that driver; RSS comes from `eigenstate measure`). |
| 5. Search interface (S-1..S-3) | **Partial, and for the first time not only over samples.** Strategy and guarantee are named, derived from the strategy, and reported by both engines; three strategies exist (`grid`, `subsample k`, `certify tol [budget]`). `subsample` decodes positions instead of materialising them (O(k) memory; 17^8 configurations sampled in milliseconds by both engines, §1.7b). `certify` is interval branch and bound: it reports a *proven* gap over the whole space, or an honest `certified_gap` when its budget runs out (§1.13), and **both engines now run it and prove the same bound** — the emitted Rust carries its own interval arithmetic, heap and stopping rule, and `tests/certified_parity.test.mjs` compares the certificates exactly. `exp`/`log`/`sin`/`cos` are enclosed in both engines through the embedded V8 fdlibm scalar translation and the same outward-rounding rules (§1.13). Constraints now *narrow* boxes as well as prune them in both engines: forward box consistency is reported as `narrowed`, and the supported arithmetic HC4-style inverse pass is reported as `revised` (§1.13). `floor`/`ceil` enclosures and any gradient-based strategy remain absent. |
| 6. Differential testing | **Done** across the generated program shapes (arithmetic, control flow, records, strings, recursion, dimensions, units, memoized chains, searches, explicit strategies, enum searches, effects, refusals, fixed arrays, stores (compared across all three engines by `tests/persistence.test.mjs`, including the log file's bytes), arrays of records, arrays of strings, nested arrays, record/string copies, and — with §1.35 — admissions and refusals compared for agreement rather than for a refusal): byte-identical stdout for non-search programs, hit/miss parity for memo, complete evidence records for searches, verbatim checker messages for refusals, and a named refusal for the constructs no backend lowers. Not yet generated: `contract`-annotated functions. `requires`-gated programs are generated as of §1.39 — the `service` shape carries a gated service called from a `requires [net]` body — `race`/`par` joined with §1.36 as the `concurrency` shape, `service` with §1.39, and a scope body with §1.40 as the `scope` shape. |

Also still absent, listed so it is not forgotten: *candidate* lineage in ESIR's
sense — parent candidate, transformation history, promotion state inside the
ESIR evidence record, which now carries declaration lineage (§1.15). The
offline journal in `docs/PROMOTION-v0.1.md` is separate and does not change that
boundary; a *complete* prover
(§1.22 discharges contract postconditions and law invariants over branched
arithmetic bodies and declared boxes, analysing each `if` path with interval
refinement, and refuses the rest by name — loops, calls, arrays and the rest
of the builtin surface are not analysed, and nothing is machine-checked), capability grants, attenuation or revocation
(§1.11), candidate lineage/promotion inside ESIR (§1.15 builds *declaration*
lineage only; the offline journal is separate), and the rest of the
certified-search subset — `certify` runs in the emitted
backend as well (§1.13), including `exp`/`log`/`sin`/`cos`; the remaining
asymmetries are the explicitly refused dimensions, objectives, calls and
builtins listed above, not a missing transcendental enclosure. Effect sets are
now derived per transform *and* per scope body and measured against the engine
(§1.24), the corpus performs all ten — gated, so it cannot silently stop
(§1.37) — and a signature can declare its effect set (`! {…}`, §1.38), which
both backends erase after the checker has held the body to it. Three of the ten
(`observe`, `fit`, `provide`) remain record-only: the interpreter executes them,
records the effect, and no compiled backend does either.

The generator now covers every shape in the table above, including stores: with
both engines keeping the same chain, a store program is compared for *agreement*
(the head digest one engine prints must be the other's) rather than for the
asymmetric refusal it used to be, and `race`/`par` followed with §1.36 as the
`concurrency` shape. What it still does not generate is `contract`-annotated
functions and `requires`-gated programs — covered by checker, runtime and ESIR
tests instead.

## 4. Reproducing

```bash
npm test                                  # 953 tests, native parity included
node tests/differential.test.mjs --fuzz 200    # 0 divergences, every shape
node bench/crucible_orbital.mjs                # PASS, memo parity
npm run measure:constraint-reuse -- --out /tmp/constraint-reuse.json  # per-workload node A/B
npm run measure:node-memo -- --out /tmp/node-memo.json              # subexpression memo A/B, corpus-wide
npm run measure:certify-cost                                        # what a tolerance buys, and what it costs (§1.62)
npm run measure:split-rule                                          # the axis rule, measured (§1.66)
npm run hunt                                                        # the nineteen bug hunts, with their seed counts (§1.72, §1.75, §1.79, §1.82)
npm run calibrate:orbital -- --runs 9 --out /tmp/orbital-calibration.json
node tests/codegen_snapshot.test.mjs            # 2 assertions, 41 golden files
node bin/eigenstate.mjs esir examples/orbital_design.es
node bin/eigenstate.mjs support-matrix > docs/SUPPORT-MATRIX.md   # regenerate; CI asserts equality
node bin/eigenstate.mjs esir --effects            # the F6 classification table (no program needed)
node bench/effects_sweep.mjs                      # executed effects ⊆ derived closures, and every effect exercised (§1.37)
node bin/eigenstate.mjs compile --support examples/orbital_design.es
node bin/eigenstate.mjs check examples/orbital_design.es
```

`compile --support` is the one-command answer to "would this compile, and what
would be refused?" — it needs no Rust toolchain, because the answer is in the IR.
`tests/codegen_snapshot.test.mjs --update` regenerates the golden files after a
deliberate codegen change.

Measured on this machine at the time of writing: **953/953 tests**, 200 fuzz
seeds with no divergence, Crucible PASS with `RESULT PARITY` and
`MEMO PARITY`. The certified-search suites also require sampled feasible-point
preservation under inverse propagation and exact interpreter/native certificate
parity. Those numbers are what this document claims; nothing here claims a
speedup.
