# Eigenstate Roadmap — from semantic foundation to computational fabric

**Status:** current plan · **Date:** 2026-12-30 · **Baseline:** commit
`32ccbc3` plus the 2026-12-30 cleanup (`f57d133` + baseline record):
full `npm test` → **531 tests, 531 pass, 0 fail** (~123 s, rustc 1.88.0
via `@rustbin`, Node v22.22.3; `test:fast` subset 370/369/1-skipped). This is the sole roadmap
document. It consolidates — and does not replace — the normative gate
definitions in [`ARCHITECTURE-v1.md`](ARCHITECTURE-v1.md) §15 and the
slice proposals in [`FRONTIER.md`](FRONTIER.md) §8 / Appendix A. Where they
disagree, ARCHITECTURE-v1 wins.

**North star** (FRONTIER Appendix B.5):

```
Eigenstate = Semantics + Discovery + Verification + Realization + Evolution
```

Not `Rust performance × 10`. The leverage hierarchy — read upward as
ambition, downward as build order, each level demonstrated before the next
becomes a dependency:

| Level | Leverage | Eigenstate gate |
|---|---|---|
| 1 | Optimize instructions | M1/M2 (codegen profiles, footprint) |
| 2 | Optimize algorithms | search strategies, `certify` |
| 3 | Optimize representations | M5 (I4 witnesses) |
| 4 | Eliminate unnecessary computation | M3 (I2 causal/incremental) |
| 5 | Discover new computational structures | structure checklist + M6/F4-L1 |
| 6 | Discover mechanisms for discovering structures | meta-evolution L2+, M7 — deferred behind L1 evidence |

## How to read this roadmap

- **Gates M0–M7 are ARCHITECTURE-v1’s numbering** (the 2026-12-30 external
  assessment’s renumbering was rejected, FRONTIER Appendix A.2 — one meaning
  per gate).
- **Claims live in three evidence regimes** (ARCH §3) and never borrow each
  other’s evidence: **A** performance (measured, named hardware/method),
  **B** expressiveness (working programs, checker guarantees), **C**
  emergence (lineage + admission record + novelty measure).
- **A gate is open only when its exit evidence is in the repository** — a
  test, a measurement, or a documented run. No gate is skipped by adding
  syntax. One slice, one guarantee, one test that fails without it
  (`AGENTS.md`).

## The map

```mermaid
flowchart LR
  M0["M0 Semantics frozen<br/>DONE (subset)"] --> M1["M1 Realization core<br/>DONE (native slice)"]
  M1 --> M2["M2 Resource-aware<br/>PARTIAL → F1"]
  M2 --> M3["M3 Incremental<br/>PARTIAL, falsifier fired → locality workloads"]
  M2 --> M5["M5 Representation evolution<br/>PARTIAL → F3, structural gate open"]
  M2 --> M4["M4 Laws & obligations<br/>PARTIAL → F6 + discharge triggers"]
  M3 --> M6["M6 Adaptive systems<br/>NOT STARTED → F4 (L1)"]
  M5 --> M6
  M4 --> M6
  M6 --> M7["M7 Open-ended evolution<br/>NOT STARTED, no date promised"]
  A["Exp. A · Odderon kernel"] -.-> M2
  B["Exp. B · 2501 memory"] -.-> M3
  C["Exp. C · Hua kernel"] -.-> M6
```

## Gates: exit evidence, today, next slice

