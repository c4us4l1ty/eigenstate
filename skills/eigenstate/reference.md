# Eigenstate reference sheet

Companion to `SKILL.md`. Normative sources: `docs/SYNTAX-v0.2.md`,
`docs/ESIR-v0.2.md`, `docs/DIAGNOSTICS.md`.

## Declarations

| Declaration | Executed by | Status reported by `check` |
|---|---|---|
| `space` | checker + both engines (sampling) | `statically_checked` |
| `constraint` | both engines, per configuration | `runtime_checked` |
| `eigenstate` (the search) | both engines | `runtime_checked` |
| `record` | checker, interpreter, native | `statically_checked` |
| `profile` | checker; constants read as `profile.<field>` | `statically_checked` |
| `cost` | recorded; printed in every report | `registered` |
| `fn` / `task` | checker + both engines | `statically_checked` |
| `service` | interpreter only (native refuses) | `runtime_checked` |
| `capability` | name is authority for `requires`; grants recorded, not enforced | `registered` |
| `quantity` | checked dimension alias with checked constants; no code | `statically_checked` |
| `budget` | a configuration bound both engines count, one sentence when crossed | `runtime_checked` |
| `store` | a chained log both engines keep (`src/store.mjs`): FNV-1a over tagged records, one file, same sentences; `--store <dir>` for durability | `runtime_checked` |
| `law` | a named predicate both engines evaluate per configuration; `proof` is settled statically over the declared box when the analysis can, and `open` with a reason when it cannot | `runtime_checked` + `proof` (`statically_checked` or `registered`) |
| `contract` | requires/ensures on one named function, checked at every call and return | `runtime_checked` + open `proof` |
| `store` | parsed and recorded; nothing executes it | `registered` |
| `scope` | **refused at check time** | — |
| `@derive Memo` | purity-checked; memoizes in both engines | — |

## Statements and expressions

```
stmt  := let [x[: T]] = e | x = e | if e {…} [else {…}] | while e {…}
       | for x in lo..hi {…} | return [e] | print e | e
       | admit x = e "why" unit | refuse x = e "why" | observe x { k: v }
       | fit x from [f…] | replay s | provide s | race {…} | par {…}
expr  := number [unit] | string | true | false | ident | ident.field
       | Record { f: e, … } | f(args) | unary -/! | a op b (|| && == !=
         < > <= >= + - * / %)
```

`PI` is a builtin constant. Numeric builtins: `abs min max floor ceil round
sqrt pow sin cos exp log print`. Interpreter-only: `len push`.

## Search semantics

- The space is a product of dimensions: `enum { … }`, `int in [lo, hi]`,
  `real in [lo, hi]`, `bool`.
- `int`/`real`/`bool` enumerations use the declared `--resolution` (default 16,
  i.e. 17 samples inclusive). Both engines use the same rule and order.
- `mode one` returns the best admissible point; `mode pareto` returns the
  non-dominated front and needs two or more objectives; `mode all` returns
  every admissible point up to `limit`.
- A sampled search does not build the space it samples: positions are decoded.
- Non-finite objective (NaN, ±Infinity) is refused, not ranked.
- `certify` reports `certified_optimal_within_tolerance` or `certified_gap`
  with the boxes/splits/evaluations it spent.

## Evidence record (native binary, one JSON line per search)

```json
{"space":"orbital","profile":"workstation","mode":"one","resolution":16,
 "total":34,"considered":34,"admissible":33,"returned":1,
 "strategy":"grid","guarantee":"optimal_over_sampled_points","sample":null,
 "cost_model":{"name":"work_model","unit":"newton_iteration_equivalent",
               "calibration":"none"},
 "provenance":{"backend":"native","esir":"0.2.0","resolution":16,
               "profile":"workstation","source":"examples/orbital_design.es"},
 "lineage":{"key":"7a36d445…","self":"Eigenstate:#22","decl":"75b3bd1b…",
            "resolution":16,"tool":{"version":"0.2.0","esir":"v0.2.0","lineage":1},
            "closure":[{"decl":"Constraint:energy_fidelity","digest":"cbce79f8…"},"…"]},
 "eigenstates":[{"config":{"solver":"analytic","steps":100},
                 "objective":5.0,"objectives":{"work":5.0},
                 "constraint_results":[{"constraint":"energy_fidelity",
                   "checks":[{"check":"…","satisfied":true}],"allSatisfied":true,
                   "evidenceKind":"runtime_check"}],
                 "classification":{"energy_fidelity":"runtime_check"}}]}
```

