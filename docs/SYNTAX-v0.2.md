# Eigenstate syntax and semantics v0.2 (general language)

**Status:** normative for the Node.js implementation in `src/*.mjs`, the
checker in `src/check.mjs`, and the Rust native backend in
`src/codegen/`. The line-oriented v0.1 orbit-lab dialect was removed in the
2026-12-30 cleanup (preserved in git history); it is not part of this
language. The canonical `examples/` and `tests/fixtures/` directories
contain only v0.2 programs; `.es` is reserved for this grammar in this
project-scoped checkout. The v0.2 CLI refuses a v0.1 file by name with a
diagnostic pointing at this grammar. See ARCHITECTURE-v1 §15 for the planned
`.eigenstate` suffix for files distributed outside a controlled workspace.

This document records what v0.2 actually accepts, what the checker
guarantees, what the native backend lowers, and where the engines differ.
Anything not listed here is not claimed.

## 1. Language summary

A v0.2 program is a sequence of declarations:

- `space`, `constraint`, `eigenstate` — the design-space core;
- `record` — a named product type with typed fields;
- `fn` / `task` — functions (both lower to plain sequential functions in every
  compiled backend; `task` carries no concurrency semantics, and is a
  declaration form rather than a different execution model — ESIR-v0.2 §1.30);
- `service` — a named table of methods, callable in the interpreter as
  `svc.method(args)` (see §4.6); the native backend refuses it by name;
- `quantity` — names one dimension and its canonical unit, and declares
  checked constants of it (§3, *Named quantities*); usable as `real<q>`;
- `budget` — a program-wide bound on configurations evaluated, counted by both
  engines with one sentence when crossed (§4.7);
- `law` — a named predicate both engines evaluate for every configuration of a
  search that names it (§4.8);
- `contract` — `requires`/`ensures` on one named function, checked at every
  call and return by both engines (§4.9);
- `store` — a chained log both engines keep, in the same file, with the same
  digest rule (§4.10);
- `capability` — registered, with one load-bearing part: its name is the
  authority a `requires` clause names (§4.6b), checked at every gated call
  site. Its grants are recorded and never enforced;
- `scope` — a body that runs with exactly the capabilities its grant names, so
  authority *narrows*: the checker refuses a gated call the grant does not cover
  and the interpreter builds the body's service registry from the same grant
  (§4.6b). Both native backends refuse the block by name;
- `@derive Name` prefix on a declaration (parsed and recorded; no code
  generation is attached to it yet).

Declarations: `fn`/`task` (with an optional `requires [...]` authority list and
an optional `! {…}` declared effect set, §4.14), `record`, `space`, `service`,
`scope`, `store`, `quantity`, `cost`, `budget`, `law`, `contract`, `capability`.

Statements: `let` (optionally annotated), assignment, `if`/`else`,
`while`, `for x in lo..hi` (inclusive range), `return`, `print`,
expression statements, plus `admit`/`refuse` (lowered in every engine, §4.11),
`replay` (lowered, §4.10), `race`/`par` (lowered, §4.12), and
`observe`/`fit`/`provide` (record-only: the interpreter executes and
records them, both compiled backends refuse them by name, §4.13).

String literals: double-quoted, with exactly these escapes: `\n` (newline), `\t` (tab), `\r` (carriage return), `\"` (a double quote), `\\` (a backslash), `\uXXXX` (a code point in four hex digits) and `\u{…}` (one to six hex digits, up to `U+10FFFF`). Any other escape is refused by name — writing a Windows path with `\p` is `ES0100` naming the escape, not the string with the backslash quietly missing — because a literal that is silently rewritten is the hardest kind of change to notice (docs/ESIR-v0.2.md §1.80). A literal may hold any character that is not a quote or a backslash, including non-ASCII text.

Expressions: numeric/string/bool literals, identifiers, field access,
record literals (§2), calls, unary `-`/`!`, and binary
`|| && == != < > <= >= + - * / %` with conventional precedence. `PI` is a
built-in dimensionless constant. Enum dimension variants (§3) are literals.

Built-in functions: `abs`, `min`, `max`, `floor`, `ceil`, `round`,
`sqrt`, `pow`, `sin`, `cos`, `exp`, `log`, `print` (checker + native),
and `len`, `push` (interpreter only).

`floor`, `ceil` and `round` return an **`int`**: the nearest integer, and for
`round` a tie goes toward `+inf` (`round(-0.5)` is `0`, `round(1.5)` is `2`).
An `int` is exact in ±(2^53 − 1) — the same range the checker refuses integer
literals outside — so a result past it, or a `NaN`, has no int value and the
program fails at that point with `builtin 'floor': the value is outside the int
range ±(2^53 - 1), so it has no int value` (one sentence for all three engines,
`src/int-range.mjs`; ESIR-v0.2 §1.31). `-0` is not an int: the result is `0`.

The same range bounds `int` arithmetic: `+`, `-` and `*` on `int` operands are
exact inside ±(2^53 − 1), and a result past it stops the program with
`int arithmetic: '+' produced a value outside the int range ±(2^53 - 1)`, in
every engine (ESIR-v0.2 §1.32). It is a runtime failure, not a compile error,
because the operands are values; `/` is a `real` operation and `%` cannot leave
the range. A `%` divisor of zero is a checker error when it is a literal
(`operator '%': divisor is zero`) and the failure `integer modulo by zero` when
it is a value — a sentence and exit 1 in every engine, not a panic and not a
signal.

`min` and `max` on `real`s are IEEE 754's `minimum`/`maximum` *numbers*: a NaN
argument makes the result `NaN` (in either position), and `-0` is below `+0`, so
`min(0.0, -0.0)` and `min(-0.0, 0.0)` are both `-0` and `max` of either is `0`
(ESIR-v0.2 §1.34). On `int` operands there is no NaN and no `-0`, and a mixed
call is widened to `real` by the checker.

The numeric builtins (`abs`/`min`/`max`/`floor`/`ceil`/`round`/`sqrt`/
`pow`/`sin`/`cos`/`exp`/`log`) **fail closed**: a *known* non-numeric
argument (string, bool, record, enum) is a checker error, and `min`/`max`
also refuse mismatched dimensions, `sqrt` refuses odd exponents, and the
transcendentals refuse dimensioned arguments. `min` and `max` are ordinary
callable builtins — `min` is not a reserved word (it was, by mistake, until
H0, which made the documented builtin unparseable while `max` worked).

## 2. Records (state abstraction, minimal form)

```text
record OrbitState { x: real<km>, y: real<km>, vx: real<km/s>, vy: real<km/s> }
...
return OrbitState { x: x, y: y, vx: vx, vy: vy }
```

- A record name must be declared before a literal of that type is used,
  and must start with an uppercase letter. These two rules keep a record
  literal unambiguous next to blocks.
- A literal must name every field exactly once; field expressions are
  checked against the declared field types.
- Record variables support field access (`s.x`), field assignment
  (`s.x = e`), parameters, and returns. In the native backend a record argument is cloned at the
  call site, preserving Eigenstate's value semantics (the caller's
  variable remains usable).

## 3. Types and dimensions

Base types: `int`, `real`, `bool`, `string`, record names, enum types
(named by the dimension that declares them, e.g. a dimension
`solver: enum { analytic, rk4 }` gives the type `solver`), fixed-size arrays
`[T; N]` (§3), and the `cfg` pseudo-type available inside
constraints/objectives.

### Dimensional annotation

`int` and `real` may carry a dimension: `real<km>`, `real<km/s>`,
`real<km^3/s^2>`, `real<km^2/s^2>`. A dimension is a vector of integer
exponents over base dimensions (written `M`, `L`, `T`, `Q`) derived from
unit names via `src/units.mjs` (`km`→L, `s`→T, `N`→M·L/T², …). Unknown
multi-letter unit names are checker errors.

Rules enforced by `src/check.mjs`:

- `+` and `-` require equal dimensions **and equal units** on both sides (see
  *Units and conversion* below; `real<km> + real<m>` is refused, not rescaled);
- `*` adds dimension vectors, `/` subtracts them, and always yields
  `real`;
- `%` requires `int` operands of equal dimension;
- `sqrt` requires every exponent to be even (fractional dimensions are
  refused rather than rounded);
- argument, assignment, `let`-annotation, record-field, and return
  positions must match the declared dimension exactly, and a differing *unit*
  in those positions is converted by a checker-inserted constant
  (the explicit `Convert` node, §3.1 below);
- a bare numeric literal is dimensionless but *adopts* the dimension (and,
  when integer-valued, the base) of the context expecting it — so
  `return 9800.0` satisfies `-> real<km>`, while a variable of type
  `real<s>`_values cannot_ be passed where `real<km>` is expected;
- a literal's *base* follows its spelling first: `1.0` and `1e21` are `real`
  even though their values are integral, and an integer literal too large
  for `i64` is `real` as well. (Typing by value made `1.0 * 1e21` emit
  `1i64 * 1e+21f64`, and made the engines print different digits for
  `-0.0`.)

### Numeric promotion

`int` promotes to `real` implicitly (the checker inserts an explicit
`Cast` node, visible to both engines); `real` never demotes to `int`
except for integer-valued literals in an `int` position. Division of two
ints is real division in both engines (`1/2 = 0.5`), not truncation.

### Fixed-size arrays

A fixed array is written `[T; N]`: an element type and a **length that is a
literal in the type**. It exists because the numeric kernels this language is
for are written over fixed-length vectors — a burn schedule, a coefficient
table, a sampled profile — and an agent needs a container whose size is visible
to the checker.

```
let dv: [real<km/s>; 3] = [0.62 km/s, 0.58 km/s, 0.0 km/s]
dv[2] = 0.35 km/s            // element write
print dv[1]                  // element read
```