| Gate | Exit evidence (what “done” means) | Today | Next slice(s) |
|---|---|---|---|
| **M0 — Semantics frozen** | Every construct lowers or is refused *from status*; serialised IR pinned; docs table == code table; `.es` reserved for one grammar | **Done for the supported subset** (ESIR 0.2.0; slices a–d in ARCH §15). The v0.1 dialect/crate were removed 2026-12-30 | Freeze decision: rename ESIR 0.2.0 → v1 only when ARCH §15’s M0 exit is formally declared; **F6 effect totality** (below) |
| **M1 — Realization core** | Arrays/indexing in IR + both engines with parity; layout as a searched dimension with witness | **Done for the native slice** (`[T; N]` parity, AoS/SoA runtime witness). **Array slice 2 (2026-12-31) — the differential extension the row asked for, and the bugs it found in the way:** the element-type refusal (`records and strings have clone semantics the native backend does not implement element-wise yet`) was true, and closing it exposed that `let b: Point = a` did not compile natively *at all* — a read of a non-`Copy` place moves it in Rust while an Eigenstate value stays usable. One rule fixed all three failures (record copy, string copy, array-of-aggregate copy): a read of a place whose IR type is not `Copy` emits `.clone()`, and the array helpers are bounded by `Clone` instead of `Copy` (`src/codegen/rust.mjs`); the checker now allows `string`, record and nested-array element types (`src/check.mjs`). Evidence: a six-program aggregate corpus compared byte for byte across interpreter, Rust and C (`tests/arrays.test.mjs`), the same six as an obligation every backend owes (`tests/backend_conformance.test.mjs`), four new seeded differential shapes (`arrays_records`, `arrays_strings`, `arrays_nested`, `copies`) with the default seed count derived from `SHAPES` so a growing list cannot silently drop coverage (`tests/differential.test.mjs`), and two erasure rows — a record element write (128 bits) and a string rebind (0 bits, `unaccounted: 1`, both emitters agreeing) (docs/ESIR-v0.2.md §1.16). **AoS/SoA in both backends (docs/ESIR-v0.2.md §1.41):** the M1 witness was native-only, which made "layout is a searched representation" a property of one engine. The C backend now emits both decoders — a backward SoA decode over the sample lists and an independent forward AoS decode from compile-time strides — plus the runtime witness over exactly the positions the strategy evaluates (`NULL` draw for a grid, the draw for a `subsample`, so it stays O(k)), and the search takes the branch each configuration selected. `layout` was that backend's last construct refusal that was not an intent statement, so the C refusal table is now down to `observe`/`fit`/`provide`. Evidence: `tests/layout.test.mjs` grew three C claims (a three-engine grid comparison, a `subsample` comparison, first-position decode) and one that mutates the forward decoder in the emitted source and requires exit 1 with `layout witness mismatch` and no stdout; the conformance kit and a seeded `layout` differential shape (the seed picks the dimension's *position*) make it an obligation. Falsifier: restoring `layoutGrid: false` fails 5 of 13; breaking the backward decoder fails exactly the three parity claims and leaves the witness claim passing. | A space dimension is still a scalar; there is no array-typed coordinate, so the AoS/SoA grid has nothing aggregate to transpose. `print`/`len`/`for x in xs` remained refused by name *(closed at the end of this row)*. **Path assignment (2026-12-31):** the element *field* write that row listed as a parse error (`cs[0].v = 1.0`) is now a statement, together with `r.f = e` and nested `m[i][j] = e` (`src/parser.mjs`, `src/check.mjs`, `src/runtime.mjs`, both emitters; docs/ESIR-v0.2.md §1.25). The slice's real work was a semantic one it uncovered: the interpreter's copy of a record or array was shallow, so a write through a copy would have reached the source in the interpreter and nowhere else — `copyValue` is recursive now. A field write is its own destroy-site (`field`, the field's width), counted identically by the interpreter, the Rust and the C binary (256 bits = 3 fields + one `[int; 2]` element on the parity corpus row), and a single-index write keeps the old `indexassign` IR node so existing digests do not move. **The container surface (2026-12-31):** the three absences that row recorded — printing an array, `len`, `for x in xs` — now lower in all three engines (docs/ESIR-v0.2.md §1.26). `print xs` renders `[a, b, c]` with each element through the printer a scalar already used, so there is no second number format; the corpus is the values where a formatter would diverge (`0.1 + 0.2`, `1e-7`, `1e21`, `-0`, `1/3`) and the three engines print the same digits. `len(xs)` is folded from the type (asserted in the IR, not trusted from the emitters) and `len(s)` counts UTF-8 bytes everywhere. `for x in xs` binds a copy per iteration over a snapshot — the interpreter walked the live array and handed out references, so the same program printed different numbers in the interpreter and the binaries; both are fixed and tested. Records and arrays of aggregates remain refused by name, with the message naming `for x in xs`. The slice also found and fixed an integer-literal rule: `9223372036854775807` was typed `int`, printed `9223372036854776000` by the interpreter and refused by rustc; the range is now ±2^53, the one every engine shares. **The record text form (2026-12-31):** the refusal that sentence ends on is closed — `print` is total over values and refuses only a call that returns nothing (docs/ESIR-v0.2.md §1.27). A record prints `{ f: v, g: w }` by the *same* recursion as an array, so `{ … }`, `[ … ]` and every leaf go through the printer a scalar already had and there is still no second number format. The one design decision the slice had to make was field order: record literals are order-insensitive, so "the order the literal spelled" is not something three engines could agree about — the checker now stores every record literal in **declaration order** (`src/check.mjs`), which is asserted in the IR and then in the printed bytes across interpreter, Rust and C. Each emitter generates one renderer per aggregate type a program prints (Rust borrowing the place through the same `place`/value split a field write uses, so a print copies nothing; C passing its struct by value), emitted only for printed types so every other program's generated source is byte-identical — the one golden that moved is the array-printing workload, whose generic `eig_print_array<T>` became per-type borrowing renderers, reviewed line by line in `tests/snapshots/table_scan.rs.txt`. Evidence: `tests/aggregate_text.test.mjs` (seven agreement programs — out-of-order literals, reals including `-0`/`inf`/`NaN`/`1e21`/`5e-324` inside fields, a record in a record, empty records as values and as array elements, arrays of records, records of arrays, and a record read through an iteration value — plus the field-order claim in the IR, the unchanged erasure accounting, and the one remaining refusal), a permuted-literal generator shape `aggregate_text`, and `examples/record_report.es`. **The record's numbers (2026-12-31):** an evidence record is a document, not only data — it goes to stdout, it is quoted, and its fields are hashed into lineage — and the two backends disagreed about how three of them were spelled: Rust wrote `{:?}` (`2.0` where `JSON.stringify` writes `2`, `1e21` where it writes `1e+21`), C wrote `%.17g`'s exact value (`0.10000000000000001`, `9.9999999999999995e-07`), and every existing parity test parsed both sides first, so neither was visible. Both now route every record number through `Number::toString` — Rust's `eig_num_text`, moved out of the certified-search prelude so a grid search can call it, and a C implementation built from the shortest `%.*e` that `strtod` reads back (docs/ESIR-v0.2.md §1.28). Evidence: `tests/record_numbers.test.mjs` (canonical tokens by walks-the-source reader, byte-identical records across the two backends with only `provenance.backend` normalised, eight pinned spellings, and the binaries checked against `JSON.stringify` of the interpreter's own values) plus the same obligation in the conformance kit, so a third backend owes it; 25 Rust goldens moved (one function relocated, one body replaced — reviewed). The slice also found a *value* divergence it could not fix in passing: the C backend calls the host libm's `exp`/`log`/`sin`/`cos` while the interpreter and Rust use V8's fdlibm, one ulp apart on some arguments (`examples/structural_partition.es` prints `28.693593156619666` natively and `28.69359315661967` in C) — filed as issue #71 with the reproduction and the closing slice. **One arithmetic for the transcendentals (2026-12-30):** issue #71 closed — the C backend no longer calls the host's `exp`/`log`/`sin`/`cos`; it emits `FDLIBM_C`, a statement-by-statement translation of the Rust text it already carried (`src/codegen/fdlibm.mjs`), gated by the same `walkIr` scan so a program without them carries nothing, with `-lm` kept for the exact functions (`sqrt`, `pow` with a literal exponent, `floor`, `ceil`). The translation was held to bit equality before it was wired in (201,837 arguments against `Math.*`, zero differing bit patterns) and the emitted binaries are held to text equality afterwards (`tests/transcendentals.test.mjs`: 2,336 values per function, the ±400 nearest multiples of π/2, both zeroes, the subnormals, the six arguments in the issue, plus the whole printed output of `examples/structural_partition.es`, whose `28.693593156619666` now comes out of C too). The slice also had to correct §1.28's number text: the shortest-decimal search considered only the closest candidate at each length, which cannot reach `5.858190679279809e-244` (its nearest sixteen-digit decimal is a different double), and `eig_shortest` now tries the neighbours — 208,313 doubles checked against `String`/`JSON.stringify` with no differing byte, and `print` and the record share it. Filed in passing: `round` rounds half away from zero in Rust and half toward `+inf` in the interpreter (issue #73). **`task` in C (2026-12-30):** the last declaration kind the C backend refused, and the refusal was a row rather than a boundary — a `task` here carries no concurrency semantics, the checker binds it in the same branch as a `fn`, and both kinds reach the emitters as `module.transforms`, so the sentence ("the C backend has no task scheduler") named a mechanism the language does not have and made the same program admissible on two engines and not the third. One row moved: `Task` left `refusedKinds`, joined `lowersKinds`, `loweredSummary` gained `task`, `docs/SUPPORT-MATRIX.md` regenerated. Evidence is behaviour, not the table: `tests/tasks.test.mjs` compares thirteen task programs (called from `main`, from another task, recursive, record and array parameters and returns, a `void` body, a `contract` that holds, `requires [net]`, called from a constraint and from an objective, `@derive Memo`) against the interpreter in both compiled backends, plus a broken clause (same sentence, empty stdout, exit 1) and the memo evidence line as text between the two binaries; the conformance kit gained the same obligation and the refusal table's test now asserts a task program is refused by nothing in C. Four of four claims fail with the row restored. Still refused, by name, in both compiled backends: `race`, `par`, `service` (all three lowered later — `race`/`par` in §1.36, `service` in §1.39). **`floor`/`ceil`/`round`: an `int` is an integer (2026-12-30):** issue #73 closed, and the last refused builtin that is not `push` lowered — the three builtins the checker types `int` disagreed in three ways at once: `round` rounded a half toward `+inf` in the interpreter (`Math.round`) and away from zero in Rust (`f64::round`) while C refused it; the interpreter printed `-0` for an `int`; and a result with no integer value had three answers (`floor(NaN)` was `NaN`, `0`, and — through a C cast that is undefined behaviour — `-9223372036854775808`; `floor(1e300)` was `1e300`, `i64::MAX`, the same UB value). One rule now: the nearest integer, ties toward `+inf` for `round`, an `int` exact in ±(2^53 − 1) — the range the checker already refuses literals outside — and a NaN or out-of-range result *refused* with one sentence from `src/int-range.mjs` in all three engines, because a saturated answer is a value the program did not ask for. C emits the rule (`eig_round`) and both compiled backends route every conversion through an `eig_int_*` helper, so no `double` is cast to `int64_t` where it can be out of range. Evidence: `tests/rounding.test.mjs` (466 arguments × three builtins compared as text in both compiled backends, a pinned rule table, ten refusal cases in three engines, and the disposition), six Rust goldens reviewed, SUPPORT-MATRIX regenerated | **`int` arithmetic stays in the range (2026-12-30):** §1.31 gave `int` one range and enforced it on every *conversion*; arithmetic was the other half, and one line was three programs — `print 4000000000 * 4000000000` printed `16000000000000000000` in the interpreter (a double past 2^53, so a value the type does not have), did not *compile* on Rust (`error: this arithmetic operation will overflow`, `#[deny(arithmetic_overflow)]` on by default) and printed `-2446744073709551616` in C, while `9007199254740991 + 9007199254740991` went the other way (the interpreter alone left the range). The rule is now the conversion rule applied to `+`/`-`/`*`: an exact result past ±(2^53 − 1) stops the program with `int arithmetic: '*' produced a value outside the int range ±(2^53 - 1)` from `src/int-range.mjs` (ESIR-v0.2 §1.32), because a saturated answer is a value the program did not ask for and three engines would have to agree on which wrong one to print. `/` stays a `real` operation and `%` cannot leave the range (a remainder is no larger than its divisor). Both emitters lower `int` arithmetic to `eig_int_add`/`eig_int_sub`/`eig_int_mul`, which test the bound in double precision — an in-range exact result is representable, an out-of-range one rounds to at least 2^53, so the test cannot miss and cannot fire falsely — and emit only the operators a program uses; `rustc` no longer sees an overflowing constant expression, so the build failure is gone rather than silenced (the helper, not `#[allow(arithmetic_overflow)]`). Evidence: `tests/int_arithmetic.test.mjs` (thirteen in-range forms compared as text in both compiled backends, seven refusals — literal, negated, through variables, and one *computed in a `while` loop*, so the claim is about arithmetic and not folding — the build claim for the program rustc used to reject, and a grid objective that still finds the same optimum), the same obligation in `tests/backend_conformance.test.mjs` as a corpus program and a per-backend refusal test, and 21 Rust goldens reviewed line by line (633 insertions, 255 deletions). With the three engine changes reverted, the refusal and build claims fail and the in-range ones pass — the shape of the claim. The slice also closed `%`'s other failure: a zero divisor that is a *literal* is a checker error (`ES0301`), but as a value it was three things — a reported error in the interpreter, a `panic!` with a frame and exit 101 in Rust, and a bare `i64 %` raising `SIGFPE` with no message at all in C. Both emitters now route `%` through `eig_mod`, which checks the divisor and stops the run with `integer modulo by zero` (one sentence, `src/int-range.mjs`) and exit 1, so a failure is a sentence rather than a signal; the kit's per-backend obligation covers it too. Boundaries stated in the section rather than implied: a failure *inside* a search is reported by the interpreter as an `Eigenstate '<space>': …` line and stops a binary at the same place — how every runtime failure in a search already behaves — and a bound or limit is folded at build time by shared code, not evaluated, so it is not this rule's business. **An index outside the array (2026-12-30):** the same three answers to a different question. `let a: [int; 3] = [1, 2, 3]` then `a[i]` with `i = 3` reported `index 3 is out of bounds for an array of length 3` in the interpreter (exit 1), the same words inside a panic frame in Rust (exit 101, plus a source path and a `RUST_BACKTRACE` note), and in C nothing at all: `a.v[i]` read past the struct, which is undefined behaviour that printed `0` and exited 0 on this machine. There is no third opinion there, only a memory read. The rule is one sentence from `src/array-bounds.mjs`, stderr, exit 1, in every engine, for a read, a write, a nested subscript, a subscript through a record field and an array of records — with the index and the length in it, because both are `int`s and §1.28 already guarantees three engines spell an integer identically. The interpreter's `checkIndex` takes its wording from the module; Rust's three `eig_index_*` helpers keep the bounds test and replace `panic!` with `eprintln!` + `exit(1)`; C gains `eig_index(i, len)` so a subscript becomes `a.v[eig_index(i, 3)]` and can no longer leave the object, with the length taken from the declared type of the level the path writer already walks, and the check emitted only for value indices — a constant index out of range is `ES0306` at build time, so programs that only write `a[0]` stay byte-identical. Evidence: `tests/index_bounds.test.mjs` (one program covering every subscript shape compared as text in both compiled backends; eight refusal programs — read, negative, write, nested write, record-field write, an index advanced past the end in a loop, one arriving as a parameter, a read of an array of records — each with exit status exactly 1 and stderr exactly the sentence, so the old Rust panic and the old C memory read each fail for their own reason; the C source checked for where the helper appears; and the checker's constant-index rule pinned as the boundary), the same obligation in the conformance kit as a corpus program and a per-backend refusal test, and sixteen Rust goldens reviewed (48 lines, all three helper bodies). The gate also found a build failure of the same shape as §1.32's: the Rust prelude's `eig_index_*` helpers were emitted on demand by a scan of transform bodies only, so a search objective that indexes an array literal (`minimize [9, 3, 7, 1][cfg.i]`) reached `eig_index_get` without it being declared and did not compile on Rust at all, while C (checking inline) ran it; the scan walks the module now, and that program is one of the claims. With the engine changes reverted, the refusal, helper and search claims fail and the in-range ones pass. `docs/SYNTAX-v0.2.md` also lost two entries from its "Known interpreter/native divergences" list — this one and the stale `i64`-overflow row §1.32 closed — because a closed divergence belongs in the spec, not in the list of things that still differ. **`min`/`max` on reals (2026-12-30):** the last entry in SYNTAX's "known divergences" list that was a *value* rule rather than a missing feature. `min`/`max` were three libraries: the interpreter's `Math.min`/`Math.max` are IEEE 754's `minimum`/`maximum` numbers (NaN propagates, −0 is below +0); C emitted `a < b ? a : b`, which returns the *second* argument whenever the two compare equal — so `min(0.0, -0.0)` was `-0` but `min(-0.0, 0.0)` was `0`, and a NaN in the first position lost to the second argument; Rust emitted `f64::min`/`max`, which ignore NaN by definition, so all four NaN cases answered with the other operand. The rule is the interpreter's, because it is the only one of the three that is a rule: NaN propagates in either position, the two orders of the two zeroes agree, and ordinary values are untouched (an `int` has neither a NaN nor a −0, so `i64::min`/`max` remains the int path, and the checker widens a mixed call to `real` before an emitter sees it). Both emitters now carry the two tests — NaN, then the double-zero case, then the comparison — with Rust's helper emitted only for a program that uses it, and `f64::min` unreachable from a program. Evidence: `tests/minmax.test.mjs` (eighteen special values crossed with each other in both argument orders plus sixty seeded pairs — 1,536 `min`/`max` calls compared line by line as text in both compiled backends; eighteen pinned expectations, both orders of both zeroes included; and the int path unchanged); two Rust goldens reviewed (33 lines). With the emitters reverted the agreement and pinned claims fail and the int claim passes. SYNTAX's divergence list is down to `race`/`par`. **The journal primitives (2026-12-31):** `admit` and `refuse` were the last statements whose meaning existed in one engine — the interpreter bound the admission and recorded the refusal, both native backends refused the statement by name (`does not yet lower: admit`), and the interpreter's `erasure_sites` carried `admit`/`refuse` keys no binary could report. Both emitters now run the interpreter's rule: `admit x = e` binds (the checker lets the body use the name) and charges **one bit** at site `admit` whatever the value's width, `refuse x = e` evaluates `e` for its effects and binds **nothing** (a later use of the name is `ES0201` in every engine) and charges one bit at `refuse`, and an admission in a loop body gets no `loop_let` slot because that rule is per statement kind (docs/ESIR-v0.2.md §1.35). The printed document names both sites, the same eight keys the interpreter's report carries. The slice also found a parser bug it had to fix to write its own corpus: `parseAdmit` took *any* identifier after the expression as a unit suffix, so `admit d = i + i` followed by `total = total + d` was read as `admit d = (i + i) total` and failed at the `=` — a statement unparseable in an ordinary loop body. A suffix is now a known unit on the statement's own line, the rule the number lexer already states for `0 s`. Evidence: `tests/admission.test.mjs` (seven agreement programs — ints, reals, bools, strings, records, rebinding, an admission in a `while` and a `for`, a refusal of a call whose effect must survive, two admissions in a function called twice — compared as stdout *and* as a parsed erasure document across all three engines; the one-bit-versus-width contrast; the `ES0201` rule; the support record losing exactly two rows; the emitted charge lines); three parity rows plus the two sites in `SITES` in `tests/erasure_parity.test.mjs`; `tests/erasure_parity_corpus.test.mjs` comparing the sites over the whole example corpus instead of excluding them; a seeded differential shape `admission` that replaced `admit` in the refusal shapes (now `observe`/`fit`/`service`); and `tests/native_parity.test.mjs`'s refusal test restated on `observe`. With the emitters reverted, three of the five claims in `tests/admission.test.mjs` fail — the support record, the emitted charge lines and the three-engine agreement — and both erasure-parity binary claims fail; the two claims that keep passing are the interpreter's own rules (the one-bit charge and the `ES0201` rule), which is the shape of the claim: the new behaviour is the binary side. SYNTAX §4.11 is the new rule. **`race`/`par`: a scan and a sequence (2026-12-31):** the last entry on SYNTAX's divergence list, and it was not a value rule or a missing feature — it was a construct with no rule. Both native backends refused the statements by name; the interpreter ran them, but the interpreter's answer was an artefact of promise scheduling: `runRace` started every branch before any finished (its `settled` flag never fired, so `race` ran every branch and was a synonym for `par`), and `runPar` interleaved two chatty branches as `1 2 1 2` where a sequence prints `1 1 2 2`. The rule now: `par` runs every branch **to completion, in source order**; `race` runs the same sequence and stops **between** branches at the first that *succeeds* — a value that is neither `false` nor nothing, so a `bool` branch wins on `true`, any other value wins outright, and a void call never wins. No preemption: a branch runs to completion or does not start. Both are statements (the parser admits them only where a statement goes), so the whole observable is which branches ran — which is what the corpus compares. Both emitters emit one guarded step per `bool` branch and drop the branches after a statically-decided scan; the interpreter's `runRace`/`runPar` are loops now, not `Promise.all`. Evidence: `tests/concurrency.test.mjs` (five claims — the support record lost exactly two rows, pinned outputs for the short-circuit and the sequence, the parser rules that keep the constructs value-less, the emitted shapes, and seven agreement programs compared as text across interpreter, Rust and C), the same ordering rule as an obligation in the conformance kit, a seeded differential shape `concurrency`, and two support-matrix tests restated from refusal to lowering. With the emitters reverted every agreement claim fails at the compile step; with the interpreter reverted the pinned `par` claim prints `1 2 1 2`. **SYNTAX's divergence list is now empty**, and both documents say what that does and does not mean: every construct the checker admits runs in every engine, while `observe`/`fit`/`provide` are still *refused* by name — a refusal is a backend saying "not yet" in one sentence; a divergence was two engines disagreeing about a program both accept. **Services, lowered (docs/ESIR-v0.2.md §1.39):** the last kind on that refused list that the interpreter had been *running* all along — a `service` is a named group of methods behind a capability gate, and the gate is the checker's (`ES0502` at the call site, before either engine runs, repeated by the interpreter's runtime registry), so refusing the declaration was not a boundary: it made a program admissible on one engine and not the others while the method bodies were identical. Each method is now emitted once under a mangled name (`eig_svc_<service>_<method>`, collision-free because user identifiers may not start with `eig_`) and an IR `svcmethod` lowers to a direct call — Rust a plain `fn`, C a prototype plus a `static` body, because two methods of one service may call each other. The slice's real work was a resolution, not a printer: inside `db.a`, a bare `b(x)` names `db.b` (the interpreter binds siblings into the method's environment and looks there first), and only one of the three places that resolve names knew it — the lowering emitted `call b` (rustc: `cannot find function 'b'`) and §1.38's effect fold recorded it as an unknown function, dropping a `print` inside the sibling from every caller's closure. The differential fuzzer found the first: `service` left the `effects` refusal shape and became a `service` shape that compares. Evidence: `tests/service_lowering.test.mjs` (seven claims — the support record moved and only that row did; six corpus programs compared across interpreter/Rust/C including a `requires [net]` body, mutual recursion, records, arrays, `void` and a service call inside a search objective; a method body's `admit`/rebind/element/`refuse` charging the same 130 bits in both binaries; `ES0502` plus the interpreter's runtime refusal on the same unchecked program; the emitted shape; no inlining; and the sibling resolution in the IR, the effect closure and the text), two new rows in the conformance kit's shared corpus, `examples/service_gate.es` (prints `2 8 10`, erases 2 bits in all three engines), and `docs/SUPPORT-MATRIX.md` changed in exactly four rows. `svcmethod` stays an IR-only kind with no matrix row: the grammar's node is a `Call` on a `Field`, and an IR-only key would be a dead key. **`scope` bodies run in every engine (docs/ESIR-v0.2.md §1.40):** the last executable top-level block neither binary could execute — and it was not a boundary, because the checker type-checks the body with `held` narrowed to the grant and the interpreter ran it. One function per scope (`eig_scope_<name>`) is emitted and called from `main` after the stores open and before the user's `main`, in source order: that is the interpreter's order (bind, scopes, main, searches), and a function rather than an inline block is what the interpreter's copied environment gives a body, so its `let`s cannot be read after it. Two rules fell out and are stated in the docs: a scope with no `capability` clause holds *nothing* (authority narrows, it does not inherit — a `fn` with no `requires` does inherit), and a runtime failure inside a body is now fatal in all three engines (the interpreter used to report the error and then run the next scope and `main` anyway, printing lines no binary prints). Evidence: `tests/scope.test.mjs` (6 claims — support record plus the IR carrying the body, six agreement programs including an empty body with no `main` and a search after `main`, 450 bits at the same six sites in both binaries, `ES0502` naming the scope plus the interpreter's runtime refusal, no leaked binding plus the emitted shape, and the fatal-failure rule), a conformance-kit row, a seeded `scope` differential shape, `examples/scope_audit.es` (`6 7 notes main`, 65 bits), and `capability_scope.es` moving from the refusal table into the snapshot corpus. Falsifiers: restoring the row fails 5 of 6, dropping the Rust emission 4 of 6, emitting the bodies after the aggregate renderers fails to compile (`cannot find function eig_put_N`), and reverting the interpreter rule fails exactly the fatal claim. |
| **M2 — Resource-aware execution** | Calibrated cost model on one workload whose ranking matches measurement; footprint budgets measured for three classes | **Done (2026-12-30):** `measure` driver and Rust/C profiles; canonical orbital `work_model` calibrated with provenance (`calibration: "affine-held-out"`, ES0408) from the benchmark-local affine fit — held-out ranking matched measurement (32 agreements / 0 contradictions); footprint budgets measured for all three classes (`bench/footprint.mjs`) — evidence met via C on 13 of 13 cases (fn + record + memo lowering landed 2026-12-30; every corpus case lowers in C), kernel and minimal CLI met via C (evidence modes), over via Rust throughout. Energy wiring remains open under I5, but the measurement half landed 2026-12-31: `measure --energy` reads a RAPL package counter around each run and reports joules minus a measured idle baseline (`src/energy.mjs`), refusing — by name and with the paths probed — on a host without a counter (this sandbox), reporting `below_counter_resolution` rather than `0 J` when the counter does not move, and never converting a `hwmon` power sensor. The timing calibration is wall-time-only and machine-scoped by its provenance, and `minimize energy` is still refused (`ES0409`) — now because energy is a property of a run and not of a configuration, with the fix naming the logical-work declaration to use instead. The calibrated joules-per-work model remains the open piece. **Erasure accounting is no longer a stub (2026-12-30):** the Landauer numerator is now counted from the *declared type* at every destructive write (64-bit `int`/`real`, 1-bit `bool`, N × element for arrays, field sum for records, tag for enums; a fresh binding is free, a rebinding or element write is charged), reported under `calibration: "declared-width"` with a per-site breakdown and an `unaccounted_erasures` count so a gap is visible instead of guessed. Energy remains unmeasured, so `efficiency` stays `null` | **F1 Crucible corpus + footprint** (sequence step 1) |
| **M3 — Universal incremental** (“compute only what changed”) | ≥10× fewer recomputed nodes on a *real* workload (target); reuse counters in evidence | **Partial, framing demoted:** I2 slice 1 (constraint pruning) shipped experimentally — 32× nodes on a derived workload, **1.0× on canonical orbital; the pre-registered <2× falsifier fired** (ARCH §8). **Slice 2 (subexpression memo) shipped 2026-12-30 and widens the negative:** across 17 workloads the median reduction is 1.00×, thirteen of fifteen real workloads reuse nothing, the two that gain are 1.56× (budgeted) and 1.71× (Pareto) and gain *within* a configuration, not across configurations — so the falsifier fires again and the gate stays closed. Slice 3 (demand-driven causal recomputation) unbuilt | Slice 3 only when Experiments B/C show real locality; cross-workload harness via F1 |
| **M4 — Laws & obligations** | `quantity`/`budget`/`law` enforced; one invariant drives a search; contracts discharge beyond runtime checks | **Partial:** quantity/budget/law shipped; budget and contract runtime-checked in **all three engines** — the C backend lowered the contract clauses and then the budget counter on 2026-12-30 (same sentence from `src/contract.mjs` / `src/budget.mjs`, exit 1, wrapper outermost over the memo wrapper; the counter is one program-wide static), closing its last named M4 refusals; the last thing it refused *around* the counter, the `certify` strategy, left the refusal list on 2026-12-31 (`src/codegen/c_certify.mjs`, `tests/certify_c.test.mjs` — the C certificate equals the interpreter's field for field); its transcendental half followed (docs/ESIR-v0.2.md §1.42: `exp`/`log`/`sin`/`cos` enclosures ported from `src/interval.mjs` over the fdlibm endpoints, compared bit for bit on 68 interval/rule pairs), and its constrained half closed on 2026-12-30 (§1.43: HC4 inverse propagation over a node table both compiled backends now share — `src/codegen/hc4-ir.mjs` — plus the six-round bisection, with the reference's commit rule for `narrowed`/`revised`, which caught a counter divergence the native backend had carried since §1.13); `examples/certified_beam.es` is a three-engine certificate now, compared on the full record, and the profile read that had been the last refusal inside a certified search went the same day (§1.44: a profile is a compile-time constant, so its enclosure is a point) — `certify` in C now refuses exactly what `certify` in Rust refuses; interval discharge fragment shipped for branched arithmetic (`src/discharge.mjs`); `store` followed on 2026-12-31 — the C backend carries the chain (`src/codegen/c_store.mjs`), so the same log file is written, verified before `main` and refused with the same four sentences by **all three** engines (docs/ESIR-v0.2.md §1.23; byte-identical files in `tests/persistence.test.mjs`, and the obligation is in `tests/backend_conformance.test.mjs` so a third backend owes it too) | **F6 effect totality**; path-sensitive/call-graph discharge only behind a workload the fragment cannot decide (§10 Q3) |
| **M5 — Representation evolution** | One *structural* realization beats every hand-written candidate on the declared objective, carrying a witness | **Exit test MET (2026-12-30), with its caveat stated in the same breath.** Three distinct structural workloads pass I4 (`src/structural.mjs`, `npm run structural:gate`, `tests/structural_gate.test.mjs`), each recomputed independently in JS, reproduced by interpreter *and* C, and each required to reject a declared mutation of its own winning realization: **cell partition** 446 vs hand-written 666/672 (differential 3.6e-15 at 1e-9; widen the kernel and the winner moves 3 → 4); **hash-bucket index** 352 vs 384/496/2080 (answers identical over all 64 queries; truncate the bucket scan and the winner retreats to the perfect hash); **tolerance-bounded series prefix** 19 vs 65, with the author's round 16 *refused* by the analytic tail bound 7.6e-6 ≤ 1e-5 (tighten the tolerance and the winner moves 18 → 32). The caveat: each structural *family* is author-declared — the search supplies the member no author wrote (interior optimum at 32 buckets; depth 18 where authors write 16 or 64). **Journal recording closed (2026-12-30)**: `src/structural-witness.mjs` + the `structural-workload` verifier make each structural witness promotable — domain, differential and analytic bound recomputed, payload executed to reproduce the claimed member (`tests/structural_witness.test.mjs`) | **F3 fidelity morphism with ε**; a fourth structural workload only if it is structurally different in kind |
| **M6 — Adaptive systems** | A workload improves its realization across runs, offline, with admission records | **Partial — first evidence (F4 L1 landed):** finite loop improved the incumbent rk4@4000 → rk4@1000 across generations, offline, with journal admission records; gate remains open (one finite run, one workload — not yet adaptive operation). **L2 landed in two slices (2026-12-30) and its exit test is MET** (`bench/evolution_operators.mjs`): the policy is over three roles (`shrink`, `grow`, `swap`) that two L1 landscapes bind to their own typed operators. Orbital (boundary optimum): credit → `shrink`, adapted `[6, 1, 1]` reaches rk4@500 in 14 evaluations vs 18; structural bucket index (interior optimum, 352 operations at b32): credit → `grow`, adapted `[1, 6, 1]` reaches b32 in 24 evaluations vs 28. Distinct dominant roles, so the driver reports `exit_test_met: true` — and the earlier same-profile negative is recorded in its history rather than papered over. Starving the grow role leaves the structural loop short of the optimum (tested). **L3's gate landed 2026-12-30** (`src/meta.mjs`, `bench/evolution_l3.mjs`, `tests/meta.test.mjs`): frozen admissible set/admission rule/seeds, gated objective/fitness ordering, digest-pinned meta-constraint, shipped orderings and invariants — one ordering change admitted (b32 352 → b8 496 work, 1.409×), eleven refusals exercised, admissible set unchanged; **exit test MET 2026-12-30** (`bench/evolution_l3_exit.mjs`: the loop's own admissions imply the 1.091× ceiling, b32 352 → b16 384, and a stricter `strict-work` document refuses the same proposal) | L3 only under versioned invariant meta-constraints (gate landed 2026-12-30, exit test MET on one landscape; adaptive contract evolution still out of scope); knowledge-base fields at the second admitted discovery; a third landscape only if it differs in geometry, not in constants |
| **M7 — Open-ended evolution** | Sustained novelty under fixed rules (heredity, variation, selection, isolation, novelty measure) | **Not started; no completion date promised** | Capability-isolated organism execution + novelty measure; L2–L4 only behind L1 evidence (FRONTIER App. A.1) |

