---
name: eigenstate
description: Work in the Eigenstate language and repository (.es, a design-space language with dimensional types, evidence-carrying searches and a Rust native backend). Use when reading or writing .es programs, changing the Eigenstate compiler/checker/IR/backends, or answering questions about what Eigenstate guarantees and what it refuses.
---

# Eigenstate

Eigenstate is a computational substrate in which **a program is a checked
semantics plus a search over realizations that preserve it**, and every result
carries the lineage and the guarantee under which it was produced. You declare
a space, constraints, a profile and an objective; the engine searches and
returns admissible configurations with evidence.

Read this file first. It exists so you do not have to read three normative
documents before your first command. When this file and a normative document
disagree, the document wins and this file is a bug.

- Syntax/semantics: `docs/SYNTAX-v0.2.md`
- IR and status/evidence: `docs/ESIR-v0.2.md`
- Diagnostics codes: `docs/DIAGNOSTICS.md`
- Direction of the language (proposal, not current behaviour): `docs/ARCHITECTURE-v1.md`

## First three commands

```sh
node bin/eigenstate.mjs doctor                 # environment + exact capability matrix
node bin/eigenstate.mjs guide start           # offline topics, no network
node bin/eigenstate.mjs check examples/orbital_design.es --json
```

`doctor --json` is the machine-readable answer to "what can this checkout do?"
It reports whether rustc is available (system or the `@rustbin` toolchain
installed by `npm ci`), what the native backend lowers, what it refuses by
name, and the test loops.

## The loop

```sh
node bin/eigenstate.mjs check  <file.es> --json     # parse, types, dimensions, authority
node bin/eigenstate.mjs esir   <file.es>            # meaning: transforms, deps, obligations, statuses
node bin/eigenstate.mjs solve  <file.es>            # run the searches, print evidence
node bin/eigenstate.mjs compile <file.es> --support # would the native backend lower it? (no rustc needed)
node bin/eigenstate.mjs compile <file.es> --out /tmp/app && /tmp/app
node bin/eigenstate.mjs lineage <file.es>           # digests + dependency closure
```

Verification:

```sh
npm run test:fast   # checker, units, lineage, IR, certified search, mixer, cost, agent CLI
npm test            # everything, including native parity (~45 s, needs rustc)
node bench/crucible_orbital.mjs   # interpreter vs native vs hand-written Rust: result + memo parity
```

Before you say a change is done, `npm test` must pass. If you changed codegen
on purpose, regenerate goldens with `node tests/codegen_snapshot.test.mjs --update`
and read the diff; never update goldens to make a failure disappear.

## Machine interface: `check --json`

```json
{
  "tool": "eigenstate", "version": "0.2.0", "esir": "0.2.0",
  "file": "x.es", "ok": false, "exit": 1,
  "diagnostics": [
    { "severity": "error", "code": "ES0303", "category": "dimensions",
      "message": "operator '+': cannot combine real<km> and real<m> — …",
      "fix": "let b_in_km: real<km> = b", "line": 22, "declaration": "main" }
  ],
  "warnings": [],
  "declarations": [{ "kind": "Fn", "name": "main", "status": "unchecked", "line": 19 }],
  "obligations": { "unchecked": 2, "runtime_checked": 1 },
  "native": { "backend": "native", "lowers": true, "refused": [], "lowered": [], "inert": [] },
  "summary": { "declarations": 1, "transforms": 1, "dependencies": 0 }
}
```

Exit code is `0` on success and `1` on any error, including a parse error
(which is reported as `ES0100` in the same shape, never as prose alone).

Codes in one line: `ES0100` parse · `ES0201–0205` names/shape · `ES0301` types ·
`ES0302–0305` dimensions/units · `ES0306` arrays (length, element, index,
iteration) · `ES0401–0402` design space · `ES0501` purity · `ES0502` authority ·
`ES0601` no engine executes it · `ES0701` reserved name · `ES0900` other. `line` is the enclosing declaration or statement.

## Language quick reference