An element is a value like any other, so a write can reach inside it::

```
record Sample { v: real, k: int }
let cs: [Sample; 2] = [Sample { v: 1.0, k: 1 }, Sample { v: 2.0, k: 2 }]
cs[1].v = 2.5                // a field of an element
cs[1].k = cs[0].k + 1        // the index and the value may read the array
let grid: [[int; 2]; 2] = [[1, 2], [3, 4]]
grid[0][1] = 7               // an element of a nested array
```

Rules, all enforced in `src/check.mjs`:

- **The length is part of the type.** `N` must be a positive integer literal
  (`[int; n]` is a parse error, `[int; 0]` and `[int; 1000001]` are `ES0306`).
  A literal whose length disagrees with its annotation is refused, and no
  literal may be empty: there is no "empty, fill later" array.
- **Element types are any value type the engines represent:** `int`, `real` (any
  dimension), `bool`, `string`, an enum variant, a record, or an array of one of
  those. Records, strings and nested arrays were refused until 2026-12-31 by a
  rule that said why (`clone semantics the native backend does not implement
  element-wise yet`) — the rule was true, and the backend learned to clone a
  non-`Copy` read rather than the language keeping a hole in its container
  (docs/ESIR-v0.2.md §1.16). An element type neither engine can store is still
  refused.
- **Elements unify the way scalars do.** All elements must share a dimension;
  `int` widens to `real` when the literal mixes the two (`[1, 2.5]` is
  `[real; 2]`, one `Cast` per integer element).
- **Units: the annotation decides, or the literal must agree.** If the
  declaration names the element unit — `let ds: [real<km>; 3] = [1 km, 1500 m,
  2 km]` — every element is converted to that unit, one `Convert` node per
  element that needs it, exactly as a scalar annotation does. With no
  annotation, elements spelled in different units of the same dimension are
  refused (`ES0306`, "mixes units"): picking one silently would be the same
  guess `real<km> + real<m>` refuses.
- **Indices are `int`, and every access is checked.** A constant index outside
  `0..N-1` is a compile-time error for both reads and writes. A computed index
  is checked at run time, in every engine: `index 5 is out of bounds for an
  array of length 2` on stderr, exit status 1 (one sentence, one owner,
  `src/array-bounds.mjs`; ESIR-v0.2 §1.33). It used to be a panic in Rust and an
  unchecked read past the struct in C.
- **An array is a value, not a reference.** Assignment, argument passing and
  `return` copy it, so a callee cannot change its caller's array — and that
  holds for an element that is itself a record, a string or another array (the
  interpreter copies at those three points; the native backend clones a read of a
  non-`Copy` place, which is what made aggregate element types possible).
- **Writes are statements.** A target is a name followed by any number of
  `.field` and `[index]` steps, and the value is written into the final place:
  `x = e`, `a[i] = e`, `r.f = e`, `cs[i].f = e`, `m[i][j] = e`. All indices are
  evaluated before the value, and before the write, so `a[i] = a[i] + 1` and
  `f(a, a[0])` mean what they read. There is no compound assignment, no slice,
  no `push`.
- **A write through a path is still a value write.** `r.f = e` writes into `r`;
  if `r` is a copy (a parameter, an assignment target, a returned value), the
  write stops at the copy.

**Reading a table: `len`, `for x in xs`, `print xs`.** The three absences this
section used to list (2026-12-31, docs/ESIR-v0.2.md §1.26):

```
let xs: [int; 3] = [1, 2, 3]
print xs                 // [1, 2, 3] — one text form, same digits in every engine
print len(xs)            // 3 — the length is in the type, so this is a constant
for v in xs { print v }  // one element per iteration, by value
```

- **`print` is a statement about text, so there is exactly one.** An array of
  scalars prints as `[a, b, c]`, each element written exactly as `print` writes
  that scalar: `[1, 2, 3]`, `[1.5, -0, 0.0000001]`, `[true, false]`,
  `[ab, c d]`, and an enum prints its variant. The path where a naive formatter
  diverges (`0.1 + 0.2`, `1e-7`, `1e21`, `1/3`, `-0`) is in the test corpus, in
  all three engines.
- **`len(xs)` is folded, not called.** The length is in the type, so the checker
  replaces it with that integer: every engine prints the same digits because
  they all print a literal, and a constraint that mentions `len` never has to
  teach the interval arithmetic a builtin. `len(s)` on a string stays a runtime
  call and counts **UTF-8 bytes** in every engine (`strlen` / `String::len`), so
  `len("héllo")` is 6 everywhere rather than 5 in the interpreter.
- **`for x in xs` binds a copy and walks a snapshot.** Each iteration binds one
  element by value, so a body that writes `x` (a field, a whole element) cannot
  reach the array; and the sequence is taken once, so a body that writes the
  array does not change the walk. Both were true of the emitted engines before
  they were true of the interpreter, which walked the live array — the tests hold
  the three engines to `1, 2, 3, 99`, not to whichever one is convenient.
- **An element is `int`, `real` (any dimension — the numbers print, the unit does
  not), `bool`, `string`, an enum, a record or an array.** Iterating an array of
  records is the supported way to read one; printing each row of a nested array
  is the supported way to read that.

**Printing a record: the same recursion** (2026-12-31, docs/ESIR-v0.2.md §1.27).

```
record P { x: int, y: real }
print P { y: 2.5, x: 1 }     // { x: 1, y: 2.5 } — declaration order, not the literal's
print [P { x: 1, y: 1.5 }]   // [{ x: 1, y: 1.5 }] — a record is an element like any other
```

- **A record prints `{ f: v, g: w }`**, its fields in **declaration order** —
  record literals are order-insensitive, so the order the text uses is the type's
  and cannot depend on how a literal happened to be spelled. Nested records,
  arrays of records and arrays of arrays are the same rule applied again; a record
  with no fields prints `{}`.
- **Every leaf goes through the scalar printer**, so there is no second number
  format: `-0`, `inf`, `NaN`, `1e-7`, `1e21` and `1/3` print inside a field
  exactly as they print on their own.
- **No type name, no quoting.** A record names no type in its text (a name only
  one engine could agree to print is the divergence the contract prevents), and a
  string prints its raw text, so `{ tag: a b }` is not quoted and not
  re-parseable. `print p.x` prints one field; `print p` prints the value.
- **Printing observes.** It is not a destruction site: a program's erasure
  accounting is identical with and without its `print` statements, in all three
  engines. The one thing `print` still refuses is a call that returns nothing.

Still deliberately absent: jagged or dynamically sized arrays (`[T; N]` keeps a
literal length; a length computed at run time would need a different container
and its own cost model) and `push` (a fixed-length array cannot grow). Each
refusal names the alternative.

One range note that is not an absence: integer literals are exact only up to
2^53, because the interpreter's `int` is an IEEE double and a compiled engine's
is `i64`. A literal beyond that is typed `real` (and prints the double it is, the
same digits everywhere), and binding one to an `int` is refused with the range
spelled out — `9223372036854775807` used to be typed `int`, printed
`9223372036854776000` by the interpreter and refused by rustc in the binary.

### Named quantities

A `quantity` names one dimension by naming a unit of it, and may declare
constants of that dimension:

```
quantity delta_v {
    dimension speed: km/s
    escape = 11.2 km/s        // a checked constant, not a variable
    leo = 7.8 km/s
}

fn burn_time(dv: real<delta_v>, a: real<m/s^2>) -> real<s> { return dv / a }
```

- **One dimension per quantity**, written as a unit spelling (`km/s`,
  `km^3/s^2`, `m*s^-1`). Zero or two dimensions is `ES0307`; a unit the table
  does not know is `ES0304`; a dimensionless spelling (`m/m`) is `ES0307`.
  There is no "dimension vector" syntax that could not be printed back to a
  reader, so the unit *is* the spelling.
- **`real<q>` is a type.** It resolves to the dimension and canonical unit the
  quantity declares, so it behaves exactly like `real<km/s>`: a value written in
  another unit of the same dimension converts in a declared position, a value of
  another dimension is `ES0302`, and arithmetic follows the unit rules.
- **Facts are constants.** Each fact is a literal with a unit whose dimension
  must equal the quantity's (`ES0302` otherwise); it is substituted where the
  name is used, so both engines see a number and neither can disagree about
  it. A derived expression (`escape = 2.0 * 5.6 km/s`) is refused — the unit of
  a compound expression is not something this declaration spells out — and a
  fact without a unit is refused.
- **Names never lie.** A quantity may not take a unit's name (`quantity km`),
  a record's name, or an enum dimension's name; a fact may not shadow a
  builtin, a function, or an enum variant; two facts may not share a name. A
  local variable may shadow a fact — the local wins, as it always did.
- **Status.** `check --json` reports the declaration as `statically_checked`
  and ESIR carries `module.quantities` (name, dimension, unit, facts) so the
  claim is indexed by the IR rather than by a comment.

A quantity is deliberately *not* a value (`print delta_v` is refused), carries
no tolerance, and adds no arithmetic: units already carry dimensions, and a
second mechanism for the same thing would be a second thing to trust.

### Units and conversion

A dimension says what a number *is*; a unit says what it is measured in.
`real<km>` and `real<m>` are both dimension `L`, and the language will not
quietly pretend they are the same number.