The interpreter emits the same shape (plus memo counters and, for `certify`,
the proof). `tests/differential.test.mjs` compares the whole record, `lineage`
included. `lineage.key` is the digest `solve --cache` stores the result under, so
the record says which digest it is keyed by and every declaration that digest
folds in — what the result is a function of, not just where it came from.

## Lineage and cache

- Every declaration gets a content digest; a search's key is the digest of its
  whole dependency closure (declarations reached + resolution + tool identity).
- A run's record carries that closure under `lineage` (both engines), so you can
  read what a result is a function of without `eigenstate lineage`.
- `solve --cache <dir>` reuses a stored result **only** on exact key equality;
  otherwise it names what changed (`profile workstation changed`,
  `resolution changed (16 → 8)`). A cache entry that will not parse is an
  error, not a silent recompute.

## `eigenstate check --json` (schema summary)

`{tool, version, esir, file, ok, exit, diagnostics[], warnings[],
 declarations[{kind,name,status,line}], obligations{status:count},
 native{backend,lowers,refused[],lowered[],inert[]}|null,
 summary{declarations,transforms,dependencies}}`

Diagnostic: `{severity, code, category, message, fix|null, line|null,
declaration|null}`.

## `eigenstate doctor --json`

`{tool, version, node, platform, interpreter, esir, toolchain|null,
 native{available,backend,lowers[],inert[],refuses[]},
 loops{check,solve,compile,fast,full}, examples[]}`

## `eigenstate guide`

Topics: `start`, `workflow`, `syntax`, `types`, `units`, `space`, `strategies`,
`capabilities`, `memo`, `native`, `diagnostics`, `claims`. Same text as
`src/guide.mjs`; `--json` returns `{name,title,body}`.

## Repository map

```
bin/eigenstate.mjs      CLI: run check solve compile esir lineage doctor guide
src/lexer.mjs           tokens (+ line numbers)
src/parser.mjs          recursive descent -> AST (+ line per decl/stmt/primary)
src/check.mjs           types, dimensions, names, authority, search validity
src/diagnostics.mjs     stable codes, fix extraction, machine records
src/guide.mjs           offline topics for humans and agents
src/esir.mjs            the IR: transforms, deps, effects, obligations, status
src/esir-expr.mjs       normalized expression/statement IR the backend reads
src/runtime.mjs         interpreter: semantics, services, effects, printing
src/program.mjs         orchestration: main + searches + report
src/solver.mjs          grid/subsample search, Pareto, evidence
src/certify.mjs         interval branch and bound (certify strategy)
src/interval.mjs        outward-rounded interval arithmetic
src/units.mjs           dimensions and unit scale table
src/lineage.mjs         content digests, dependency closure, search keys
src/cache.mjs           exact-key result reuse with named invalidation
src/thermo.mjs          Landauer accounting (k_B T ln 2 per erased bit)
src/codegen/rust.mjs    checked IR -> Rust source
src/codegen/native.mjs  rustc driver (system, else @rustbin)
legacy/orbit-lab/       frozen v0.1 Rust crate and its historical .es corpus
tests/                  node:test suites; generator.mjs fuzzes program shapes
bench/crucible_orbital.mjs  interpreter vs native vs hand-written Rust
```

## Test map

| Suite | What it pins |
|---|---|
| `eigenstate.test.mjs` | interpreter, effects, services, memo, printing |
| `checker.test.mjs` | types, dimensions, names, authority |
| `arrays.test.mjs` | `[T; N]` surface, refusals, IR nodes, value semantics, parity |
| `units.test.mjs` | conversions, refusals, parity of converted values |
| `lineage.test.mjs` | digests, closure, exact cache reuse and named misses |
| `esir.test.mjs`, `esir_expr.test.mjs` | IR totality, statuses, backend contract |
| `certified_search.test.mjs` | branch and bound, gaps, refusals |
| `native_parity.test.mjs` | interpreter vs compiled binary |
| `codegen_snapshot.test.mjs` | golden Rust output (5 snapshots) |
| `differential.test.mjs` | 14 generated shapes + `--fuzz N` seeds |
| `agent_cli.test.mjs` | `--json` schemas, codes, doctor, guide, exit codes |

## Versioning

`.es` is reserved for the general v0.2 language under canonical `examples/`
and `tests/fixtures/`; the line-oriented v0.1 orbit-lab corpus is frozen under
`legacy/orbit-lab/` with its Rust crate. Prefer `.eigenstate` for files
distributed outside a controlled workspace. See `docs/ROADMAP.md` M8.
