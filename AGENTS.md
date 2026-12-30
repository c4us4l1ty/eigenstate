# AGENTS.md — instructions for coding agents

Eigenstate is a language repository, not an application. The invariant that
makes it worth anything is that **a claim is indexed by its evidence**: an
optimal search is not "optimal", a runtime check is not "a proof", and a
cost model with `calibration: "none"` says so in every report.

Start with the skill: [`skills/eigenstate/SKILL.md`](skills/eigenstate/SKILL.md)
(shorter: `node bin/eigenstate.mjs guide start`).

## Environment

```sh
npm ci                 # installs @rustbin Cargo, rustc, and rust-std
node bin/eigenstate.mjs doctor        # what this checkout can actually do
```

`doctor` reports whether native compilation is available. Everything except
native compile works without a Rust toolchain.

## Commands you will use

| Purpose | Command |
|---|---|
| check one program as records | `node bin/eigenstate.mjs check <file.es> --json` |
| meaning: IR, deps, obligations, statuses | `node bin/eigenstate.mjs esir <file.es>` |
| run the searches | `node bin/eigenstate.mjs solve <file.es>` |
| will the backend lower it? | `node bin/eigenstate.mjs compile <file.es> --support --json` |
| compile and run | `node bin/eigenstate.mjs compile <file.es> --out /tmp/app && /tmp/app` |
| digests and dependency closure | `node bin/eigenstate.mjs lineage <file.es>` |
| fast verification while iterating | `npm run test:fast` |
| full verification | `npm test` |
| cross-engine parity | `node bench/crucible_orbital.mjs` |
| orbital per-candidate calibration | `npm run calibrate:orbital -- --runs 9` |
| seeded differential fuzz | `npm run fuzz` |

## Rules that are not negotiable

1. **Interpreter and native backend must agree.** Same program → same numbers,
   same stdout, same evidence JSON. A divergence is a bug; widening a test
   tolerance is not a fix. `tests/differential.test.mjs` and
   `tests/generator.mjs` exist to keep this honest, including memo hit/miss
   parity.
2. **Never claim more than the evidence.** Do not write "optimal" for a grid or
   subsample search, do not call `constraint_results` proofs, do not claim a
   speedup that was not measured on named hardware with a recorded method.
3. **One slice, one guarantee, one test.** The history is a sequence of such
   slices. A change that adds a feature without a test that fails without it
   will be reverted.
4. **Update the document that owns the behaviour** in the same change:
   `docs/SYNTAX-v0.2.md` for surface semantics, `docs/ESIR-v0.2.md` for IR,
   statuses and evidence, `docs/DIAGNOSTICS.md` for codes.
5. **Do not add syntax to make an example work.** If a program cannot be
   expressed, that is a language decision with a gate
   (`docs/ARCHITECTURE-v1.md` §9), not a parser patch.
6. **Layering:** `parser → checker → ESIR → backends`. A backend reads the IR
   only. Known violations are listed in `docs/ARCHITECTURE-v1.md` §5; do not
   add new ones.
7. **Goldens are deliberate.** `tests/codegen_snapshot.test.mjs --update` is
   for an intended codegen change, after reading the diff.
8. **Determinism.** Same source and version → same diagnostics, same evidence,
   same bytes. No iteration over unordered maps in output paths.

## Where the truth lives

| Question | File |
|---|---|
| What does this syntax mean? | `docs/SYNTAX-v0.2.md` |
| What does the IR carry, and what is a status? | `docs/ESIR-v0.2.md` |
| What does an error code mean? | `docs/DIAGNOSTICS.md` |
| What is implemented vs claimed? | `README.md`, `docs/ESIR-v0.2.md` §3 |
| What is the v1 direction? | `docs/ARCHITECTURE-v1.md` (proposal) |
| What happens next, in what order? | `docs/ROADMAP.md` (gates, slices, experiments) |
| Why is the language shaped this way? | `docs/ARCHITECTURE-v1.md` §0–§3, `docs/FRONTIER.md` |
| What is a v0.1 file? | Nothing supported: the v0.1 dialect was removed 2026-12-30 (git history); the CLI refuses such files by name pointing at `docs/SYNTAX-v0.2.md` |

## What is not implemented (do not assume it is)

Printing arrays, `for x in array`, `len`, `push`, dynamic/jagged arrays,
generics, modules, a standard library; native concurrency
(`race`/`par` are interpreter-only); enforcement of `store` and `scope`
(`quantity`, `budget`, `law` and `contract` are enforced: a checked dimension
alias with checked constants, a configuration bound both engines count, an
invariant both engines evaluate per configuration, and requires/ensures checked
at every call and return); proof discharge (a law's invariant and a contract's
clauses are checked, never proved — the IR records each as an open obligation);
canonical calibrated energy/time cost models (the benchmark-local orbital timing calibration is documented separately); candidate promotion.
`compile --support` is the authoritative answer per program.

## Definition of done

- `npm test` passes (all suites, including native parity).
- The new behaviour has a test that fails without the change.
- The owning document is updated, and any new diagnostic code appears in
  `docs/DIAGNOSTICS.md`.
- Nothing in the change claims more than the evidence supports; if it is a
  measurement, the machine, build flags and method are recorded.