### Live falsifiers (pre-registered; if triggered, the claim is withdrawn, not reworded — ARCH §16)

1. Bit-parity breaks under the admitted pipeline → I3 restricted to `exact`.
2. <2× recomputed-node reduction on two real workloads → I2 stays an
   optimization, not a pillar (**already triggered once** on canonical
   controls; hence “demoted” above).
3. No structural discovery beating hand-written candidates on three
   workloads → I4 demoted to a research note.
4. Any footprint budget met only by regressing time → budget withdrawn.
5. Any promoted candidate failing a declared obligation → promotion suspended.

## The execution sequence (what happens next, in dependency order)

0. **Baseline (done).** Cleanup + full suite green (above): the
   native-parity number is recorded with commit, toolchain and date, per
   FRONTIER Appendix B.4's counting rule.
1. **F1 — Crucible corpus + footprint (M2 exit; regime A).** Starter corpus:
   orbital + matrix-multiply + causal-dependency workloads (then expanding
   to the ARCH §13 list — sparse algebra, N-body, ray tracing, compression,
   crypto, memory/cache, concurrency, cognition, evolution, simulation —
   as baselines land); optimized Rust baselines; four size definitions ×
   all profiles; dimensions `(T, M, E, B, I, V)` reported separately, never
   collapsed. Targets (not claims): kernels within 0.9–1.1× optimized Rust;
   class budgets ≤16 KiB kernel / ≤32 KiB minimal CLI or embedded / ≤64 KiB
   scientific / ≤128 KiB with evidence — each with its timing; incremental
   check <100 ms on the example corpus (ARCH §13; falsifier >1 s on 1 kLOC).
   *Status:* starter corpus landed 2026-12-30 (`bench/corpus.json` +
   `bench/crucible_corpus.mjs`, 3 workloads × default/small profiles +
   hand-Rust counterparts where named; parity pass on all). First measured
   table (sandbox Xeon, rustc 1.88.0 via @rustbin): definition-1 (stripped)
   `small` binaries 340,640–393,976 bytes — **KiB budgets not yet met**,
   Rust-runtime dominated; native medians within ~1.3× of hand-written Rust
   counterparts. *Expanded 2026-12-30:* + `nbody-integrator` (8-particle
   softened gravity searched over (integrator, steps); the 3e-5 relative
   energy-drift bound prices euler out — 4.7e-5 at 10 steps, 3.2e-3 at 100 —
   leapfrog/10 wins among 18/34 admissible sampled configs) and
   + `sparse-matvec` (CSR vs dense checksum equality, integer-exact;
   searched row blocking). Each carries a hand-written Rust counterpart;
   parity pass at default/small profiles (sandbox, rustc 1.88.0 via
   @rustbin, `--runs 3`: small builds 336,544–340,640 bytes; native medians
   within ~2× of the counterparts — parity, not speedup, is the claim).
   Corpus is now 5 workloads. *Expanded again 2026-12-30:*
   + `raytrace-render` (recursive ray tracing over fixed arrays searched
   over (bounces, samples) against an in-program reference render; the
   0.08 profile tolerance prices flat shading out at every sample count —
   winner {single, 2} at work 384, 6/12 admissible; hand-Rust counterpart
   mirrors the trace/sample/checksum order exactly). Parity pass at
   default/small (sandbox, `--runs 3`: small build 340,640 bytes, median
   2.84 ms vs counterpart 2.02 ms). Corpus is now 6 workloads. *Expanded
   again 2026-12-30:* + `compression-codec` (greedy LZ tokenizer over a
   formula-defined 256-symbol message, searched over (window,
   min_match); objective is declared encoded bits, constraints are an
   exact lossless round-trip checksum and a 16384 work cap that prices
   the widest window out despite its smaller 470-bit encoding — winner
   {standard, 2} at 529 bits, 10/15 admissible; hand-Rust counterpart
   mirrors the tokenizer/decoder exactly). Parity pass at
   default/small (sandbox, `--runs 3`: small build 361,208 bytes, median
   5.86 ms vs counterpart 2.72 ms). Corpus is now 7 workloads. *Expanded
   again 2026-12-30:* + `crypto-cipher` (16-bit-half Feistel cipher over
   a fixed 32-bit plaintext, searched over (rounds, round-function
   strength); constraints are exact decrypt-after-encrypt inversion
   and a 320-of-1024 bit-diffusion bar that the light round function
   never reaches at any round count — its diffusion plateaus below
   ~305 — so the winner is {rounds:2, heavy} at work 10, diffusion
   432, 7/16 admissible; hand-Rust counterpart mirrors the cipher with
   native u32 ops). Parity pass at default/small (sandbox, `--runs 3`:
   small build 365,304 bytes, median 7.25 ms vs counterpart 2.23 ms).
   Corpus is now 8 workloads. *Expanded again 2026-12-30:*
   + `memory-cache` (tiled 5-point stencil over a 16x16 grid, searched
   over (tile shape, loop order) under an in-program simulated
   direct-mapped cache — 16 sets x 4-word lines, write-allocate;
   objective is simulated misses (a declared model, not a hardware
   measurement), constraints are an exact weighted-checksum match
   against the naive stencil and a 650-miss budget. Row-major order
   wins everywhere (its three live rows fit the 64-word cache) and
   tiling only re-reads halos: winner {none, ij} at 575 misses,
   ij-only admissible set 3/6; hand-Rust counterpart mirrors the
   touch sequence exactly). Parity pass at default/small (sandbox,
   `--runs 3`: small build 344,736 bytes, median 4.61 ms vs
   counterpart 3.64 ms). Corpus is now 9 workloads. *Expanded again
   2026-12-30:* + `simulation-diffusion` (explicit heat diffusion on
   an 8x8 grid to fixed physical time T = 1.2, searched over step
   count; the executable constraint is pointwise fidelity to an
   in-program fine-step reference field within profile tolerance
   0.008 — measured first: a blow-up check would be vacuous on this
   smooth bump at this T (final max |u| < 0.40 at every step count,
   coarse included), so accuracy, not stability, is the binding
   constraint; deviation falls monotonically 0.171 -> 0.0017 over
   steps 2..24, winner {steps:9} at work 324, 12/17 sampled
   admissible; hand-Rust counterpart mirrors the update and its
   floating-point operation order exactly). Parity pass at
   default/small (sandbox, `--runs 3`: small build 340,640 bytes,
   median 2.98 ms vs counterpart 2.01 ms). Corpus is now 10
   workloads. *Expanded again 2026-12-30:* + `cognition-perceptron`
   (LMS linear learner over a fixed two-cluster synthetic task —
   16 train / 8 held-out points, signal in the first four features,
   two distractors — searched over (epochs, features); executable
   bars are a perfect 16/16 train fit and >= 7/8 held-out. Measured:
   two features ceiling at 14/16 train at every epoch count; four
   features fit perfectly from epoch 1 (held-out 8/8 at epoch 1,
   eroding to 7/8 thereafter); six features also fit perfectly but
   never exceed 7/8 held-out at 1.5x the per-epoch work — winner
   {epochs:1, features:f4} at work 64, 24/36 admissible; hand-Rust
   counterpart mirrors the trainer exactly). Parity pass at
   default/small (sandbox, `--runs 3`: small build 344,736 bytes,
   median 2.72 ms vs counterpart 2.34 ms). Corpus is now 11
   workloads. *Expanded again 2026-12-30:* + `concurrency-interleaving`
   (deterministic two-worker read-modify-write interleaving simulator
   over a shared [int;16] array — an executable schedule model, no
   claim about real threads — searched over (micro-op quantum, first
   worker); the executable constraint requires the interleaved final
   state to reproduce the serial reference checksum exactly, under a
   quantum cap of 4. Correctness is schedule-phase luck, not monotone
   in the quantum: ba is serialisable at every quantum 1..6, ab loses
   updates at quanta 4 and 5; winner {chunk:4, order:ba} at work 96,
   7/12 admissible; hand-Rust counterpart mirrors the scheduler
   exactly). Parity pass at default/small (sandbox, `--runs 3`: small
   build 361,208 bytes, median 2.38 ms vs counterpart 2.10 ms). Corpus
   is now 12 workloads — every ARCH §13 domain (orbital, matmul,
   feasibility, N-body, sparse, ray tracing, compression, crypto,
   memory/cache, simulation, cognition, concurrency) has a workload.
   *Footprint budgets measured 2026-12-30* (`bench/footprint.mjs` +
   per-workload `evidence_budget` in corpus results): evidence class
   ≤128 KiB met via the C backend where it lowers (14,536–14,608 B,
   no slower than Rust small); Rust small over budget at
   336,544–393,976 B on all 13 cases; kernel ≤16 KiB met via C
   (14,520 B, evidence:none), minimal CLI ≤32 KiB met via C
   (14,544 B, evidence:on-request) — both over via Rust.
   *Unblocks:* every magnitude claim in the ambition.
