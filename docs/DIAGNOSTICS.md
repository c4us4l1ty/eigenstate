# Eigenstate diagnostics (normative code table)

**Status:** normative for `src/diagnostics.mjs` and `eigenstate check --json`.
The check `message` remains the source of truth; a diagnostic's `code` is
derived from that message, so the two representations cannot disagree. A test
(`tests/agent_cli.test.mjs`) asserts this document and the code table in
`src/diagnostics.mjs` list the same set of codes.

## Why codes exist

An AI coding agent cannot act on prose reliably. `file:line: CODE: message`
plus a `fix` (present only when the message already names an action) lets a
tool decide *what kind* of repair is needed — convert a unit, declare a
capability, rename an identifier — without parsing English.

## Table

| Code | Category | Meaning | Typical fix |
|---|---|---|---|
| `ES0100` | parse | source does not parse (lexer or parser) | fix the syntax at the reported line |
| `ES0110` | resource | the source nests deeper than this engine can follow (a limit of the engine, not a syntax error) | split the expression into named values |
| `ES0201` | names | unbound identifier | declare it, or fix the spelling |
| `ES0202` | names | unknown function, record, space, store, constraint or service | declare it before use |
| `ES0203` | names | a declaration used as a value (`f` without a call) | call it |
| `ES0204` | names | wrong number of arguments | match the signature |
| `ES0205` | names | duplicate or missing name, field, dimension or variant | remove the duplicate / add the field |
| `ES0301` | types | non-numeric operand, void misuse, missing return, bad comparison | fix the operand or the signature |
| `ES0302` | dimensions | two values of different dimensions combined | change the arithmetic, not the units |
| `ES0303` | dimensions | same dimension, different units (`real<km>` + `real<m>`) | annotate one side so a `Convert` node can be inserted |
| `ES0304` | dimensions | unit with no known conversion factor | use a unit in `src/units.mjs`'s table |
| `ES0305` | dimensions | conversion into an `int` target would truncate | convert into a `real`, then round explicitly |
| `ES0306` | arrays | array length, element type, index, or iteration over an array is invalid | use a positive literal length, a supported element type, an in-range index, or `for i in 0..n-1` |
| `ES0307` | quantities | a `quantity` is not a valid dimension alias (no dimension, more than one, unknown or dimensionless unit, a fact without a unit or non-literal value, a name that shadows a unit/record/enum) | declare exactly one `dimension name: unit` from the unit table, write facts as `name = <literal> <unit>` of that dimension, and pick a name that is not a unit |
| `ES0401` | search | bounds, space, strategy, profile or objective is not a compile-time constant or is invalid | use literals or named constants |
| `ES0402` | search | strategy or mode is not usable for this program | e.g. `mode pareto` needs two objectives; `grid` takes no count |
| `ES0403` | resource | a `budget` is not a positive integer literal, has no search to bound, or is declared beside `certify` | write `budget name = N` with N ≥ 1, add the search it bounds, or drop either the budget or the certified strategy |
| `ES0404` | laws | a `law` has no invariant both engines can check (an equation form, a two-state `over (s, s2)` form, a `tolerance`), or no search names it | write `law L { invariant { <predicate over cfg> } }` and name it in a search's `subject to [L]` |
| `ES0405` | contracts | a `contract` names no function, an unknown function, a function already constrained, a parameter list that does not match, or no clause | write `contract C for <fn> { requires <bool>, ensures <bool> }`, one contract per function |
| `ES0407` | store | a `store` record holds a value the chain cannot encode — only int, bool and string are allowed, because a real has no text form both engines render identically | record an int or a string; a real value cannot go in a store until the encoding carries exact bits |
| `ES0408` | costs | a `cost` model claims a calibration without its measurement provenance (`measured_on`, `method`, `samples`, `uncertainty`), declares provenance beside `calibration: "none"`, or carries an invalid `unit`/`calibration`/`samples`/`uncertainty` | declare all four fields with the measurement, or set `calibration: "none"` and drop the metadata |
| `ES0409` | costs | an objective is named `energy`: energy is measured per *run* (a counter delta minus an idle baseline), never declared per configuration, so it cannot be a search objective (ARCH §8 I5) | minimise a declared logical-work `cost`, and report measured energy beside the record with `eigenstate measure <file> --energy` |
| `ES0406` | proofs | **warning**: a contract postcondition or law invariant is *false for every input* in the analysed domain, so it can never hold (found by the static analysis, never an error: the domain may be narrower than the author's intent) | check the clause against the body, or widen the precondition the analysis may assume |
| `ES0501` | purity | `@derive Memo` on a function that is not pure | remove the derive, or make the function pure |
| `ES0502` | authority | capability required but not held, or named but never declared | add `requires [...]`, or declare the capability |
| `ES0801` | effects | a declared effect set (`fn f(x: int) -> int ! {print}`) omits an effect the body performs, directly or through a call | add the effect to the declaration, or remove it from the body |
| `ES0802` | effects | an effect declaration names something outside the vocabulary (`admit`, `fit`, `observe`, `par`, `print`, `provide`, `race`, `refuse`, `replay`, `scope`) | use a name from the vocabulary the message lists |
| `ES0601` | backend | construct has no engine that executes it (refused, not ignored) | remove it, or run it where it is supported |
| `ES0701` | backend | identifier uses the reserved `eig_` prefix | rename it |
| `ES0900` | other | diagnostic with no more specific code | read the message |

## Guarantees and limits

- Codes are **stable**: a code's meaning does not change between versions.
  New, more specific codes may be introduced; a message keeps its code.
- `line` is the line of the **enclosing declaration or statement**. The AST
  carries declaration and statement lines, not per-expression spans, and the
  checker does not pretend otherwise.
- `fix` is never invented. When the message does not already contain a
  concrete action, `fix` is `null` and the message is the instruction.
- Diagnostics are emitted in declaration order, and are deterministic for the
  same source and version.