```text
record OrbitState { x: real<km>, y: real<km>, vx: real<km/s>, vy: real<km/s> }

space orbital {
    solver: enum { analytic, rk4 }
    steps: int in [100, 4000]
    scale: real in [0.5, 4.0]
    flag: bool
}

profile workstation {
    energy_bound: real = 0.000000001
    agreement_bound_km: real<km> = 0.001
}

constraint energy_fidelity {
    energy_drift_relative(cfg.solver, cfg.steps) <= profile.energy_bound
}

cost work_model {
    unit: "newton_iteration_equivalent"
    calibration: "none"
}

eigenstate {
    space orbital
    profile workstation
    subject to [energy_fidelity]
    cost work_model
    minimize work(cfg.solver, cfg.steps) as work
    mode one                  // all | one | pareto
    strategy certify 0.00001  // grid (default) | subsample 64 | certify <tol>
    limit 1
    evidence full
}

@derive Memo
fn kepler_solve(a: real<km>, e: real, mu: real<km^3/s^2>, t: real<s>) -> KeplerResult { … }

capability net { connect(url) }
service db requires [net] { fn get(k: int) -> int { return k } }
fn audited(k: int) requires [net] -> int { return k * 2 }
```

Statements: `let` (optionally annotated) · assignment · element assignment
`a[i] = e` · `if`/`else` · `while` · `for x in lo..hi` (inclusive) · `return` ·
`print` · expression statements.
Builtins: `abs min max floor ceil round sqrt pow sin cos exp log print`
(interpreter-only: `len push`). `PI` is built in.

**Contracts** name the function they constrain, and both engines check them —
`requires` at every call, `ensures` on every value returned:

```
contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
```

The clauses are typed against the function (`result` is bound in `ensures`),
one contract per function (`ES0205`), and a contract with no target, an unknown
target, a mismatched parameter list, no clause, or `ensures` on a void function
is `ES0405`. A false clause stops the run with one shared sentence in both
engines. Nothing is proved: the IR carries `precondition`/`postcondition` and an
open `proof`.

**Laws** are named predicates both engines evaluate for every configuration a
search visits. A search that names one only returns configurations where it
holds:

```
law payload_envelope { invariant { cfg.payload <= 60.0 - 0.1 * (cfg.altitude - 200.0) } }
eigenstate { space envelope subject to [payload_envelope] maximize cfg.altitude mode one }
```