2. **F6 — Effect totality (M0/M4 support; regime B).** Checker-derived
   effect sets per transform (`f : A → B ! ℰ`); gated calls must be ⊆
   held capabilities; support refusals derived from effect/status records.
   *Status:* derivation landed 2026-12-30 — ESIR transform records carry
   own-body `effects`/`serviceCalls` plus transitive
   `effectsClosure`/`serviceCallsClosure` folded over the call graph
   (fixpoint, cycle-safe); expression-position `replay` records an effect;
   the `effects` obligation and `eigenstate esir` print the closure, and
   `summary.transitiveEffectClosures` counts transforms whose closure
   exceeds their own effects (docs/ESIR-v0.2.md §1.1, §3). Capability
   coverage stays the checker's per-hop ES0502 rule; native refusal by
   name unchanged. *Totality and measurement landed 2026-12-31:* the
   classification is a closed data table (`src/effects.mjs`: ten effects
   with sinks, statement/expression tables, explicit pure lists) and
   `assertEffectTotality(GRAMMAR_KINDS)` — called by `buildEsir` before it
   walks — refuses a kind in neither table, a kind in both, a table entry
   the grammar lacks, and an effect outside the vocabulary; the engine's
   half is a runtime trace (`report.effects`, opt-in), every executed
   effect attributed to `scope:<name>`, else a transform, else
   `(top level)`; and `bench/effects_sweep.mjs` compares the two over the
   corpus, exiting 1 on any effect performed but not derived. Scope bodies
   — executable code that is not a transform — gained
   `effects`/`effectsClosure` because the sweep found them unclaimed
   (docs/ESIR-v0.2.md §1.24). The `f : A → B ! ℰ` surface notation landed
   with §1.38 (below).
   *Coverage landed 2026-12-30 (docs/ESIR-v0.2.md §1.37):* the corpus
   exercised two of ten effects, which meant eight derivations were tested
   by nothing — and a tracer that never fires for an effect is
   indistinguishable from one with nothing to do. The sweep now gates the
   converse direction (every name in `src/effects.mjs` must be performed by
   some program it ran) on the default corpus, reports a per-effect list of
   the programs that perform it, and prints the skipped programs with their
   reasons. Closing the gap found a real defect the old sweep could not see:
   `print replay log` **performed** `replay` and the trace did not record it,
   because only the statement form called `recordEffect`; observed ⊆ derived
   cannot notice an effect that is never observed. The corpus gained
   `examples/journal_and_scan.es` (`admit`/`refuse`/`race`/`par`, lowering in
   all three engines) and `bench/workloads/effect_vocabulary.es`
   (`observe`/`fit`/`provide`, record-only), and `observe`'s unit suffix got
   the same same-line rule `admit` needed (§1.35) — the corpus is what
   writes two statements in a row.
   *Declared effects landed 2026-12-30 (docs/ESIR-v0.2.md §1.38):* the
   surface notation is now syntax — `fn f(x: int) -> int ! {print}` on
   `fn`/`task`, after the return type and any `requires` list, names the
   ten-effect vocabulary. The checker derives each body's effects (own plus
   the call graph, including service methods) and refuses an effect the
   declaration omits (`ES0801`, naming the callee the effect arrives
   through) or a word outside the vocabulary (`ES0802`, with the list);
   `! {}` and no annotation are different claims (`[]` vs `null`); a
   superset is legal because a declaration is an *interface* — callers fold
   the declared set, not the callee's body, so a body that becomes quieter
   cannot silently loosen its callers. Service methods enter the fold: they
   never declared anything, and their effects were missing from every
   caller's closure (a body could print through `db.get()` while the
   derivation said it could not), which the corpus now exercises because
   `effect_vocabulary.es` performs `observe` only inside a service method.
   `effectsClosure` is the fold with `assume = declared ?? derived` in both
   implementations (checker and IR, cross-checked over the corpus); the IR
   carries `declaredEffects`, `esir` prints a `declared:` line, and lineage
   digests fold `effects: null` to nothing so earlier programs keep their
   hashes. Both backends erase the annotation — byte-identical emission.
   *Unblocks:* the demand-driven runtime (§9 of FRONTIER App. A) — you
   cannot include only reachable facilities until reachability is checked,
   and reachability is now stated *and* verified per function.