- **Declaring a unit.** `real<km>`, `real<km/s>`, `real<min>`, `real<km^3/s^2>`
  in types; `10 km`, `2 km/s`, `3 min` as literals. A unit suffix is read only
  when the token after the number is on the same line and names a known unit, so
  `let s = 0` followed by `s = s + 1` keeps parsing as two statements; and after
  a unit-suffixed literal a `/` or `*` followed by a known unit name continues
  the unit (`5.0 km / s` is `5 km/s`, `5 km / 2` is a division — the reader
  rewinds when what follows is not a unit). The one ambiguity this leaves is a
  variable named exactly like a unit (`s`, `m`, `g`, `N`) used immediately after
  a unit-suffixed literal: it is read as part of the unit. Give such a variable a
  different name. A literal's unit makes it `real`; `int<km>` is declarable but
  refuses any scaling conversion, since converting would truncate.
- **Conversion is explicit in the tree.** Where a value meets a declared unit
  with the same dimension and a different scale — `let`/assignment annotation,
  argument, return, record field, space bounds, and both sides of a comparison —
  the checker inserts one multiplication by a compile-time constant:
  `let b: real<m> = a` with `a: real<km>` becomes `b = a * 1000`. The interpreter,
  the compiled binary and the certified search all execute that same constant,
  so they cannot disagree about the result. `real<J>` and `real<N*m>` share a
  scale and insert nothing.
- **`+` and `-` do not convert.** Two values of the same dimension in different
  units are refused, with the fix in the message:
  `cannot combine real<km> and real<m> — same dimension, different units;
  convert one of them first, e.g. 'let b_in_km: real<km> = b'`. Exactly one
  unit normally survives a sum, so choosing one silently is a guess about what
  the author meant; write the conversion.
- **Unknown factors are refused.** A unit with no entry in the scale table
  (`L`, invented names) cannot be converted, and the message says so rather
  than assuming a factor of 1.
- **What is not built.** Offset units (`degC`), a conversion *function* to call
  explicitly, and any implicit rescaling anywhere. A derived unit whose spelling
  the flat grammar cannot express (`1/(kg*m/s^2)`) keeps its exact scale and
  loses only its printed spelling.

### Which constraint sees which `cfg`

A `constraint` body reads `cfg.<dim>`. The checker types `cfg` fields from
the union of all spaces (first declaration wins on conflict, with a
warning); the native backend additionally requires every field a
constraint reads to belong to the space being searched. An `eigenstate`
objective is checked against its own space's fields.

## 4. Design spaces: enumeration semantics

`enumerateSpace` (interpreter) and the generated samplers (native) are
defined to agree exactly:

- dimensions expand in declaration order, first dimension slowest;
- `bool` → `[false, true]`, written `b: bool` (no bounds; `in [false, true]`
  is accepted and ignored). Before H0b a bool dimension could not be declared
  at all: bare it did not parse, and with bounds the checker demanded numeric
  constants;
- `enum` → variants in declaration order;
- `layout` → exactly the two variants `aos` and `soa`, in declaration order;
  this is a realization dimension, not an ordinary numeric interval;
- `real` in `[lo, hi]` → `resolution + 1` evenly spaced values
  `lo + (hi-lo)·i/resolution`, endpoints included, computed in f64 in the
  same operation order in both engines;
- `int` in `[lo, hi]` → every integer when the count is at most
  `resolution`; otherwise `resolution + 1` evenly spaced integers
  (endpoints included, deduplicated, rounding half up via
  `floor(x + 0.5)`).

A `real`/`int` dimension may carry a unit: `x: real<km> in [0.5, 2.0]` means
0.5 km to 2.0 km, and both engines sample that interval. The unit is part of the
declared type, so expressions comparing `cfg.x` with a length in metres convert
explicitly (§3, *Units and conversion*) instead of being silently rescaled.

Bounds and search limits must be compile-time constants (folded by the
checker). The default resolution is 16; it is baked into compiled
binaries (`--resolution` at compile time) and recorded in each binary's
JSON output. Modes: `all` (enumeration order), `one` (best objective;
ties keep enumeration order — stable), `pareto` (the non-dominated front;
with a single objective it is exactly the set of tied optima — multi-objective
Pareto is specified in §4.2 and shipped, not a scalarization in disguise).
`limit` truncates after reduction, and modes never manufacture a winner: if
nothing is admissible the search returns nothing.

Constraints are executable checks over each configuration. Passing them
is *evidence for this run*, not a proof about the computation.

### Realization layouts

A space may declare a closed realization dimension:

```
space grid {
    x: int in [0, 2]
    layout: layout { aos, soa }
}
```

The checker accepts exactly `{ aos, soa }` (in either order) and refuses any
other variant or an empty layout. The interpreter enumerates the layout tag as
part of the configuration, so `cfg.layout` is observable and both engines have
the same search space. The native backend implements two representations rather
than treating the tag as decoration: SoA uses per-dimension sample vectors and
a backward decoder; AoS contains rows only for the configurations selected by
the strategy and is built by an independent forward decoder. A runtime witness
compares those rows with the SoA decoder at every evaluated index. Thus
`subsample` does not allocate the full AoS grid.

Both compiled backends lower it (docs/ESIR-v0.2.md §1.41). The C backend used
to refuse it by name rather than lower the tag as an enum; it now emits the same
two representations — a backward SoA decoder and an independent forward AoS
decoder — and the same runtime witness, over the positions the strategy actually
evaluates, so a `subsample` builds no more AoS rows than the k it drew. A
`certify` search still refuses a layout dimension in every engine: AoS/SoA is a
representation choice, not an interval-enclosure coordinate. See
`examples/layout_grid.es` and `tests/layout.test.mjs` for the parity and witness
evidence.

### 4.1 Memoized pure functions (`@derive Memo`)

A pure function may be annotated `@derive Memo`. Calls to it are cached by
canonical argument serialization (records serialize by sorted field name;
callers receive a clone, preserving value semantics). The cache is the
dependency-aware mechanism of §4.4 of the research direction, at
call-graph granularity: when a search evaluates several constraints and an
objective over the same configuration, a propagator shared by those checks
executes once per distinct argument instead of once per check.

Rules and evidence:

- **Purity is checked.** The checker builds the user-function call graph
  and refuses `@derive Memo` on any function that transitively calls
  `print`/`push`, uses `admit`/`refuse`/`observe`/`fit`/`replay`/
  `provide`/`race`/`par`/`scope`, or calls a service method. Unknown
  `@derive` names are warnings, ignored.
- **Deterministic accounting.** The interpreter dedups *in-flight* calls
  (the cache stores the pending evaluation), so concurrent objective
  scoring cannot duplicate a miss. Both engines therefore report identical
  per-function hit/miss counts, which the interpreter exposes as
  `report.memo` and compiled binaries print as a trailing
  `{"memo":{...}}` record (§7). Cache memory is unbounded within a run —
  entries are never evicted; long-running programs should treat memo sets
  as declared working sets.
- **Primitive key caveat.** Native keys use Rust `{:?}` formatting, so
  `0.0` and `-0.0` are distinct native keys while the interpreter merges
  them. Results are identical either way (both keys compute the same pure
  result); only hit/miss *counts* could differ for programs that pass
  signed zeros as memo arguments.

Worked evidence (orbital example, resolution 16, representative 2026-12-29
Crucible run): annotating the propagator stack (`final_state`, `rk4_state`,
`analytic_state`, `kepler_solve`, and the two drift functions) reduces
propagator executions from 117 (33 RK4 integrations + 84 Kepler solves) to 18
(17 + 1), with identical search results, and cuts interpreter time on this
machine from ≈4.83 s to ≈2.41 s. Calibrated against a no-memo variant of the
same source in `bench/crucible_orbital.mjs`; native wall time is
process-startup-bound at this scale, so the claim is execution counts, not
native speedup. Timings are run-dependent observations.

### 4.2 Profiles and multi-objective (Pareto) search

A search may run under a named **target profile** — a set of declared
constants that constraints and objectives read as `profile.<field>`:

```
profile phone { energy_bound: real = 0.0000001, agreement_bound_km: real<km> = 0.01 }
```

Profile fields must be finite compile-time constants (int/real/bool,
optionally dimensioned); a profile is a contract about the target, not a
computation. A field name must have the same type in every profile (and a
`cfg` field name the same type in every space): constraints are
type-checked once against the union of fields, so a conflicting name
would otherwise be typed by declaration order — accepted under one
profile/space and refused under another. The checker refuses the
conflict itself. The checker refuses a search that reads `profile.<field>`
without declaring a profile, or whose declared profile lacks the field.
The same search declared once can be evaluated under different profiles
by naming a different one (the flagship `examples/orbital_design.es`
carries `workstation` and `phone` profiles; its bounds were sized from
measured probe values, not assertions).

A search may also declare **multiple named objectives**:

```
minimize cfg.thickness / (cfg.conductivity * cfg.area) as resistance
minimize cfg.area as material
mode pareto
```