The invariant is a boolean over `cfg` (and the search's profile fields). A law
no search names is refused (`ES0404`), an equation form (`energy = mu tolerance
1e-9`) and a two-state `invariant over (s, s2)` form are refused (`ES0404`), and
a law shares its name namespace with constraints (`ES0205`). Nothing is proved:
the IR carries `law_invariant` (`runtime_checked`, both engines) and `proof`
(`registered`, no discharger).

**Budgets** bound how many configurations a program evaluates, counted across
all its searches by both engines:

```
budget work = 64
```

A limit of N evaluates exactly N configurations; the next one stops the run
with `budget 'work': configuration limit 64 reached (the program would evaluate
configuration 65)` — the same sentence in the interpreter and the binary. The
limit must be a positive integer literal, the program must declare a search for
it to bound, and `certify` cannot be combined with a budget (it evaluates boxes,
not configurations) — all three are `ES0403`.

**Quantities** name a dimension once and declare checked constants of it:

```
quantity delta_v {
    dimension speed: km/s
    escape = 11.2 km/s
}
fn burn(dv: real<delta_v>) -> real<s> { … }
```

`real<delta_v>` means `real<km/s>` (same dimension and unit), a fact is a
constant folded at check time (so both engines see the same number), and a
fact of the wrong dimension, without a unit, or with a non-literal value is
refused at the declaration (`ES0307`, or `ES0302` for the dimension). A
quantity is a type, not a value; the checker reports it `statically_checked`,
not `registered`.

**Arrays** are fixed-size and value-typed: `[T; N]` with a literal length,
element type `int`/`real`/`bool`/enum, literal `[a, b, c]`, read `xs[i]`, write
`xs[i] = v`. An index is an `int`; constant out-of-range indices are refused at
check time and dynamic ones panic with the same sentence in both engines. An
array copies on assignment, argument passing and return — a callee never
changes the caller's array. Mixed units inside a literal are converted only
when the declaration names the element unit:

```
let dv: [real<km/s>; 3] = [0.62 km/s, 0.58 km/s, 0.0 km/s]
dv[2] = 0.35 km/s
print dv[1]
```

**Not in the language:** printing an array (print elements in a loop),
`for x in array` (use `for i in 0..N-1`), `len`, `push`, dynamic or jagged
arrays, generics, modules, a standard library, native concurrency
(`race`/`par` are interpreter-only), and enforcement of `store` and `scope`
(`quantity`, `budget`, `law` and `contract` are enforced; a law and a contract
are checked, never proved). Do not try to work around this with
syntax; the checker will refuse it and the native backend refuses more (see
below).

## Units

`real<km>` and `real<m>` are both dimension `L` and are never silently
interchanged. Where a type declares a unit (a `let` annotation, an argument, a
return, a record field, a space bound, either side of a comparison), the
checker inserts **one multiplication by a compile-time constant** (a `Convert`
node) that both engines execute. In `+` and `-` there is no declared unit, so
the program is refused with the fix in the message:

```
cannot combine real<km> and real<m> — same dimension, different units;
convert one of them first, e.g. 'let b_in_km: real<km> = b'
```

Offset units (`degC`) do not exist; there is no conversion function to call.

## Strategies and guarantees (never overclaim)

| Strategy | Guarantee reported |
|---|---|
| `grid` (default) | `optimal_over_sampled_points` |
| `subsample k` | `best_of_k_sampled_points`, without materialising the space |
| `certify <tol> [budget]` | `certified_optimal_within_tolerance`, or an honest `certified_gap` |

An unknown `--flag` is refused by name with the available list (and a suggestion
within two edits), exit status 2 — never ignored (`docs/ESIR-v0.2.md` §1.67). The
same goes for a flag the chosen command does not read: `check f.es --profile lto`
exits 2 with `unknown option for 'check': --profile (used by: measure, compile)`
rather than running with the option dropped (§1.71). Numeric options must be what
their name says — `--resolution 1.5` is refused, not truncated to 1 (§1.70).

Under `--json`, every refusal is one document on stdout with `ok: false` and an
`exit` equal to the process status: either the `check` payload (`diagnostics`)
for a program that fails to read, parse or check, or `error: {category, message}`
for a usage refusal (§1.69). A caller never has to parse a human sentence out of
stderr to find out what went wrong. A *runtime* failure is a record too: a
search that cannot be evaluated prints `ok: false` with its `errors`, and a
`solve` where one search failed keeps the ones that answered (§1.74).

`lineage --json` answers the same question the text report does: each search
carries the `key` its result is cached under and the `digests` folded into it,
and that key is the one `run --cache` stores under (§1.73). Success shapes of
`run --json` and `solve --json` (a report, an array) are frozen on purpose —
retained realizations compare their stdout digests.

Two limits worth knowing before blaming your program: a source that nests deeper
than the checker can follow answers `ES0110` (category `resource`, measured at
975 summed terms checking and 1000 not) rather than a traceback (§1.77), and a
candidate artifact that is not a JSON object is refused by name instead of being
dereferenced (§1.76). `guide diagnostics` lists every code, generated from
`src/diagnostics.mjs` rather than typed out again (§1.78).

`certify` is interval branch and bound over the whole space, and **all three
engines run it**: the generated Rust and C carry their own outward-rounded
intervals, box splitting, heap and stopping rule, and
`tests/certified_parity.test.mjs` / `tests/certify_c.test.mjs` compare the
certificates field by field. Enclosures cover `+ - * / sqrt pow exp log sin cos`;
`floor ceil` are not enclosable (a step function's interval image is the whole
line). The emitted backend refuses a certified search over a discrete dimension,
with a second objective, or over a builtin outside that set, naming the reason —
`compile --support` answers before a toolchain is involved. `subject to`
constraints are carried by C too (docs/ESIR-v0.2.md §1.43): the same HC4 inverse
propagation over a node table both compiled backends share, then the same
six-round bisection, so a constrained search walks the same boxes — which makes
`examples/certified_beam.es` a three-engine certificate. The certificate's
`narrowing` list states which pass each constraint is eligible for
(`inverse_rules` or `bisection_only`, ESIR §1.48); the inverse subset is small, and
a constraint outside it shows up in `narrowed`, never in `revised`. A profile read
is folded to the constant it holds (§1.50), so writing a constraint in terms of
the profile costs nothing in accuracy: the certificate is the one the literal
would carry (1.19x the boxes, measured after §1.55).

What `gap` means, and what it took to mean it (§1.55): the search prunes a box
only when *nothing* inside it can beat the incumbent, and the tolerance is only
the stopping rule — so `gap` bounds the whole space, not the boxes the search
happened to keep. `certified_optimal` therefore normally carries a small positive
gap; `gap: 0` means the queue emptied. Before §1.55 all three engines pruned on the
box's *worst* score, which discarded exactly the boxes that were entirely better
than the incumbent: `min 2a+3b s.t. ab >= 0.15` returned 1.9 (the corner) and
called it optimal, and no parity suite could see it because all three engines
agreed. `tests/known_optima.test.mjs` now checks closed forms in all three, and
40 random linear programs against vertex enumeration (8 of 60 were certified
wrong on the pre-§1.55 tree — §1.56).

## What a compiled backend refuses (by name, never silently)

**`observe`, `fit`, `provide`** — the three intent statements, and the whole
list. Everything else this grammar has lowers in both compiled backends:
`admit`/`refuse` (one bit each, the interpreter's), `replay` and `store`
(the same chain, byte for byte), `race`/`par` (source order, stopping where the
interpreter stops), `service` (one emitted function per method, behind the
checker's capability gate), `scope` (one emitted function per body, called before
`main`), arrays and indexing, `print`/`len`/`for x in xs`, `layout` (both AoS and
SoA decoders, plus the runtime witness), and all three search strategies.

`capability` and `cost` are accepted and **inert** in both engines — declared
intent, `registered` status. `quantity` is checked as a declaration and inert for
codegen (a fact is a literal before lowering). `budget` lowers to a counter in
the search loop, `law` to a constraint of the searches that name it, `contract`
to a check around the function it names; all three are `runtime_checked` (a
quantity is `statically_checked`). A `scope` is `statically_checked`: its grant
narrows what its body may call (`ES0502`, naming the scope), and a scope with no
`capability` clause holds nothing.

Inside a `certify` search the C backend now refuses **nothing** the native
backend does not: the transcendentals have their enclosure rules (`docs/ESIR-v0.2.md`
§1.42), `subject to` has its narrowing (§1.43), and a profile read encloses a
point because a profile is a compile-time constant (§1.44). A discrete dimension,
a second objective or an undeclared profile is refused by the same walker, in the
same words, in both compiled backends (`certifyCBlockers` is gone).

Ask `compile <file> --support --json` before writing code that depends on a
construct; the answer comes from the IR and needs no Rust toolchain.

## Honesty rules (they are part of the codebase, not marketing)

- Never call a sampled result optimal; say which strategy and which guarantee.
- Never call a runtime observation a proof; constraints produce
  `constraint_results`.
- Never invent a calibrated cost model; `calibration: "none"` is the honest
  default and is printed in every report.
- Native parity is the invariant: same program → same numbers and same evidence
  JSON in interpreter and binary. A divergence is a bug, not a tolerance.
- Do not claim a speedup that was not measured on named hardware with a
  recorded method.

## Common failures → what to do

| Message (code) | Do this |
|---|---|
| `cannot combine real<km> and real<m> … (ES0303)` | annotate one side: `let b_in_km: real<km> = b` |
| `dimension mismatch — real<L> and real<L^3*T^-2> (ES0302)` | the arithmetic is wrong; units will not fix it |
| `requires capability 'net', which function 'f' does not hold (ES0502)` | add `requires [net]`, or widen the enclosing list |
| `search strategy 'certify' needs exactly one objective (ES0402)` | use `mode one`, or drop `certify` |
| `bounds of dimension 'x' must be compile-time constants (ES0401)` | use a literal or a declared constant |
| `no engine executes a scope block (ES0601)` | remove `scope`, run the body directly |
| `'eig_foo': identifiers beginning with 'eig_' are reserved (ES0701)` | rename |
| `may complete without returning real (ES0301)` | every path needs a `return` |
| `array length must be a positive integer literal (ES0306)` | write the length: `[int; 4]`, not `[int; n]` |
| `index 5 is out of bounds for [int; 4] … (ES0306)` | the length is part of the type; fix the bound or the index |
| `for loop iterates over [int; 4]; index it instead (ES0306)` | `for i in 0..3 { print xs[i] }` |
| `print: cannot print a value of type [int; 4] (ES0301)` | print elements in a loop; there is no array format contract |

## Working on this repository

- One change, one guarantee, one test that fails without it. The git history is
  a sequence of slices (units, capability gating, certify, lineage, ESIR
  expressions); follow that shape.
- The compiler is layered: `parser → checker → ESIR → backends`. A backend may
  read the IR only. `src/check.mjs` currently imports `solver.mjs` and
  `certify.mjs`, and `src/codegen/rust.mjs` imports `check.mjs` — those are
  known layering violations tracked in `docs/ARCHITECTURE-v1.md` §5; do not add
  new ones.
- The interpreter is the reference semantics. When interpreter and native
  disagree, the interpreter is the specification and `tests/differential.test.mjs`
  plus `tests/generator.mjs` are how you keep the agreement honest.
- Golden files: `tests/snapshots/` (codegen). Update only after a deliberate
  change, and read the diff.
- Update the document that owns the behaviour (`SYNTAX-v0.2.md`,
  `ESIR-v0.2.md`, `DIAGNOSTICS.md`) in the same change as the code.

## Reference

`reference.md` in this directory has a longer cheat sheet: full declaration
list, statement/expression grammar summary, evidence JSON shape, and the
`check --json` / `doctor --json` schemas.