3. **F3 — Fidelity morphism with ε (M5; regime B).** Appendix-B pair grows
   a `tolerance ε` witness: interval-enclosed max deviation over the
   declared domain, promotion requires measured ≤ ε.
   *Status:* slice landed 2026-12-30 — the witness bound is now the worst
   per-cell total over declared domain boxes (cells between consecutive
   spec values): analytic Newton term enclosed per cell (`a_hi·tol`), RK4
   term the labelled step-halving estimate at cell vertices, and
   outward-rounded interval enclosures of the conversion/advance maps
   recorded per cell in `bound.enclosure.boxEnclosures`, recomputed and
   containment-checked (against the point maps at vertices) by the shipped
   verifier. Measured bound 2.3e-8 km at ε = 1e-4 km on the canonical
   spec; ε below the measured bound is refused by name (verifier and CLI).
   Open: a rigorous interval enclosure of the RK4 truncation term over D —
   the halving term is the bound's only non-enclosed input.
4. **F2 — Degraded-mode spacecraft example (any time; regime B).** Existing
   syntax only: one semantics, full/reduced/safe-mode `profile` rungs,
   `budget` counting, evidence showing which rungs admit candidates.
   Flight-critical vs experimental separation is the acceptance premise.
   *Status:* landed 2026-12-30 (`examples/degraded_modes.es` +
   `tests/degraded_modes.test.mjs`): nominal 94/357 admissible (winner
   8 panels / medium / tilt 0.125, work 92.5), reduced 96/357
   (7 / medium / 0.25, 83), safe 0/357 — the flight-critical refusal as an
   evidence record, not a crash; interpreter ⇄ native evidence identical
   record-for-record including reuse counters; the 1200 program-wide
   budget covers 1071 evaluations across the three rungs, and a shrunken
   envelope stops the run with the budget sentence. *Certify deviation:*
   FRONTIER F2's "`certify` where the space is continuous" is not used,
   for two stated language reasons — ES0403 refuses a budget beside
   `certify`, and ES0402 cannot enclose user-function calls (both cited
   in the example header). The continuous tilt is grid-sampled under
   `optimal_over_sampled_points`; the safe rung's whole-space sentence is
   exact arithmetic instead (12·200·cos0·0.4 = 960 W < 1200 W load).