With more than one objective, `mode one` is a checker error — collapsing
incomparable criteria into a single winner would fabricate an ordering
the declaration does not contain. `mode pareto` returns the
non-dominated front: candidates no other admissible candidate is at
least as good on every objective (per that objective's direction) and
strictly better on one. Evidence carries the full named objective
vector per returned candidate (`values` in the interpreter report,
`objectives` in the native record); the legacy scalar `objective` field
is the first declared objective, kept for compatibility.

In both directions, if nothing is admissible the search returns nothing:
hard constraints are never silently weakened to manufacture a winner.

### 4.3 Cost models: what an objective counts, and whether it is calibrated

An objective is a **declared model**, not a measurement. A search may name one:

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

- `unit` names what the number counts (iterations, bytes moved, one
  "equivalent" operation); it is a string, not a dimensional quantity.
- `calibration` states the relationship to measured time or energy:
  `"none"` for an uncalibrated count, or a description of the measurement
  when one exists.
- A model whose `calibration` is not `"none"` is *calibrated*, and must then
  declare its provenance in the same block — `measured_on: "…"`,
  `method: "…"`, `samples: <positive integer>`, `uncertainty: <number >= 0>` —
  or the checker refuses it (`ES0408`). `calibration: "none"` carrying any of
  those fields is refused the same way. The four fields are recorded in the
  evidence (`cost_model` at search level, per objective in ESIR) beside the
  model they describe.
- `unit` and `calibration` are required and must be non-empty. A search that
  names a model which was never declared is a checker error.
- With no `cost` clause, every report carries
  `unit: "uncalibrated", calibration: "none"` — the absence of a model is
  stated, not implied.
- A cost model has no executable effect in either engine; it travels with the
  evidence (`cost_model` at search level, and per objective in ESIR).

The flagship example's `work_model` counts one unit per Newton iteration and
four per RK4 step and is labelled `calibration: "affine-held-out"`, carrying
its measurement provenance (`measured_on`/`method`/`samples`/`uncertainty`):
an affine wall-time calibration on a named machine/backend, checked on
disjoint held-out candidates; it is not an energy calibration. The Crucible reports
propagator counts and wall-clock times in separate sections — and, with
`--out <file>`, as separate T/B/V/P dimensions in a machine-readable JSON
results record, with M and E explicitly not measured by that driver; no
sentence in it claims that the count is a time.

### 4.4 Declaration status

`eigenstate check` prints a status for every declaration, and
`eigenstate esir` prints the whole semantic graph (both described in
`docs/ESIR-v0.2.md`). The statuses that matter here:

| Status | Meaning |
|---|---|
| `statically_checked` | types and dimensions resolved; `record`, `space`, `profile`, `fn`, `task` |
| `runtime_checked` | enforced or evaluated while the program runs, by the same rule in both engines: `constraint`, `law` (§4.8) and `eigenstate` predicates are evaluated per sampled point, and `budget` (§4.7) is a counter checked per configuration whose failure text is byte-identical in the interpreter and in each emitted binary (C and Rust). |
| `registered` | parsed and recorded, **not enforced** by either engine: `cost`. `capability` is registered too, but its *name* now gates service calls (§4.6b) while its grants remain unenforced. `quantity`, `budget`, `law`, `contract` and `store` have all left this row — see the `runtime_checked` row above and §4.7–§4.10. `scope` prints `statically_checked`: its body is type-checked with the grant narrowed. |

`registered` is a statement about the implementation, not a promise. A `store`
in a program today documents intent; it does not constrain anything, and the
CLI says so.

### Non-finite objective values are refused (H0)

NaN and ±Infinity are neither rankable in a way the evidence can represent
nor serializable in JSON. A search that would have to rank or report one is
**refused**: it returns no winner, and both engines report the same message

```text
non-finite objective value for objective '<name>' at configuration index <N>; search refused
```

— as an entry in the interpreter's `errors` and as a single JSON record
`{"space":…,"error":…}` with **exit status 1** in a compiled binary. This
applies in every mode, including `all`, because the evidence record has the
same representational problem.

The rule exists because the previous policy was unsound in a way that let a
candidate win on a score the report could not show: an accepted `Infinity`
objective under `maximize` was serialized as `"objective":null`. Refusing is
honest; silently ranking a value that the output cannot represent is not.
Programs that want to *test* a partial objective must constrain its domain
(e.g. `cfg.x >= 0` around `sqrt(cfg.x)`) or define the objective total.

The internal comparator still orders NaN deterministically (worst, both
directions) as a defensive invariant, but no search can reach it with a
non-finite value, because the refusal happens before ranking.

Worked example: `examples/pareto_thermal.es` (resistance vs material
tradeoff; nine-point front at resolution 8).

### 4.6 Services

A service is a named table of methods with bodies:

```
service db {
    get(k: int) -> int { return k * 2 }
    twice(k: int) -> int { return get(k) + get(k) }   // siblings are in scope
}
fn main { print db.get(3) }     // 6
```

- Methods are type-checked exactly like functions (parameters, return type,
  `return` completeness), and a method may call its siblings by name.
- A method whose name shadows a top-level function or a builtin is refused:
  inside the body a bare `get(...)` would otherwise mean something different
  from `get(...)` elsewhere in the program.
- Both compiled backends lower services (docs/ESIR-v0.2.md §1.39): each method
  is emitted once, under a mangled name, and a call to it is a direct call — no
  dispatch and nothing replaceable. The gate is the checker's (§4.6b), so a
  compiled program only contains calls the checker already allowed, and a
  sibling call by bare name resolves to the sibling exactly as it does in the
  interpreter.

### 4.6b Capabilities: gating that is checked, not annotated

A capability is declared once and named where authority is required:

```
capability net { connect(url) }      // the program declares that it holds `net`
service db requires [net] {          // ...and every caller must hold it
    get(k: int) -> int { return k * 2 }
}
fn audited(k: int) requires [net] -> int { return db.get(k) }
fn narrow(k: int) requires [disk] -> int { return db.get(k) }   // refused
fn main { print audited(3) }
```

The rules, in full:

- **Declaring a capability is what gives the program authority.** The set of
  top-level `capability` declarations is the program's root authority; there is
  no ambient authority beyond it.
- **`service s requires [a, b]`** means no method of `s` is callable unless the
  enclosing body holds every capability listed. With no clause the service is
  ungated — and the evidence says so, rather than implying a gate it does not
  have.
- **`fn f requires [a, b]`** (on `fn` and `task`, either side of `->`) is both
  the authority the body holds and a precondition for entering it: the caller
  must hold every name in the list, so a body can never hand authority *up* to a
  callee that declares more. `fn f requires []` is the explicit "holds nothing"
  form; a function with no clause inherits the caller's authority.
- **A `requires` list may only name declared capabilities.** Otherwise the
  declaration is refused:
  `service 'db' requires capability 'net', which no 'capability net'
  declaration provides`.
- **A gated call from a body that does not hold it is refused at the call site**,
  naming the body and the fix:
  `service 'db' method 'get' requires capability 'net', which function
  'narrow' does not hold; add 'requires [net]' or widen the enclosing
  'requires' list`. The same refusal covers a plain function call, so
  `fn main requires [] { gated(1) }` cannot enter a `fn gated requires [net]`.
- **The interpreter repeats the refusal at runtime.** `eigenstate run` checks
  first, but `evaluateProgram` is a public entry point: a caller that skips the
  checker gets the same error instead of authority the program never declared.
- **`requires` is a check-time property and lowers to nothing.** Both backends
  accept the clause and emit byte-identical code with or without it
  (`tests/fixtures/capability_gate.es` is snapshotted to prove it). A compiled
  program *can* reach a gated service — services lower since
  docs/ESIR-v0.2.md §1.39 — and it carries no runtime gate, which is sound for
  exactly one reason: every call it contains was allowed by a static rule, and a
  program the checker refuses never reaches emission.

ESIR records the outcome honestly per service: a gated service carries a
`capability_gating` obligation with status `statically_checked` and
`discharger: checker`; an ungated one carries `registered` / `none`
(`docs/ESIR-v0.2.md` §1.11).

**`scope` is the block-level form, and it runs:**

```
capability net { connect(url) }
service db requires [net] { get(k: int) -> int { return k * 2 } }
scope narrow {
    capability net                 // the authority the body holds — and no more
    print db.get(2)                // allowed: `net` is in the grant
}
```

The grant is a *ceiling*, not an addition: the checker type-checks the body with
`held` narrowed to the grant, so a gated call the grant does not cover is refused
at check time

```
service 'db' method 'get' requires capability 'net', which scope 'narrow' does
not hold; add 'requires [net]' or widen the enclosing 'requires' list
```

and the interpreter builds the body's service registry from the same grant, so an
unchecked AST gets `Unbound identifier 'db'` instead of reaching a service the
source did not grant. Authority never widens: a scope cannot grant a capability
the program does not declare. `eigenstate check` prints the scope as
`statically_checked` — the body was checked, not merely registered.

A scope with **no** `capability` clause holds nothing: authority narrows, it does
not inherit. (A `fn` with no `requires` list inherits its caller's authority; a
scope is the one body that starts from empty.) So `scope s { db.get(2) }` is
refused while `fn f { db.get(2) }` is not.

**Every engine runs a scope body.** The interpreter binds every declaration,
runs the scope bodies in source order, then `main`; both compiled backends emit
one function per scope (`eig_scope_<name>`) and call it from `main` in the same
order (docs/ESIR-v0.2.md §1.40). A body's bindings are its own — the checker
refuses a read of one after the scope with `ES0201` — and a runtime failure
inside a body is exit 1 with nothing after it, in all three engines.

**What is still not enforced:** the *grants* inside a capability declaration
(`connect(url)` names an operation and an argument) are recorded and never
checked; a capability cannot be attenuated by argument, delegated by value, or
revoked at runtime.

### 4.5 Search strategies

A search names the algorithm it uses; the guarantee it reports is derived from
that name, never asserted by the program:

```
eigenstate {
    space orbital
    strategy subsample 64      # or: strategy grid  (the default)
    ...
}
```

| Strategy | What it evaluates | `guarantee` in the evidence |
|---|---|---|
| `grid` (default) | every point of the enumerated space at the given resolution | `optimal_over_sampled_points` |
| `subsample k` | k distinct points of that space, chosen by a seeded draw | `best_of_k_sampled_points` |
| `certify tol [budget]` | boxes of the *whole* space, enclosed by outward-rounded interval arithmetic; a box is discarded only when its enclosure proves nothing in it can beat the best point found | `certified_optimal_within_tolerance`, `certified_gap`, `proven_infeasible_over_the_whole_space`, or `no_feasible_point_found` |

`subsample` uses Floyd's algorithm over a splitmix64 stream with a fixed seed,
so the chosen points are a deterministic function of `(total, k)` and every
engine — interpreter, Rust binary, C binary — examines **the same** k
configurations. The draw is over the enumerated
space, so `subsample` changes *which* points are looked at, not how a point is
sampled: a real dimension still has `resolution + 1` values.

The space is addressed, not built: a point is decoded from its position in the
enumeration, so a sampled search costs O(k) memory rather than O(total) and a
space too large to enumerate can still be sampled. (All three engines do this;
the C backend joined on 2026-12-30, after which `budgeted_search.es` runs on
every backend.) (A `grid` search still
evaluates every position, by definition.) Spaces above 2^53 configurations are
refused, because positions stop being exactly representable.

The evidence record distinguishes the two counts explicitly:

- `total` — size of the enumerated space;
- `considered` — points the strategy actually evaluated (`total` for `grid`);
- `admissible` — points that passed the constraints, out of `considered`.

So a `subsample 64` search over a million-point space reports
`total: 1000000, considered: 64`, and its `guarantee` says the winner is the
best of those 64 points — not of the space. `admissible` is a count *within the
sample*, and any comparison with a `grid` run has to account for that.

`strategy` is a checker-validated identifier: an unknown name is refused
(rather than silently treated as `grid`), `subsample` requires a positive
integer literal count, and `grid` refuses a count. Running a program without
first checking it does not change this: the solver reads the strategy the
program declared and refuses the same cases, so `subsample` can never quietly
become an exhaustive `grid`. The sample size is folded at
check time because it determines what the evidence means.

#### `certify`: a guarantee about the points nobody evaluated

`grid` and `subsample` both rank a set of evaluated points; neither can say
anything about the rest of the space. `certify <tolerance> [<box budget>]`
(the budget defaults to 20 000 boxes) is branch and bound over interval
enclosures, and it reports a *proof* rather than a selection:

```
eigenstate {
    space beam
    subject to [stiff_enough]
    minimize cfg.h * cfg.w as area
    strategy certify 0.00001
    mode one
}
```

- The space is partitioned into boxes. An **enclosure** is computed for the
  objective over each box with outward-rounded interval arithmetic, so the
  enclosure is guaranteed to contain every value the expression takes anywhere
  in that box.
- A box is discarded only on evidence: its *upper* bound cannot beat the best
  exactly-evaluated feasible point found so far, or one of its constraint lines
  is *definitely* false over the whole box (an undecided line keeps the box
  alive — "I could not decide" is not evidence against feasibility).
- When the queue empties (or every survivor is within the tolerance), the
  reported point is optimal within the tolerance over the **whole space**, not
  over a sample. That is `certified_optimal`.
- When the budget runs out first, the surviving boxes still yield a proven
  lower bound, and the report carries the **gap** between that bound and the
  incumbent: `certified_gap`. The claim is then "nothing beats this by more than
  `<gap>`", which is worse than the tolerance and is reported as such.
- Constraints also **narrow** a box before anything is sampled in it. A separate
  HC4-style inverse pass first handles arithmetic comparisons over numeric `cfg`
  variables, constants, unary minus, `+`, `-`, `*`, `/`, and squares; unsupported
  boolean, profile, and builtin forms remain on the forward path. Every inverse
  result is intersected with the current enclosure, and an unknown operation
  leaves the box unchanged. A forward box-consistency pass then bisects each
  dimension and discards a half whose constraints are definitely false (up to six
  halvings per dimension). The report counts bisection halvings as `narrowed`
  and inverse coordinate tightenings as `revised`, separately from
  `pruned_infeasible` (boxes killed outright). Both engines run the same passes
  in the same order, and the record's `narrowing` list says which pass each
  constraint is eligible for (`inverse_rules` or `bisection_only`, docs/ESIR-v0.2.md
  §1.48).
- `proven_infeasible` / `no_feasible_point_found` distinguish "the constraints
  admit nothing anywhere" (a proof) from "the budget ran out before finding
  anything" (not a proof). Collapsing those two into one empty result would be
  the kind of silent claim this repository refuses.

A `certify` search is refused **by the checker** when it cannot see through the
program: an objective or constraint that calls a user function, uses `%`, or
uses a builtin outside `abs`/`min`/`max`/`sqrt`/`pow` (with a literal integer
exponent)/`exp`/`log`/`sin`/`cos` has no interval form, so the guarantee was
never on offer and the program is rejected with the offending construct named.
It also requires `mode one` and exactly one objective: a Pareto set has no single
gap.

The **emitted backend** runs the same search and proves the same bound, so a
`certify` program compiles and its binary reports the same certificate the
interpreter does (`tests/certified_parity.test.mjs`). Its subset is smaller, and
`eigenstate compile --support` names exactly what it cannot carry:

```
search strategy 'certify': dimension 'kind' of space 's' is enum (the emitted enclosure carries real and integer coordinates only)
search strategy 'certify': 2 objectives (an enclosure bounds one objective; a second would need its own search)
search strategy 'certify': floor(...) (the enclosure covers abs, min, max, sqrt, pow, exp, log, sin and cos) in the objective
```

The refusal is a statement about the *emitted* engine, not about the language:
run the program in the interpreter (`eigenstate run`) and it is proved.

What the tolerance does and does not cover is stated in `ESIR-v0.2` §1.13: the
enclosure bounds the *real-arithmetic* value of the objective, and the
accumulated rounding of a floating-point evaluation chain is not bounded by this
version.

### 4.7 Budgets: a bound both engines count

```
budget work = 64
```

A budget bounds how many **configurations this program evaluates**, counted
across every search in the program, in the order the searches run.

- **The limit is a positive integer literal** (`ES0403` otherwise). A budget is
  a number the author states, not an expression re-derived per run.
- **It must have something to bound.** A program with a budget and no
  `eigenstate` declaration is refused (`ES0403`) rather than accepted and
  forgotten — that is the shape this declaration had before it was enforced.
- **It counts configurations, not boxes.** `certify` evaluates boxes of the
  space under interval enclosures, so a budget beside `certify` is refused
  (`ES0403`): the same number would mean two different things.
- **It is enforced identically in both engines.** The counter increments before
  a configuration is evaluated, so a limit of `N` evaluates exactly `N`
  configurations; the (N+1)-th stops the run with
  `budget 'work': configuration limit 64 reached (the program would evaluate
  configuration 65)`. The interpreter raises it as a `RuntimeError`, the
  compiled binary emits it as the search's error record and exits 1; the
  sentence is byte-identical (`src/budget.mjs` owns it).
- **An exhausted budget ends the run.** Later searches would fail at their
  first configuration with the same message; the interpreter stops after
  reporting the crossing once, which is what the binary does.
- **Several budgets**: they all count the same thing, so the binding one is the
  smallest limit (ties broken by name), which makes the reported message a
  function of the declarations rather than of their order.
- **Reuse spends nothing.** A search whose result is reused from the result
  cache (`--cache`) evaluates no configurations, so it spends no budget: the
  bound counts work actually done, and the evidence record already says which
  searches were `computed`. A program bounded at N can therefore still exceed N
  configurations across several *uncached* runs, one run at a time.
- **Status.** `check --json` reports `runtime_checked`; ESIR carries
  `module.budgets[]` and a `resource_bound` obligation naming both engines
  (the interpreter and each emitted binary) as the discharger.

What a budget is not: a timeout, a memory limit, or a heuristic that returns
partial results. Crossing it is an error, not a smaller answer.

### 4.8 Laws: a named predicate both engines evaluate

```
law payload_envelope {
  invariant { cfg.payload <= 60.0 - 0.1 * (cfg.altitude - 200.0) }
}

eigenstate {
  space envelope
  subject to [payload_envelope]
  maximize cfg.altitude
  mode one
}
```

A `law` is a **named predicate**: an invariant over a configuration. Any search
that names it in `subject to [...]` only returns configurations where it holds,
evaluated by the interpreter and by the emitted binary. That is the whole of its
enforcement, and it is why a law costs no new code path — it is typed, checked
and lowered exactly as a `constraint` is, and appears in `module.constraints[]`
with `origin: "law"`.

- **The predicate is a boolean over `cfg`** (and the profile fields of the
  search that names it). Anything else is `ES0301`.
- **A law must be named by a search.** A law no search names would be checked
  nowhere, which is the "registered and ignored" state this kind left, so it is
  refused (`ES0404`).
- **A law and a constraint share one namespace**: both are named predicates a
  search can name, so a duplicate name is `ES0205`.
- **Nothing is proved.** The IR carries two obligations per law: `law_invariant`
  (`runtime_checked`, discharged by `both_engines`) and `proof` (`registered`,
  discharger `none`). A true result covers the configurations the search
  visited — evidence, not a theorem about the space.
- **The evidence says which declaration it came from.** `constraint_results[]`
  entries carry `origin: "law"`, so a run's record cannot be read as if a
  `constraint` had been checked.

Refused rather than reinterpreted (`ES0404`): the older equation form
(`law L { energy = mu tolerance 1e-9 }`), and the two-state form
(`invariant over (s, s2) { … }`) — a statement about a stepper, which no engine
here evaluates or proves.

### 4.9 Contracts: requires and ensures, checked at the function

```
contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}

fn step(x: real) -> real { return x + 0.5 }
```

A contract names the function it constrains — that is the whole difference
between an annotation and an enforced clause. Both engines evaluate `requires`
at every call to that function and `ensures` on every value it returns, so a
caller written later is checked without knowing the contract exists.

- **The clauses are typed against the function**, not opaque: the parameters
  are the only names a `requires` may use, `ensures` also sees `result` (typed
  as the return type), a free identifier is `ES0201`, and a dimension mismatch
  in a clause is `ES0302`.
- **One contract per function.** A second one is `ES0205`; a contract that names
  no function, an unknown function, a mismatched parameter list, no clause at
  all, or `ensures` on a function that returns nothing is `ES0405`.
- **The sentence is shared.** `src/contract.mjs` owns both messages
  (`contract 'C': requires '<clause>' is false at a call to '<fn>'` and
  `… ensures '<clause>' is false for the value '<fn>' returned`), so the
  interpreter and the binary quote the same text; both stop the run with status
  1. Values are deliberately not printed: formatting a float identically in
  JavaScript and Rust is a parity hazard, and the failing clause is the useful
  part.
- **Native emission wraps, it does not rewrite.** The body is emitted as
  `<fn>__es_inner` and the public function checks the clauses around it, over
  the memo wrapper when there is one — so a call from inside the body, or from a
  search objective, is checked too.
- **A memoized contract checks the call that computed the value.** A cache hit
  re-checks neither clause: the value passed them for the same arguments.
- **Checked, and proved where a proof exists.** The IR carries `precondition`
  and `postcondition` obligations (`runtime_checked`, discharged by
  `both_engines`) and a `proof` obligation that `src/discharge.mjs` fills: over
  branched arithmetic bodies — each `if` path analysed under the interval its
  guard refines, merged by hull — and the domain `requires` allows, `ensures`
  is `proved` for every input on every path (or `refuted` on every path, or
  `open` with the reason). A proof never removes the runtime check — the guard
  is what stands between a proof about a domain and a call that arrives
  outside it. The parts that need more than arithmetic (loops, calls) stay
  unproved, which is the rest of `docs/ARCHITECTURE-v1.md` §8 I3.

### 4.10 Stores: one chain rule, two engines, one file

```
store log chained {
  record x = 1
  record y = 2
  record label = "boot"
}

fn main {
  print replay log      // the chain head, as an int
}
```

`store` was `registered` for the whole of v0.2, and the reason was mechanical
rather than editorial: the chain lived inside `src/program.mjs` as JavaScript
over JSON, so the emitted binary could not reproduce it and the backend refused
`store` by name. One engine enforcing what the other refuses is not enforcement.
`src/store.mjs` now owns the rule and **every** engine implements it — the
interpreter, the Rust binary and (since 2026-12-31) the C binary, which write the
same bytes and refuse an edit or a deletion with the same sentences.

- **The encoding carries tags and exact payloads, never a formatted float.** A
  record's value is an int (decimal digits), a bool (`true`/`false`) or a string
  (hex of its UTF-8 bytes); a real is refused at check time (`ES0407`) because
  `1e21`, `1e-7` and `0.1` render differently in JavaScript and Rust, and a
  digest computed from a drifting rendering is a chain that breaks for no
  reason.
- **The chain is FNV-1a over ASCII.** `digest = fnv1a32(prev|name|type|payload)`
  in eight lowercase hex digits, with `prev` the previous digest or `--------`
  for the first record. Both languages xor and multiply a `u32`; there is
  nothing to round.
- **A log is a text file, one record per line**: `digest prev name type
  payload`, at `<dir>/<store>.log` for `--store <dir>`. A record edited in place
  no longer hashes to its own digest (`an edit was detected at record N`); a
  deleted record breaks the `prev` link (`the chain does not link …`). Both are
  one sentence, identical in both engines.
- **A durable store is seeded once.** If the file exists, its first records must
  equal the program's declaration records — a log written by a different program
  is refused, not adopted — and a second run does not append a second copy, so
  it prints the same head.
- **The file system is the one part a store does not decide.** A `--store` that
  names a file, a log path that is a directory, a read-only parent: both engines
  exit 1 with one sentence naming the store and the path
  (`store 'log': cannot create /p: …`). The prefix is identical in both; the
  trailing reason is the host's own wording, because Node and Rust do not word an
  `errno` the same way and claiming otherwise would be a lie in the one place a
  reader is already debugging. Nothing is written half-way.
- **`replay` is a statement and a value.** As a value it yields the head digest
  as an int (0 for an empty log), which is the observable the two engines are
  compared on; as a statement it verifies and discards. A replay re-reads the
  file, so tampering between runs is caught at the next run.
- **Durability needs `--store <dir>`.** Without it the log lives in memory for
  the length of the run: the chain is still computed and verified, but nothing
  outlives the process, and the spec says so rather than implying otherwise. The
  compiled binary bakes the directory in at compile time.
- **The digest is not cryptographic.** It detects an edit or a deletion, which
  are the two things a log gets wrong; it does not claim to detect a rewrite by
  someone who can rewrite the chain too.

### 4.11 The journal primitives: an admission binds, a refusal does not

`admit x = e` and `refuse x = e` are statements, and both run in all three
engines (docs/ESIR-v0.2.md §1.35):

```text
fn main {
  admit reading = 2 + 3        // binds `reading`; one bit charged at site `admit`
  print reading                // 5
  refuse spike = 9.5           // evaluates 9.5, binds nothing; one bit at `refuse`
  print 1
}
```

- **`admit` binds.** The checker puts `x` in scope with the type of `e`, so the
  rest of the body may use it, and may rebind it like any other local — and a
  rebinding is its own destroy-site, charged the declared width of the value
  (`docs/ESIR-v0.2.md` §1.16).
- **`refuse` binds nothing.** `e` is evaluated — a call inside it still prints,
  still returns — and its value is discarded. A later use of the name is a
  checker error in every engine (`ES0201 unbound identifier`), so no engine has
  to invent a value and no program can observe one.
- **Both charge one bit**, whatever the value's width: an admission is a
  statement about knowledge, not about storage. `admit p = P { x: 1, y: 2.0 }`
  costs one bit; *rebinding* that record costs 128. An admission in a loop body
  is charged once per execution and is not also charged a `let`-in-a-loop slot —
  that rule belongs to `let` statements.
- **The accounting is reported by every engine.** With `EIG_THERMO` set, a
  compiled binary prints the same document the interpreter's report carries,
  with `admit` and `refuse` among the sites:
  `{"thermo":{"bits_erased":N,"rebind":N,"element":N,"field":N,"loop_let":N,"admit":N,"refuse":N,"unaccounted":N}}`.
- **A unit suffix belongs to its statement.** `admit g = 9.81 m` adopts the
  dimension of `m`, and the suffix is read only when it is a *known unit on the
  same line* as the `admit` — the rule the number lexer already applies to
  `0 s`. Without it, `admit d = i + i` followed by `total = total + d` was read
  as `admit d = (i + i) total` and failed at the `=` (a parser fix in this
  slice).
- What an admission is *not*: evidence. The interpreter records admitted values
  and refusals in its runtime journal; neither compiled binary writes one. The
  erasure line says how many bits an admission cost, not what was admitted.

### 4.12 `race` and `par`: a scan and a sequence, not threads

`race` and `par` are **statements** whose branches are expressions:

```text
fn v() { print 11 }
fn no() -> bool { print 22  return false }
fn main {
  race { v() no() }        // prints 11 22: a void branch is not a success
  par { v() v() }          // prints 11 11: every branch, in source order
}
```

- **`par { A B C }`** evaluates every branch **to completion, in source order**.
  The values are discarded.
- **`race { A B C }`** evaluates the same sequence and stops **between** branches
  at the first one that *succeeds*: a branch succeeds when its value is neither
  `false` nor nothing. So a `bool` branch wins on `true`, any other value wins
  outright (`0` and `""` are values, not failures), and a void call never wins.
  The branches after the winner are not evaluated at all.
- **There is no preemption.** A branch runs to completion or does not start;
  `race` decides between branches, never inside one. Both compiled backends emit
  one guarded step per `bool` branch, and a branch whose type cannot be `false`
  ends the scan at compile time.
- **Neither has a value.** The parser admits them only where a statement goes, so
  `let x = race { … }` and `print par { … }` are parse errors and no engine has
  to invent an Option type. What a program can observe is *which branches ran and
  in what order* — which is exactly what the corpus compares, with branches that
  print.

**What this replaced.** The interpreter used to start every branch of a `race`
before any finished (so its `settled` flag never fired and `race` ran every
branch, making it a synonym for `par`), and it interleaved the branches of a
`par` on the microtask queue (`1 2 1 2` where a sequence prints `1 1 2 2`).
Neither was a rule any other engine could implement; both are gone
(ESIR-v0.2 §1.36). The names describe the intent a reader brings to them — first
success wins, all of them run — and the language says plainly that the
implementation is sequential.

**What they are not.** Threads. Nothing here runs on more than one thread, no
branch can be cancelled, and no scheduling claim is made. `race`/`par` are
deterministic or they are nothing.

### 4.13 The record-only three: `observe`, `fit`, `provide`

Three statements execute in the interpreter, are recorded as effects, and are
refused by name in both compiled backends (§6): `observe`, `fit` and `provide`.
They are grouped here because what they have in common is exactly their limit —
each one *records* something, and nothing carries the record out of the run.

```text
fn main {
  observe run: amp = 4, phase = 1     // pairs of name = value, under an id
  fit damping from amp, phase         // the inputs a fit would consider
  provide db                          // the intent to replace db's implementation
  print "recorded"
}
```

- **`observe <id>: a = e, b = e2`** evaluates each pair and stores
  `{name, value, unit}` in the interpreter's observation table under `id`. The
  table is process-local: no report field, no evidence record and no file
  carries it. `bench/workloads/effect_vocabulary.es` is the corpus's program for
  it.
- **`fit <target> from <input>, …`** reads the observation table for the pairs
  whose names it declares and returns `{target, inputs, observations}` — what a
  law fit *would* consider. **There is no fit.** The statement form discards the
  record; no engine searches for a law, and the checker has no `fit` typing rule
  beyond admitting the statement.
- **`provide <service>`** records the intent and returns `null`. No service
  implementation is replaced in any engine; `service` itself is registered and
  its calls are gated (§4.6b), but provisioning stays unbuilt.
- **The unit rule is `admit`'s** (§4.11): an `observe` pair adopts a suffix only
  when it is a *known unit on the same line* as the statement. A bare-number
  value carries its unit inside the literal (`alt = 400 km`); the suffix path is
  for expressions (`total = a + b m`). Before this rule the pair swallowed the
  next statement's first identifier, so two statements in a row did not parse —
  the same defect `admit` had, found by writing the corpus program.
- **`replay` is not one of these.** It lowers in all three engines as a statement
  *and* as a value (§4.10), and both spellings record the `replay` effect; the
  expression form did not, until the effect sweep's coverage gate asked
  (ESIR-v0.2 §1.37).

**Why they are documented rather than implemented.** A record nobody reads is
not evidence, and calling it evidence would be the defect the effect vocabulary
was built to prevent: `src/effects.mjs` marks all three `recordOnly` and
describes what the engine does, not what the feature was meant to do. The
corpus performs them anyway, because an effect in the vocabulary that no program
performs is a derivation tested by nothing (`bench/effects_sweep.mjs`,
`--require-coverage`).

### 4.14 Declared effects: `fn f(x: int) -> int ! {print}`

A function or task signature may state the effects its body is allowed to
perform. The notation is `f : A → B ! ℰ` from FRONTIER's appendix, written
where signatures are written:

```text
fn announce(x: int) -> int ! {print} { print x  return x }   // checks: the body prints
fn quiet(x: int)    -> int ! {}      { return x }            // the empty set: a claim
fn inferred(x: int) -> int           { return x }            // no annotation: inferred
fn gated(x: int)    -> int requires [net] ! {print} { … }    // after `requires`
task t ! {admit} { admit y = 1 }                             // tasks too
```

- **Position.** The annotation is last — after the return type and after any
  `requires` list — so the signature reads name, arguments, result, authority,
  effects. That is the order `A → B ! ℰ` reads, and the parser admits it
  nowhere else.
- **`! {}` is not the same claim as no annotation.** `! {}` says the body
  performs no effect and the checker verifies it; a signature with no annotation
  says nothing, and the effect set is *inferred* from the body and its callees.
  Both are accepted everywhere; only the annotated one can be violated.
- **The vocabulary is closed.** `admit`, `fit`, `observe`, `par`, `print`,
  `provide`, `race`, `refuse`, `replay`, `scope` (`src/effects.mjs`). A name
  outside it is `ES0802`, and the message lists the ten.
- **The check is a superset test, not equality.** The body's derived effects must
  be *inside* the declaration (`ES0801` names what is missing). Declaring an
  effect the body does not currently perform is legal — the declaration is an
  interface, so a caller is held to it whether or not the body uses it today.
- **Callers are held to the declaration.** A function that calls `f` folds `f`'s
  *declared* set, not `f`'s body. A body that becomes quieter therefore does not
  loosen its callers' obligations, and a body that starts printing is refused at
  the declaration immediately.
- **Transitive through the call graph**, including service methods: `db.get()`
  folds the method's effects under the caller's name, because that is where they
  are observed. A cycle terminates the same way the derivation does — sets only
  grow, and the vocabulary is finite.
- **Erased.** No engine emits anything for the annotation: the Rust and C
  sources are byte-identical with and without it, all three engines print the
  same program, and no support record moves. It is a checked claim about a body,
  not code.
- **Not polymorphic.** There are no effect variables, no rows, no inferred
  declarations: `ℰ` is a literal list. `scope` bodies and constraints take no
  annotation; the notation is on `fn`/`task` signatures.

**What this replaced.** "The `f : A → B ! ℰ` surface notation is proposal-only"
— a line the roadmap carried through F6. The derivation (§4.13's table, the IR's
`effectsClosure`) already existed; what was missing was a way for a *program* to
state an effect set and for the compiler to refuse it. That is now
`docs/ESIR-v0.2.md` §1.38.

## 5. Checker guarantees and limits

`eigenstate check` (and every other subcommand) rejects programs with:
`@derive Memo` on an impure function (§4.1),
unbound identifiers, unknown functions/records/stores/spaces/constraints,
wrong arity, duplicate declarations/parameters/fields/dimensions,
non-constant or empty space bounds, non-boolean conditions and constraint
bodies, non-numeric objectives, type/dimension mismatches, record-literal
field errors, assignments to undeclared variables, returning a value from
a void function, and non-void functions that may complete without
returning (basic last-statement analysis).

H0b added the following, each because the native backend or the interpreter
otherwise produced a different failure than the checker should have:

- printing a record or a void call, and binding a void expression
  (`let x = f()` where `f` returns nothing);
- a literal zero divisor (`% 0`);
- an integer-valued literal that adopts an `int` position but cannot fit
  `i64`;
- a `main` declared with parameters (the entry point is called with none);
- any declaration or dimension whose name begins with `eig_`, the prefix the
  native backend uses for generated helpers (`eig_mod`, `eig_cmp`,
  `eig_sample_*`, `eig_search_*`, `eig_user_main`).

The units gate added three more, each with the fix in the message: adding or
subtracting two values whose dimensions agree but whose units differ
(`real<km> + real<m>` — convert one first); converting between a unit with no
known factor and anything else; and a scaling conversion into an `int` target,
which would truncate. A unit suffix on a literal is only read when it names a
known unit on the same line, so an expression that continues on the next line is
never reinterpreted as a unit.

Limits, stated plainly:

- Environments are function-flat (matching the interpreter): a `let`
  inside a branch is visible afterwards; use-before-`let` is an error.
- `contract` clauses are no longer checked in an opaque mode: a clause is typed
  against the parameters of the function it names (and `result`), so a free
  identifier is an error and a dimension mismatch is `ES0302` (§4.9). The same
  is true of `quantity`, `budget` and `law` — a quantity's dimension is
  validated against the unit table and its facts are checked constants (§3), a
  budget is a counted bound (§4.7), and a law's invariant is a typed boolean
  predicate (§4.8).
- Fixed arrays are checked and lowered (§3); what is outside the typed core
  is everything *around* them: no printing, no `for x in array`, no `len`, no
  slicing, no dynamic length, no jagged arrays. Service method values remain
  outside it as well (`svcmethod` is refused by the native backend). The
  checker tolerates `any` where it cannot decide (builtin arguments, opaque
  declaration bodies); it never tolerates a *known* wrong type.

## 6. Native backend: supported subset

> `docs/SUPPORT-MATRIX.md` is the generated per-backend disposition of every
> construct the front end can produce, and CI asserts it equals what
> `src/esir.mjs` records — this section is the prose tour, the matrix is the
> machine-checked table.

`eigenstate compile` lowers, via `src/codegen/rust.mjs` + `rustc`:

- `fn`/`task` with `int`/`real`/`bool`/`string`/enum/record types,
  recursion included;
- `let` (annotated or inferred), assignment, `if`, `while`, inclusive
  `for` ranges in both directions (the bounds are evaluated once);
- arithmetic with checker-inserted promotions, comparisons, boolean
  logic, `print` statements and the `print` built-in;
- unit conversion: a checker-inserted `Convert` lowers to one multiplication by
  a compile-time constant (`((a) * 1000.0f64)`), identical to the interpreter's,
  so converted values agree bit for bit;
- records, field access, record parameters (cloned at call sites);
- fixed arrays `[T; N]` of `int`/`real`/`bool`/enum (and, since the aggregate
  slice, of `string`, records and arrays), array literals, reads, element writes
  and writes through a path (`cs[i].f = e`, `m[i][j] = e`), with bounds checks
  whose panic message matches the interpreter's (§3); the `eig_index_*` helpers
  appear in the prelude only for programs that index;
- `len` (folded to a literal for an array, `strlen`/`len` for a string),
  `for x in xs` over a fixed array (one copy per iteration, over a snapshot), and
  `print xs` for an array of scalars, with a renderer emitted only for the array
  types a program prints;
- `@derive Memo` pure-function memoization (per-function caches, printed
  hit/miss evidence, §4.1);
- the full design-space core of §4: space structs, samplers, constraint
  predicates, objective, search reduction, and a JSON evidence record
  per search (see §7), including the native AoS/SoA layout witness;

- the store chain of §4.10: the same `fnv1a32` records, the same file, the same
  sentences, and the same seeding rule (`--store <dir>` is baked in at compile
  time);

Refused by name at compile time (never silently dropped): `observe`, `fit`,
`provide`, `service`, `len`, `push`, non-range `for`
iterables, and named types with no meaning (`named` types other than
records/enums). Indexing is no longer refused; what the checker refuses instead
is an array the backend cannot copy element-wise (§3). `admit` and `refuse` left
this list on 2026-12-31 (§4.11), and `race`/`par` left it with §4.12: both
backends emit the binding, the evaluation and the one-bit charge for the first
pair, and the scan and the sequence for the second. A declared effect set
(`! {…}`, §4.14) is not a construct the backends see at all — it is checked by
the checker and erased by both emitters, so it changes neither list nor output.
Inert declarations (`capability`) are accepted and ignored — it registers
intent in the interpreter and has no executable effect in either engine's main
path. A `contract` is not inert: it lowers to a check around the function it
names (§4.9). A `budget` is not inert: it lowers to a counter in the
search loop (§4.7). A `law` is not inert either: its predicate lowers as a
constraint of every search that names it (§4.8). `quantity` is inert **for
codegen only**: the checker resolves it, and a fact is a literal by the time a
body is emitted, so there is nothing left for a backend to lower.

Toolchain: a system `rustc` on `PATH` is preferred; otherwise the
`@rustbin` npm packages under `node_modules` (which is why `npm install`
fetches a Rust compiler). The default build uses
`-C opt-level=2`; `compile --profile` and `measure --profile` select a named
footprint profile explicitly.
`--emit-rust <path>` writes the generated Rust for inspection.

### Resource measurement

`eigenstate measure <file.es>` compiles and runs a program repeatedly. It
records median wall time (including process startup), observed Linux `/proc`
peak RSS when a sample is available, and the four footprint definitions from
`ARCHITECTURE-v1 §12`. Use `--backend rust|c`, `--profile`, `--runs N`, and
`--json` as needed:

```sh
npm run measure -- examples/orbital_design.es --profile small --runs 5 --json
```

Rust profiles are `default`, `strip`, `lto`, `abort`, and `small`; C profiles
are `default`, `strip`, `lto`, and `small`. A missing `strip`, `ldd`, RSS
sample, or dependency manifest is reported as unavailable, never as zero.
`footprint.manifest_availability` distinguishes an omitted or unavailable
manifest from an explicitly empty manifest; a definition that needs an
unavailable manifest has `status: "unavailable"` and `bytes: null`.
These are local observations, not an energy measurement or a portability
claim. The separate `npm run calibrate:orbital` benchmark provides the
per-candidate timing evidence behind the flagship declaration's calibration
(§4.3); other workloads remain uncalibrated until measured, and no energy
claim is made anywhere.

### Numerical semantics (the v0.2 baseline)

Both engines compute `real` in IEEE-754 binary64 and agree on the following;
everything else is a documented divergence, listed below.

- **Arithmetic and rounding:** IEEE-754 binary64 operations in the same order
  in both engines. The interpreters' design-space sampler and the generated
  Rust sampler are specified to compute values in the same operation order
  (§4), so enumeration is identical rather than merely close.
- **Promotion is explicit:** every `int → real` conversion the checker
  performs becomes a `Cast` node both engines execute. There are no implicit
  coercions downstream of the checker.
- **Objectives must be finite.** A non-finite objective refuses the search
  (§4.2). No ranking or serialization decision is made on NaN or ±Infinity.
- **Serialization:** a record prints a real exactly as `JSON.stringify` prints
  it — `Number::toString`, the shortest decimal that round-trips, positional
  between `1e-6` and `1e21` and `e±N` outside it, `2` for an integral value,
  `0` for either zero and `null` for a non-finite one (ESIR-v0.2 §1.28). Both
  backends route every record number through that one formatter, so a record is
  the same bytes from either of them apart from the field that names the backend.
- **Printed form:** `print` of a number is specified as Rust's `Display`
  for f64 — shortest round-trip digits, always positional (never
  exponential), with `-0`, `inf`, `-inf` and `NaN`. The interpreter
  implements exactly that (`formatNumber` in `src/runtime.mjs`), so the two
  engines agree on every finite value *and* on the non-finite spellings.
  A record and an array print by the same recursion (“Reading a table”, §3):
  `{ f: v }` with the fields in declaration order, `[a, b]`, and every leaf
  through the scalar printer above. A `void` call is still refused — there is no
  value to print — and that is now the only thing `print` refuses.
- **Integer zero is unsigned:** JavaScript integers can be `-0`; `i64`
  cannot. Integer-typed results canonicalize zero to `+0`, so
  `-((0 % 7) % 7)` prints `0` in both engines. Real values keep the sign.
- **Integer modulo by zero** is a runtime error in both engines: a literal
  divisor `% 0` is a checker error, a computed zero raises
  `integer modulo by zero` in the interpreter and panics with the same text
  in a compiled binary (nonzero exit).

### Known interpreter/native divergences

**None.** The list is empty for the first time, and that is a statement with a
date on it rather than a slogan: every entry that stood here was closed by a
change to the engines, never by a better description.

- `race`/`par` were the last entry: the interpreter ran them, both native
  backends refused them by name, and the interpreter's own answer was an
  artefact of promise scheduling (`race` ran every branch; `par` interleaved
  two chatty branches as `1 2 1 2`). They are a scan and a sequence now, in all
  three engines, with one success rule (§4.12, ESIR-v0.2 §1.36);
- `admit`/`refuse` before them: a statement the interpreter ran and both
  backends refused, so a program that used one had no binary — both emit the
  binding, the evaluation and the one-bit charge (§4.11, ESIR-v0.2 §1.35);
- `min`/`max` on NaN: JavaScript propagated NaN, Rust's `f64::min/max` returned
  the non-NaN operand, and C's comparison was wrong for signed zeros in both
  argument orders — real `min`/`max` are IEEE 754's `minimum`/`maximum` numbers
  in every engine (ESIR-v0.2 §1.34);
- an `int` past ±(2^53 − 1) — from a conversion, from `+`/`-`/`*`, or a `%`
  divisor that is zero — is a refusal with one sentence and exit 1 in every
  engine (ESIR-v0.2 §1.31, §1.32), and an index outside an array is the same
  failure everywhere rather than a panic in one engine and an unchecked read in
  the other (ESIR-v0.2 §1.33).

What this does **not** mean: that every construct runs. `observe`, `fit` and
`provide` are still refused by name in both compiled backends, and §6 lists them — a *refusal* is a backend saying "not yet", with the same sentence
everywhere; a *divergence* was two engines disagreeing about a program they both
accept. The differential suite is what holds the line, and the
distinction is the reason it exists.

## 7. Native binary output contract

A compiled program runs its `main` (if any) first — mirroring the
interpreter's order — then prints one JSON object per line per
`eigenstate` search:

```json
{"space":"orbital","profile":"workstation","mode":"one","resolution":16,"total":34,"admissible":33,"returned":1,
 "strategy":"grid","guarantee":"optimal_over_sampled_points","sample":null,"considered":34,
 "cost_model":{"name":"work_model","unit":"newton_iteration_equivalent","calibration":"none"},
 "provenance":{"backend":"native","esir":"0.2.0","resolution":16,"profile":"workstation","source":"examples/orbital_design.es"},
 "lineage":{"key":"7a36d445…","self":"Eigenstate:#22","decl":"75b3bd1b…","resolution":16,
            "tool":{"version":"0.2.0","esir":"v0.2.0","lineage":1},
            "closure":[{"decl":"Constraint:energy_fidelity","digest":"cbce79f8…"},"…"]},
 "eigenstates":[{"config":{"solver":"analytic","steps":100},"objective":5.0,"objectives":{"work":5.0},
   "constraint_results":[{"constraint":"energy_fidelity","checks":[{"check":"energy_drift_relative(cfg.solver, cfg.steps) <= profile.energy_bound","satisfied":true}],"allSatisfied":true,"evidenceKind":"runtime_check"}],
   "classification":{"energy_fidelity":"runtime_check"}}]}
```

(as printed by the backend it is one line; wrapped here for reading.)


When the program uses `@derive Memo`, one further line follows the search
records: `{"memo":{"kepler_solve":{"hits":17,"misses":1}, ...}}` with
per-function counts sorted by name.

`objective` is always a finite f64 (`5.0`, the first declared objective);
`objectives` carries the full named vector; `profile` is the profile name
or `null`. `constraint_results` — renamed from `proofs` in H0 — lists each
declared constraint with every check it contains, evaluated once, plus
`allSatisfied` and `evidenceKind`. The interpreter emits the **same** record
field for field; the two engines disagreed on this shape until ESIR v0.2
unified them, and `tests/differential.test.mjs` now compares the whole record.
A `true` there is a *runtime result for this run*: not a proof, not an
independent measurement, and not a statement about unsampled points.

`strategy` names the algorithm — `grid`, `subsample` or `certify` (§4.5);
`guarantee` names what it establishes (`optimal_over_sampled_points` for a full
grid, `best_of_k_sampled_points` for a sample, `certified_optimal_within_tolerance`
or `certified_gap` for branch and bound — the only one of the three that is a
statement about configurations the search did not evaluate); `sample` is
`{"k":…}` for a subsample, `{"tolerance":…, "budget":…}` for a certified search
and `null` otherwise; `certified` carries the run's proof (status, proven gap,
box, split, evaluation and narrowing counts, plus the claim sentence) and is
absent for the sampling strategies;
`considered` is how many points the strategy evaluated; `cost_model` is the declared model or `null`; `provenance`
records which backend, which ESIR version, which resolution, profile and source
produced the record; `lineage` records what the result is a *function of* — the
source-lineage digest (`key`), the search's own closure digest, and every
declaration that digest folds in with its own digest
(`docs/ESIR-v0.2.md` §1.15). The physical declaration-cache key is namespaced
for `--no-constraint-reuse`; it does not change this source-lineage digest. A
record is reproducible from those fields or it is
not evidence. A refused search (non-finite objective, §4.2) emits
`{"space":…,"error":…}` and exits 1 instead. `config` field types follow the
space declaration (enum fields are strings). These records are the
evidence a compiled program produces about its own search; comparing
them with the interpreter's report is exactly what
`tests/native_parity.test.mjs` and `bench/crucible_orbital.mjs` do.

## 8. Worked example

`examples/orbital_design.es` (see its header) is the reference workload:
two propagators written in Eigenstate, a 2×17 configuration space at
default resolution, fidelity constraints, and a least-work search. Its
dimensionally-broken sibling `examples/orbital_wrong_units.es` must fail
`eigenstate check`. `bench/orbital_rust_counterpart.rs` is the
hand-written control for parity.