5. **F5 — CEGIS spike (research label; M5-adjacent).** Discharge refutations
   (`ES0406`) become narrowing constraints for the next candidate space.
   Demote to a research note if node counts don’t fall.
   *Status:* spike landed 2026-12-30 and **passes its exit test**
   (`src/cegis.mjs` + `tests/cegis.test.mjs` + `bench/cegis_spike.mjs` /
   `npm run cegis:spike`): partitioned discharge of the spike law
   (`x + y <= 12` over [0,10]²) yields 85 refuted / 67 proved / 104 open
   leaf boxes at a 256 cap; feeding the refuted boxes back as exclusions
   evaluates strictly fewer candidates to the identical admitted result —
   resolution 16: considered 289 → 198 (91 skipped, all law-inadmissible),
   resolution 32: 1089 → 738 (351 skipped); admissible counts and winners
   unchanged at both resolutions, narrowing shown in the evidence record
   (`narrowing: {refutedBoxes, skippedConfigurations, boxes}`). Opt-in via
   `evaluateProgram(ast, { excludeBoxes })` only — no syntax, default path
   and native parity untouched; `certify` refuses the option by name.
   Remaining outside the spike: a language-level way to request narrowing,
   and narrowing for certify searches (certify prunes internally already).
6. **F4 — Evolution loop, meta-evolution L1 (M6 first evidence; regime C).**
   Fixed population rules over `.es` candidates; typed variation operators;
   admission via the existing promotion journal; kill reasons logged;
   novelty by a declared digest-distance rule. The promotion journal +
   lineage closure are the seed of the assessment’s **computational
   knowledge base** (§7.4: problem structure, witnesses, validity domains,
   failure conditions, provenance); validity-domain/failure-condition
   fields are added to candidate records when the *second* admitted
   discovery lands — a knowledge base with one entry is a log, and is
   labelled as such until then. L2 (operator evolution),
   L3 (objective/environment evolution under invariant meta-constraints),
   L4 (ontology) stay gated behind L1’s exit test occurring once.
   *Status:* L1 landed 2026-12-30 (`bench/evolution_loop.mjs`,
   `npm run evolution:loop`, `tests/evolution.test.mjs` in the full suite).
   Finite run (4 generations, population 6, ≤200 evaluations, declared
   seed): fitness is externally measured (printed position vs the analytic
   model, ε = 1e-3 km), variation is three typed operators on the genome
   {integrator, steps}, admission is journal promotion on strict fitness
   improvement only. **Exit test passed:** admissions rk4@4000 (seed) →
   rk4@2000 → rk4@1000 (error 6.5e-10 km); the last two were outside the
   author's generator (seeds rk4@4000/euler@4000), proven by journal
   lineage. 26 dispositions logged (kills: error-over-eps 5,
   duplicate-semantics 8); novelty (declared behaviour-digest distance)
   0.94 / 0.875 on the outside-generator admissions; deterministic under
   seed across runs and execution modes. Journal semantics stays invariant
   across realization promotions (position at 1e-6 km rounding — the
   promotion rule); loop dedup/novelty use exact behaviour digests.
   L1's exit has now occurred once, so L2 is ungated in principle;
   **L2 slice 1 landed 2026-12-30** (`bench/evolution_operators.mjs`,
   `npm run evolution:operators`, `tests/evolution_operators.test.mjs` in the
   full suite): the operator *policy* is evolved instead of the operator set
   being fixed. One policy = one integer weight per typed operator; L1's
   author-written choice is the uniform `[1, 1, 1]`. Each meta-generation is a
   complete L1 run with the same seed, budget, workload and admission rule —
   only the weights differ — so L2 cannot touch the objective, the admissible
   set, the fitness ordering or the seeds (L3's territory, still gated).
   Adaptation is declared and integer-valued: an admission credits its
   operator with the relative fitness improvement over its parent
   ((parent.steps − child.steps)/parent.steps), weights move
   credit-proportionally (`α = 2`, spread 3), stay within `[1, 6]` each and
   `≤ 12` total, and **no operator is ever extinguished** (a policy that could
   delete an operator can lock itself out of the only mutation that would have
   helped, and this loop has no mechanism to notice). No credit anywhere means
   no signal: the policy does not move.
   *Measured (default budget, seed 0xC0FFEE):* the uniform baseline reaches
   rk4@1000 in 18 evaluations; the adapted policy `[6, 1, 1]` reaches
   **rk4@500 in 14** — a strictly better incumbent for fewer evaluations.
   *Exit test for L2 (stated in the driver):* on ≥ 2 declared workloads an
   adapted policy reaches the baseline's incumbent for strictly fewer
   evaluations or a strictly better incumbent for the same budget, the policy
   is one no author wrote, **and the workloads reward different operators**.
   **Workload two landed 2026-12-30** — the loop now takes a declared workload
   (`bench/evolution_loop.mjs`: case constants + tolerance, rendered from the
   same template so the default stays byte-identical), and two are declared:
   the Appendix B case and an eccentric case (a = 26560 km, e = 0.7, 3600 s).
   *The first measurement was a negative, and it was the useful part:* on both
   workloads the credit landed on `steps-halve` and nothing else, the adapted
   policy was `[6, 1, 1]` for both, and the driver reported
   `exit_test_met: false — blocked_by: workloads_share_one_credit_profile`.
   Two copies of one signal are one measurement; the workload count was unable
   to fake generality.
   *Why the second operator could not pay there:* fitness is step count and
   admissibility is `error ≤ ε`, so a higher-order integrator dominates at
   equal cost (rk4 beats Euler at every step count, and a symplectic method wins
   on *energy drift*, not on position at a fixed time). Halving is the only
   mutation that can produce a strictly cheaper admissible genome.
   **L2 slice 2 (2026-12-30) — exit test MET.** A second L1 landscape
   (`bench/evolution_structural.mjs`, `npm run evolution:structural`,
   `tests/structural_landscape.test.mjs`) searches the M5 hash-bucket index,
   whose optimum is **interior**: counted work is 496 (b8), 420, 384, 360,
   **352 (b32)**, 368, 384 (b64) — worse on both sides. The author's generator
   is what a person writes (b8, b16), so every improving step is
   `buckets-finer`. The policy is now declared over three **roles**
   (`shrink`, `grow`, `swap`), each landscape binding them to its own typed
   operators, so one rule is compared across both:
   * orbital (boundary optimum): credit → `shrink`, adapted `[6, 1, 1]`,
     rk4@500 in **14 evaluations** vs the baseline's rk4@1000 in 18;
   * structural (interior optimum): credit → `grow`, adapted `[1, 6, 1]`,
     the optimum b32 (352 operations) in **24 evaluations** vs 28.
   Dominant roles are `['shrink', 'grow']` — distinct — so the driver reports
   `exit_test_met: true` on measurement, not on a workload count. The
   counterfactual is tested too: starving the grow role (`[1, 0, 1]`) leaves the
   loop short of b32, which is what makes the credit claim mean something.
   *Caveats, stated in the same breath:* both landscapes are author-declared
   families with author-declared seeds and a count-based cost model
   (`calibration: "none"`); two finite runs under one seed are not adaptive
   operation; and a second landscape was **built** to supply the second
   direction — the honest reading is "the adaptation rule generalises across two
   landscapes of different optimum geometry", not "L2 works anywhere".
   **L3's gate landed 2026-12-30** (`src/meta.mjs`, `bench/evolution_l3.mjs`,
   `npm run evolution:l3`, `tests/meta.test.mjs` in the full suite; its exit test
   is met in the same day's second slice, recorded below): the rule the architecture wrote
   before L3 was code — an evolving objective with no invariant above it is
   Goodhart's law — is now enforcement instead of prose. Three contract fields
   are frozen above every version (the admissible set, the admission rule, the
   seeds; no meta-constraint may permit them, so the rule that admits a change
   can never be the rule under change), two are gated (the objective, the
   fitness ordering) and change only under a meta-constraint whose **digest the
   run recorded when it opened** — a document arriving mid-run with a different
   digest is an amendment and is refused, and a new version is a new run.
   Orderings, objectives and invariants are shipped code named by data, so a proposal can
   name only an ordering somebody reviewed and the predicate it must satisfy is
   a check in the table, not a claim in the document. Measured on the M5
   landscape: the contract `bench/evolution_structural.mjs` actually runs under
   (imported, digest and all) changes its fitness ordering from "lowest counted
   work" to "work within 1.5× of the best, then the smallest index"; the winner
   moves **b32 (352 work) → b8 (496 work, 1.409×)**, inside the bound the
   document declared (1.5×, ceiling 528). Both winners are executed as real
   programs, so the recorded work is printed by the language, and the admissible
   set is unchanged: the change **re-ranks** candidates it does not re-admit.
   Eleven refusals are exercised in the same run — no document at all; frozen
   seeds; frozen admission rule; a field the document does not permit; an
   ordering nobody shipped; a document widened at open time; an unknown
   invariant; a factor beyond the declared bound; a broken ceiling (the scan at
   2080 work, 5.91× the best); an amendment mid-run; a run that opened nothing —
   and the counterfactual is tested: with the same permission but no invariant,
   the gate admits the scan. *Caveats, in the same breath:* one admitted change
   under one author-written document is the gate working, not L3's exit test met
   and not adaptive contract evolution; a meta-constraint is a person's document
   and the gate makes the chain auditable, not the author honest; the 1.5×
   factor is a declared deployment preference, not a measurement; the landscape,
   its seeds and its count-based cost model remain author-declared and
   uncalibrated (`calibration: "none"`).
   *L3's exit test, stated so that "not met" is checkable:* the loop generates
   the contract proposal from its own measurements — the author hands the gate
   nothing — and the gate admits one proposal and refuses another that the loop
   actually made.
   **L3's exit test is MET 2026-12-30** (`bench/evolution_l3_exit.mjs`,
   `npm run evolution:l3-exit`, `tests/l3_exit.test.mjs`; the proposal rule is
   `bench/l3_proposal.mjs`, declared and versioned). The rule is short enough to
   quote: **no admission credit anywhere** ⇒ the loop cannot tell its directions
   apart and asks for an objective that rewards exploration; **credit earned** ⇒
   it asks to keep the smallest realization it *actually admitted*, with a work
   ceiling equal to that realization's work over the best work it found, rounded
   up to three decimals; **ratio 1** ⇒ it asks for nothing. Two real L1 runs
   (executed through the CLI) supply every number. The uniform policy climbs to
   b32 (352 work) through admissions b16 (384) → b24 (360) → b32, so its own
   evidence implies a **1.091×** ceiling — a number nobody wrote — and
   `deployment-fit` (bound 1.5) admits the proposal: the winner moves **b32
   (352) → b16 (384, 1.0909×)**, the admissible set is unchanged (re-ranked, not
   re-admitted), and b16 is executed again to confirm 384. The *same* proposal,
   judged by a `strict-work` document (bound 1.0), is refused — same proposer,
   same proposal, different document, different verdict, which is the property
   the whole gate exists for. The grow-starved run (`[1, 0, 1]`: zero credit,
   one admission, the seed) asks for `counted_work_with_exploration`, and the
   gate refuses it as `meta-unknown-objective` under a document that does not
   permit the field **and** under one that does — objectives are shipped code
   too, and vocabulary sits above permission. The driver's `met` flag is
   computed from those four judgements, not typed in.
   *Caveats, in the same breath:* the proposal **rule** is author-declared and
   versioned, exactly as the mutation operators are in L1 and the credit rule is
   in L2 — what the loop supplies is every parameter and the choice of proposal;
   the generator's proposal space is one ordering kind plus one
   deliberately-wrong turn, on one landscape; the documents are authored and the
   gate makes the chain auditable rather than the author honest; two finite runs
   that end in a proposal are the exit test's two halves, **not** adaptive
   contract evolution; and the landscape, seeds and count-based cost model remain
   author-declared and uncalibrated. L4 (ontology) stays research-frontier, with
   its **interface landed 2026-12-31** (`src/ontology.mjs`,
   `docs/ONTOLOGY-v0.1.md`): a closed, versioned vocabulary — four declaration
   kinds, five attribute types — with a validating loader that refuses anything
   else by code, and a capability table whose every entry is `false`. Nothing in
   this repository reads an ontology (the layering test enforces the absence of
   the import edge), a candidate and a meta-constraint may not carry one, and the
   exit criterion for the first real L4 slice is written down rather than
   implied. Interface only is the whole claim.
   Knowledge-base validity/failure fields still await their trigger.

**Substrate strategy (settled 2026-12-30, assessment final decision):
B now, A as the long-term direction.** *Immediate (B, heterogeneous):*
Eigenstate owns semantics, discovery, proofs and execution planning, and
delegates machine realization to a portfolio (Rust bootstrap + C today;
others on triggers below). *Long-term (A, independent):* Eigenstate’s own
execution model/IR/runtime and eventually independent native code
generation, external infrastructure used for bootstrapping and comparison
only. A is the objective; B is how we get there without spending years
rebuilding mature infrastructure before any advantage is demonstrated.
Neither changes the trigger order — A’s arrival is gated by the same
evidence as any backend below.

Backend portfolio (Rust bootstrap + C kept) proceeds **only** on triggers:
WASM when Experiment A/C needs sandboxed portable execution; Cranelift only
if F1 measures a compile-time bottleneck; direct RISC-V only after the
spacecraft-anchor decision (Q2 below); GPU only after F1’s graphics
workload. Self-hosting keeps its ARCH §9 trigger (stable v1 spec +
independent backend + package manager) with reproducible multi-stage
bootstrap when that day comes.

## The three proving experiments (parallel tracks, not phases)

| Exp. | Workload | Proves | Gates fed | First slice / constraint |
|---|---|---|---|---|
| **A — Numerical** | Odderon orbital kernel + invariants | Numerical semantics, units, determinism, parity, footprint | M0–M2, M5 | Eigenstate version judged against the *same validated reference workloads* (closure expectations). **Constraint:** the Rust implementation ships the 2026-12-31 first-customer deployment untouched; migration only via promotion after gates pass |
| **B — Cognitive** | 2501 memory substrate (smallest persistent slice) | Persistent state, causal recomputation, provenance, incremental execution | M3 (locality), I6 epistemic trigger, M6 | `mind` dialect → v0.2 port of fit/induce (§7 of FRONTIER); negative control must still refuse |
| **C — Dynamic** | Hua simulation kernel (state side only) | Event-driven execution, spatial locality, adaptive fidelity | M3 slice 3, fabric triggers, M5 structural | Deterministic chunk kernel; presentation split preserved; earns — not assumes — event/GPU triggers |

Success on A alone demonstrates a scientific DSL. B and C fail differently
than A; passing all three is the substrate claim.

## Deferred layer (trigger-gated, in FRONTIER/ARCH §9 — not scheduled)

Structural Morphism Engine (needs a cross-domain transferred result beating
hand-written code); dependent-type/proof kernel beyond the interval fragment
(Q3); WASM/GPU/distributed/dataflow lowerings; reversible lowering (needs
erasure shown to dominate a workload); full epistemic lattice (needs
Experiment B); package manager/LSP/debugger (needs stable v1 + support
matrix); M7’s novelty engine. Each entry has a named trigger in
ARCHITECTURE-v1 §9 — a trigger unmet means the work has not started, however
attractive.

## Decisions needed from the owner

1. **F1 graphics/baseline target:** named integrated GPU + scene for the
   Crucible graphics workload (HD 520-class per hua’s docs?), acceptance =
   same scene, pixels-within-ε, median frame time vs Rust baseline?
2. **Spacecraft anchor class** for F2/portfolios: RAD750-class, modern ARM
   flight computer, or deterministic offline Linux as the honest v1 answer?
3. **Proof ambitions:** interval fragment only (current assumption), or
   schedule an SMT/Lean-class kernel behind a named undecidable workload?
4. **Port order:** confirm triangle A → B → C (proposed, FRONTIER App. B.2)?
5. **Fidelity default:** confirm `exact` default, `tolerance ε` opt-in?
6. **ESIR v1 freeze:** declare M0 exit and bump 0.2.0 → v1 now, or after F6?
7. **Substrate strategy — SETTLED:** B (heterogeneous portfolio) immediate,
   A (independent substrate) long-term. Recorded in the execution sequence
   above; reopening it requires evidence, not preference.

---

*Rules of the road (`AGENTS.md`): one slice, one guarantee, one test that
fails without it; the owning document updates in the same change; nothing
claims more than its evidence regime supports. The seven frontiers —
open-ended evolution, paradigm invention, perfect simulation, autonomous
cognition, universal solving, world invention, self-transcendence — are
reframed to their buildable forms in FRONTIER §2; this roadmap schedules
only the buildable forms.*
