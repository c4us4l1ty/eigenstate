# Eigenstate Frontier — Blood, Rattle, Rust, and the seven open frontiers

**Status:** proposal · **Date:** 2026-12-30 · **Scope:** direction only. This
document changes no v0.2 semantics and implements nothing. It is the companion
to [`ARCHITECTURE-v1.md`](ARCHITECTURE-v1.md), which owns the specification
(retained / replaced / introduced / deferred, gates M0–M7, falsifiers). Where
this document and `ARCHITECTURE-v1.md` disagree, `ARCHITECTURE-v1.md` wins and
this document is a bug — the same rule `skills/eigenstate/SKILL.md` states for
itself.

**Why this document exists.** The owner’s ambition, stated plainly: an
Eigenstate (`.es`) program should eventually do the work now spread across
Rust, TypeScript and hand-written kernels in Blood-class and Rattle-class
toolchains *and* in the owner’s own projects (`2501`, `odderon`, `hua`,
`holonomy`, `henosis`, `spacetime`), on potato hardware and on spacecraft,
with binaries far smaller and far cheaper in energy than today’s — and it
should be the kind of substrate on which the currently-unbuildable things
(open-ended digital evolution, autonomous invention of new computational
paradigms, practical universal solving, autonomous world-creation) become
*engineerable*. This document absorbs those repositories as they actually are,
maps each ambition to a mechanism Eigenstate already has, to one it must
introduce under a gate, or to a boundary that physics and computability forbid
— and says which is which, in advance, so no later document has to blur them.

**Absorbed, 2026-12-30** (shallow clones, HEADs): `anomalyco/blood`
`a0513074d1`, `anthropics/rattle` `3237c1496b`, `c4us4l1ty/2501` `918816f`,
`c4us4l1ty/odderon` `c38fdca`, `c4us4l1ty/hua` `d2850ed`,
`c4us4l1ty/holonomy` `0e6f248`, `c4us4l1ty/henosis` `770d1c1`,
`c4us4l1ty/spacetime` `457e516`, this repository `32ccbc3`.

---

## 0. The absorbed corpus, as it actually is

A plan built on paraphrases of these projects would inherit their slogans
instead of their lessons. Each entry below is what the repository itself
records.

### 0.1 Blood (`anomalyco/blood`) — speed of iteration, effects you can replace in tests

Pre-alpha, no backward compatibility before 1.0, ownership checker with known
gaps, unaudited cryptography (its own README warnings). Its real claims:
incremental `blood check`/`blood test` reusing prior results (≈0.2 s for a
one-line change in its own 3.6 M-line tree); functions declare the *services*
they use (`needs { std.sys.Fs }`), resolved at compile time, so `provide { … }`
substitutes an in-memory implementation in tests; property-based testing
with shrinking and a `verify` model-checking library; ownership without GC
and without lifetime parameters; structured concurrency (`race`, scopes);
`@derive` code generation; batteries-included libraries (native UI, SQL,
HTTP); a benchmark module 25–27 % smaller than the Rust version *after gzip*.

**Lesson for Eigenstate:** Blood’s durable ideas are *testability by
construction* (effects named at the function, substitutable in tests) and
*incremental reuse of checker work*. Eigenstate already has the first in
checked form — `capability`, `service … requires […]`, `fn … requires […]`,
and `scope` — and the second only partially (`@derive Memo` inside programs,
constraint reuse inside searches; nothing yet reuses checker results across
edits). **Rejected:** batteries-included-first. A standard library written
before the promotion/incremental machinery exists becomes unpromotable frozen
code; Eigenstate’s stdlib, when it comes, should arrive as admitted
candidates with lineage, not as a monolith (ARCH §9 defers the package
manager for the same reason).

### 0.2 Rattle / AnTT (`anthropics/rattle`) — proofs down to the bytes, with the holes printed

Research preview, not maintained, not for deployment. A Rust-like
dependently-typed language plus AnTT (Cartesian cubical type theory) plus a
formal x86/Linux model in Lean and AnTT. Contracts in AnTT (`requires` /
`ensures` on MIR), a fully verified self-hosted O(−O3) backend competitive
with LLVM O3, a verified zlib (~1.5× libdeflate in their preliminary
benchmark), a verified ray tracer proved from the rendering equation down to
floating point, SIMD and threads. And, printed in its own threat model: the
frontend to MIR is trusted; bootstrapping depends on AnTT, which is
unverified, which depends on Rust; proofs end at a *model* of x86/Linux
“tested, not proved”; programs built without proofs get no guarantees.

**Lesson for Eigenstate:** Rattle proves the target class (verified systems
code) is real, and proves the price: a dependent type theory, a processor
model, and proofs at every layer. Eigenstate’s `contract`/`law` obligations,
its interval discharge fragment (`src/discharge.mjs`, ARCH §8 “I3, in the
fragment that carries a proof”), and its refusal to spend the
`formally_proven` status are the honest small end of that road. **Rejected:**
adopting AnTT-class machinery now. ARCH §9 defers it behind a named trigger;
the trigger is a workload whose obligations the interval fragment cannot
decide *and* where a machine-checked proof of the deciding fragment is the
only way through. Until then every Eigenstate proof-shaped claim stays
labelled with its actual method (`interval_arithmetic`,
`runtime_checked`, `registered`).

### 0.3 2501 — the mind substrate, and the discipline of refusal

Two ancestors live here: the frozen v0.1 orbit-lab pilot (removed from this
repository in the 2026-12-30 cleanup; preserved in git history) and
`eigenstate mind`, a persistent
evidence-gated knowledge substrate in its own `.es` dialect (not v0.2 —
`.es` now means one grammar, ARCH §7). Mind’s recorded state is unusually
honest: stages S0–S7 (admission gate → reasoning → law fitting → procedures
→ expression induction → dialogue → consolidation → “puppet master”
self-proposal), a blind-discovery benchmark whose *negative control*
(damped oscillator, noisy data) correctly ends in “no admissible candidate”
because the true law is outside the monomial family searched, parameter
recovery refused below three observations, and a thermodynamic accounting
experiment whose result *falsifies the naive expectation*: on its fixture
the dense round-based solver erased fewer abstract bits (5,344) than the
event-driven sparse solver (17,352). Event-driven is not automatically
cheaper. Eigenstate inherits that warning verbatim (§5 below).

**Lesson:** 2501 is not “an AI in a language”; it is a *gate* — observations
admitted, laws fitted dimensionally, candidates refused, refusals retained
as negative knowledge, explanations derived from refusal records. That gate
is exactly Eigenstate v0.2’s `space`/`law`/`budget`/`store`/promotion
machinery seen from the other side. The port question is dialect surgery
(mind `.es` → v0.2), not new semantics (§6).

### 0.4 odderon (Helicity) — computed, not painted; determinism as a build property

~109k lines of Rust, 7 crates, no external dependencies, a `no_std` kernel
that owns its transcendentals so identical inputs give identical bits on
every platform (the same reason Eigenstate’s Rust backend embeds the V8
fdlibm translation instead of calling host libm). The governing principle
after the 2026-12-13 deletion of the painted room: *“One state. Many
readings.”* Chemistry is applied QED (an element is a solution of one
Hamiltonian; only nuclear numbers, which come unsolved from QCD, are
measured data). Every published number is pinned to a closure table of 55
rows against published values, misses included. H₂ correlation lands at
411.6 of 458.1 kJ/mol and the residue is *measured* (24.8 π-channel + 46.5 σ
basis), not argued. Target: a 2015 potato laptop with integrated graphics.

**Lesson:** odderon is the existence proof for the owner’s graphics/physics
ambition *in the only form that is currently true*: derive behaviour from
declared laws, publish the residue, let the potato constraint choose the
representation. Eigenstate’s contribution is to make that shape a language
construct — `law` + `profile` + `space` + `certify` + lineage — instead of a
discipline each project must re-derive in Rust. Its blockers are concrete:
no WASM/GPU backend, no modules, no strings/stdlib, fixed arrays only.

### 0.5 hua — the emergent universe, and the frame budget as law

A browser voxel universe: Rust core (WASM) + TypeScript/WebGL2. Design:
U = (S, A, R, C) — state space, actions, transition rules, constraints —
with civilisation as an emergent trajectory, not a tech tree. Engineering
state: a strict STATE/presentation split (state arithmetic is bit-exact and
golden-covered; presentation may use libm freely), a quality governor
Q0–Q9 (view distance, resolution and density fall together on potato
hardware), and a written frame budget (16.6 ms, sim tick ≤ 2 ms amortised,
simulate only changed cells). Its golden rule, inherited from odderon:
*trade memory bandwidth for ALU* — on the target chips a texel fetch costs
roughly two orders of magnitude more than evaluating an expression.

**Lesson:** hua’s governor *is* an Eigenstate `profile` ladder and its
sim-tick budget *is* a `budget`; what Eigenstate lacks is the substrate
(chunks, spatial event lists, a GPU/WASM backend) to run them at scale. The
port order follows the blockers (§6), not enthusiasm.

### 0.6 holonomy — bounded exposure as an engineering target

A secure-document editor (Rust/GPUI; ~440k lines counting its v5/v6
ancestors). The v7 target that matters here: a 64 KiB active text window
against v6’s 8 MiB resident-plaintext ceiling (≈102×, explicitly *not*
claimed as achieved until same-document measurement exists), variable-length
encrypted `.wavefunction` storage, offline operation as a requirement, and
the rule that changing the binary never silently changes saved text.

**Lesson:** holonomy shows `budget` semantics the current language does not
have — a bound on *live sensitive state*, not on configurations evaluated.
That is a candidate `resource` edge consumer (ARCH §4.2), not a syntax
addition today. Its crypto (XChaCha20-Poly1305, Argon2id, an X-Wing draft)
is library work with its own audit gates; a language cannot absorb it by
declaration.

### 0.7 henosis — capability infrastructure; the “axiom annihilation” framing

Early-stage: a process launcher that starts children with an *empty*
environment (credentials in the parent are not inherited), an experimental
vault (BIP-39 + HKDF-derived Ed25519, explicitly unaudited, explicitly not a
wallet), and a vision corpus whose load-bearing idea is that the largest
capability expansions come from *deleting a false constraint* (absolute
time, Euclid’s fifth postulate, isolating-then-copying) rather than adding
one more item inside the old feasible set.

**Lesson:** strip the poetry and henosis states Eigenstate’s I4 precisely:
representation change is *axiom deletion with a witness* — the old
representation’s load-bearing assumption is removed, and the morphism
`(R1 → R2, φ, φ⁻¹, D, ε)` is the evidence that nothing else broke. A new
representation without a witness is a hypothesis candidate that may never
be promoted (ARCH §8 I4). Eigenstate’s checked capability gating is the
same “empty environment by default” instinct at the language layer.

### 0.8 spacetime — the ledger pattern Eigenstate already shares

Rust/AI-workspace prototype whose Block 1–2 decisions read like a checklist
Eigenstate later adopted independently: canonical hash-chained JSONL ledger
(`SHA256(prev_hash ‖ event)` + a `.head` sidecar, truncation detectable),
independent verifiers with provenance priority (fixture suite > published
spec/oracle > differential reference > adversarial model > mutation),
determinism runs where *any* disagreement between runs is an ERROR,
“false claims do not advance goals” — a claim without verified evidence is
recorded `unverified` and the goal stays incomplete — and resource usage on
a 4 GB potato machine as “the First Law”.

**Lesson:** spacetime’s verifier-priority ladder is the immune system §4
adopts for candidate evolution, and its ledger is the same object as
Eigenstate’s `store … chained` (FNV-1a chain, byte-identical in both
engines, `tests/persistence.test.mjs`). No porting insight needed; the
patterns already converged.

---

## 1. Where Eigenstate stands against Rust, Blood and Rattle — today, measured

No claim in this section borrows evidence across ARCH §3’s regimes.

| Dimension | Rust (incumbent) | Blood (pre-alpha) | Rattle (research preview) | Eigenstate today (verified) |
|---|---|---|---|---|
| Edit→check | seconds | ~0.2 s incremental (their tree) | <100 ms incremental is a *goal* | ~95 ms median for `check --json` on the orbital example, process startup included (README) |
| Binary footprint | MBs typical; KiB possible with heroic effort | wasm benchmark 25–27 % < Rust after gzip | competitive with LLVM O3 (their claim) | C backend: `portable_search.es` → **14,608 bytes** under `small` (20,704 under `default`; `bench/footprint.mjs`, 2026-12-30). Rust backend default profile recorded at 3,816,872 bytes, unstripped, opt-level 2 (ARCH §1, 2026-12-29 run); `strip`/`lto`/`abort`/`small` profiles exist, per-class budgets **measured where artifacts exist** (evidence met via C on 13 of 13 cases (14,536–26,960 B; fn/record/memo/contract lowering landed 2026-12-30 — no C refusal remains on the corpus, and `contract` left the C refusal list entirely); Rust over; kernel/CLI within budget via C (14,520 B evidence:none; 14,544 B evidence:on-request), over via Rust — ARCH §12) |
| Execution | reference | native + wasm | verified backend ≈ LLVM O3 | parity with *itself* is proven (interpreter ⇄ Rust ⇄ C, field-by-field); parity/speed vs hand-written Rust is **not claimed** — the Crucible reports local timings without language claims |
| Correctness evidence | types + borrow checker + tests | ownership (gaps stated) + property tests + model checking | end-to-end proof to x86 bytes, with stated holes | dimensional types, checked contracts/laws/budgets, interval discharge for a fragment, `certify` proofs about unsampled points; `formally_proven` deliberately unspent |
| Effects/testability | traits, manual mocks | services named per function, substituted in tests | contracts over effects | checked capability gating; `scope` narrows authority statically |
| Concurrency | threads/async ecosystem | structured `race`/scopes | proved SIMD/threads in demos | **no threads.** `race`/`par` are statements with a stated sequential rule (a scan and a sequence), identical in every engine, and are named after the intent a reader brings to them |
| Ecosystem | everything | batteries included (UI/SQL/HTTP) | Bazel monorepo, no registry | none: no modules, no stdlib, no package manager (deferred, ARCH §9) |

The honest summary: Eigenstate today beats none of the three across the
board. It beats each of them at exactly one thing none of them has — a
program whose *search space, guarantees, lineage and evidence are part of
the source language and identical in every engine*. Everything in §5–§8 is
about widening that one lead with measured gates, not about declaring the
others beaten.

---

## 2. The seven frontiers: impossible as stated, buildable as reframed

The owner’s list is the right list. Stated literally, most of it is
impossible — not for lack of engineering, but because the statements collide
with theorems. ARCH §3 already reframed three of them; this section completes
the set and binds each frontier to its evidence regime. A claim from regime
C (emergence) may never cite regime A (performance) evidence, and vice
versa (ARCH §3 separation rule).

| # | Frontier, as stated | The boundary | The buildable Eigenstate target |
|---|---|---|---|
| 1 | Open-ended digital evolution, indefinitely, no new human objectives | Open-endedness cannot be guaranteed by a substrate; finite runs cannot demonstrate it (ARCH §16 bans the claim) | A substrate with heredity (content digests), typed variation, admission as selection, capability isolation, and a *declared novelty measure* under fixed resource rules — so that sustained novelty, if it occurs, is detectable and attributable (regime C) |
| 2 | Software autonomously inventing new computational paradigms | A discovery inside the author’s own generator is not a discovery (ARCH §16); paradigm invention has no known general procedure | Representation *invention* as the third I4 level: interface defined (witness schema, promotion gate), mechanisms admitted one at a time with exit tests; the falsifier (no structural discovery on three workloads) demotes it to a research note, in public |
| 3 | A perfect simulator of reality | Chaos amplifies any finite-precision error; quantum measurement and undecidability bound what can be simulated at all; a simulator of a universe containing itself cannot finish | A simulation as an explicit tuple `(laws, initial/boundary conditions, approximation, ε)` where every component is checkable and every reading names its ε — “one state, many readings” (odderon) as a type discipline |
| 4 | Autonomous intelligence/cognition (2501) | No stage gate of 2501 S4–S7 is passed yet; consciousness is not an engineering milestone | The staged mind gates (§0.3) ported onto v0.2 machinery: explanations derived from refusal records, promotion only through I7, puppet-master last and smallest |
| 5 | Universal practical solver for arbitrary solvable problems | No-free-lunch (no solver dominates across all problems) and the halting problem (no efficient general procedure exists) | A *growing set* of problem classes with admissible realizations, each result stating its guarantee (`optimal_over_sampled_points` / `best_of_k` / `certified_*`); breadth measured, universality never claimed |
| 6 | Autonomous creation of worlds, laws, civilisations; nested universes | A world whose laws mutate under its inhabitants needs a constitution above the laws, or “anything happens” and nothing is checkable | hua’s U = (S, A, R, C) as `space` + `law` + `profile` + promotion: inhabitants may extend the vocabulary (R grows) only through candidates that carry lineage and pass admission; nested worlds = capability-isolated candidate stores (§4) |
| 7 | Systems that transcend their original design | Live self-rewriting is unverifiable and unreproducible (ARCH decision 7) | Transcendence *offline and reversibly*: construct/execute/evolve timescales (§3), promotion as a logged atomic step with rollback to byte-identical behaviour. The running system never rewrites itself; its successor does, on evidence |

Frontiers 1, 2, 6 and 7 are one mechanism seen at four zoom levels (§3–§4).
Frontier 5 is the search machinery (grid/subsample/certify + I2/I3) plus
honesty. Frontier 3 is units + laws + fidelity. Frontier 4 is 2501’s gates
standing on all of the above. None of them needs new syntax first; each
needs its consumer pass and its exit test (ARCH §4.2 rule).

---

## 3. The novel mechanism: not a compiler, not an interpreter — a realization fabric

Blood is a faster compiler. Rattle is a proving compiler. Rust is a
compulsorily-safe compiler. Eigenstate’s answer to “other than a
compiler/interpreter, what is it?” is already in the tree and is worth
stating as one formal object:

> **A program is a triple `(S, 𝒯, E)`**: a checked semantics `S` (the ESIR
> artifact and its digest), a declared space of transformations `𝒯` over
> realizations, and an evidence bundle `E`. Execution is one projection of
> the triple; search is another; evolution is a third. All three consume
> the same artifact, so their results cannot silently disagree.

The name is literal. Let `T` range over the admitted realization
transformations (algorithm choice, layout, precision, sampling, schedule).
`S` is an **eigenstate** of the search when
`digest(S(T(P))) = digest(S(P))` for every admissible `T` — the semantics is
the invariant vector of the transformation space, and the realizations are
its orbit. Crossing to a different semantics is not a realization change;
it is a representation change `(R1 → R2, φ, φ⁻¹, D, ε)` requiring a witness
(ARCH §8 I4, Appendix B’s Cartesian ↔ orbital-elements pair with the shipped
`orbital-elements` verifier). This is why the language is called what it is,
and it is a checkable property, not a metaphor: `eigenstate check --json`
prints the status of every declaration, `compile --support` derives
lowerability from the IR, and the evidence record carries the lineage
closure the digest folds in.

Three timescales (ARCH §10), restated because they are the whole answer to
frontier 7:

| Timescale | Runs | Artifact | Hard rule |
|---|---|---|---|
| Construct | check, IR, search, certify, schedule | specialised code + evidence bundle | everything expensive happens here |
| Execute | specialised machine code, static dispatch | results + evidence records | the semantic graph is **not** in the hot path |
| Evolve (offline) | propose → evaluate → admit/rollback | candidate + admission record | never promotes without the I7 gate; never in the production process |

A binary is therefore a **certificate-carrying build**. Reproduction is
re-derivation from (IR digest, toolchain identity, inputs) — not “rebuild
and hope”. That, not speed, is the structural advantage over a conventional
compiler: a Rust binary asserts what it does; an Eigenstate binary *carries
the evidence*, and `verify` can police it.

---

## 4. Cross-domain mechanisms — each with a consumer, an exit test, a falsifier

Analogies from other fields are admitted here only as design heuristics with
a consuming pass. An analogy is never evidence (ARCH §2). Quantum vocabulary
in particular describes the candidate lifecycle’s *shape*; Eigenstate makes
no quantum-computing claim anywhere.

### 4.1 Biology → the evolution substrate (frontiers 1, 2, 6, 7)

| Mechanism | Eigenstate form (exists / introduced) | Consumer |
|---|---|---|
| Genotype/phenotype decoupling | genome = ESIR artifact + digest; phenotype = specialised binary. The phenotype can vary enormously while the genome (semantics digest) is invariant — “unlimited heredity” in Langton’s sense | lineage/cache keys; I4 witness |
| Heredity | every candidate artifact carries origin + lineage digests (`candidate`/`promote`, `src/promotion.mjs`) | promotion journal, replay |
| Variation | typed operators only: realization dimensions inside a `space`; representation changes via declared φ. Arbitrary source rewriting is outside the model (2501 design brief §2) | solver, I4 |
| Selection | admission: obligations ≥ required status, no Crucible regression, digest invariant or witness-validated | I7 gate |
| Isolation | capability gating + `scope` narrowing; candidate stores are separate directories with separate chains | checker, store |
| Apoptosis (programmed death) | a killed candidate’s kill reason is a first-class record (which obligation, which measurement) — 2501 already keeps refusals as negative knowledge | promotion log |
| Immune memory | the differential/fuzz/hunt corpus (`tests/generator.mjs`, `tests/hunt.test.mjs`) plus spacetime’s verifier-priority ladder (§0.8) is the adversarial repertoire every candidate must survive | Crucible v2 |
| Homeostasis | `budget` bounds and `profile` envelopes are the organism’s resource physiology; census = configuration counts in evidence | solver, budget.mjs |
| Niche construction | a `profile` is an environment specification; the same genome under `workstation` vs `phone` yields different admissible phenotypes | profiles + search |

**Exit test (regime C):** a candidate produced by a variation operator that
was *not* hand-written for that workload is promoted, survives the immune
corpus, and beats every hand-written realization on the declared objective
— with lineage proving it was outside the author’s generator; or the I4
falsifier fires and representation evolution is demoted in the docs.
**Deferred trigger (ARCH §9):** a novelty measure with a fixed evaluation
rule, capability-isolated organism execution. Until then, “open-ended” is a
substrate property we build toward, never a result we report.

### 4.2 Physics → conservation, symmetry, renormalization (frontiers 3, 5)

- **Conservation as types.** Units already make dimensionally impossible
  arithmetic unrepresentable. The next step, gated like everything else, is
  *declared conserved quantities* checked where they are syntactically
  visible: energy in the orbital example is a `law` both engines evaluate
  per configuration (`examples/orbital_design.es` commits to 1e-9 relative
  drift; what the search may return is decided by it). A conserved quantity
  that a transformation claims to preserve becomes a proof obligation at the
  transformation site, not a comment.
- **Symmetry → witness.** Noether’s correspondence (symmetries ↔ conserved
  quantities) is the shape of I4: a representation change is admissible
  exactly when its morphism φ preserves the declared invariants over the
  declared domain D within ε — checked by dimensional typing of φ,
  differential testing over D, and an interval bound. The Appendix B pair
  is the first instance.
- **Renormalization → fidelity morphism.** Coarse-graining a simulation
  (hua’s Q-ladder, odderon’s profile bounds) is a morphism between scales
  with an error envelope: `tolerance ε` contracts (I3) make the envelope a
  declared, interval-checked quantity instead of a visual judgement. A
  fidelity switch without its ε is a representation change without a
  witness, and promotion refuses it (§7 slices).
- **Landauer accounting, bounded.** §5 gives the numbers. Language-level
  content: count *logical* erasures where syntactically visible (dead-value
  overwrite; `src/thermo.mjs` + 2501’s experiment) — **done 2026-12-30** for the
  counting half: widths come from the declared type under an explicit
  `calibration: "declared-width"`, sites that cannot be typed are reported as
  unaccounted rather than guessed, and the old value-magnitude heuristic
  (`ceil(log2(|v|+2))`, never called) is gone. The count is now the *engines'*
  count, not the interpreter's: the C and Rust emitters charge the same sites
  (rebinding, element write, a `let` in a loop body) from the same declared
  widths and print `{"thermo":{...}}` when `EIG_THERMO` is set, and
  `tests/erasure_parity.test.mjs` holds them to the interpreter in bits and per
  site on six isolating programs, and `tests/erasure_parity_corpus.test.mjs` on
  every example the C backend accepts (26 today) — the sweep that exposed the
  interpreter's caller-depth leak. Two limits stay stated: the loop rule is syntactic (one slot of
  over-count per loop-body entry site), and a program with no destroy-site
  reports nothing. Report the
  Landauer-equivalent next to measured energy with the floor label, and let
  the search minimise erasures **only** under a calibrated model (I5:
  `minimize energy` is refused by name with its fix — `ES0409` — because energy
  is measured per *run* (`measure --energy`, `src/energy.mjs`, 2026-12-31: a RAPL
  counter delta minus an idle baseline, or an exit-1 refusal naming the probed
  paths) and never per configuration, so no counter reading exists for the
  configurations a search did not execute).
  Reversible lowering stays deferred behind its trigger (erasure shown to
  dominate a real workload’s cost).

### 4.3 Mathematics → morphisms, Galois connections, description length

- **Category-theoretic shape (heuristic, consumer-named):** objects are
  states/IRs, morphisms are witnesses φ, composition is candidate chaining
  in the promotion journal. The consumer is I4/I7; the test is Appendix B
  promoted through the CLI with the shipped verifier.
- **Abstract interpretation is already the house method:** interval
  enclosures with outward rounding power `certify`, HC4 pruning, contract
  discharge and the `tolerance ε` envelope — one Galois-connection instance
  (concrete floats ⊑ intervals) reused at four sites. Any new abstract
  domain enters the same way: a consumer and a parity test.
- **Description length as a Pareto axis (MDL):** binary size under the four
  ARCH §12 definitions is one axis of the frontier `C = f(T, M, E, B, I, V, P)`,
  reported separately, never collapsed into one score. “KiB not MiB” becomes
  well-formed only as: *same semantics, same evidence, definition-1 size
  ≤ budget, execution time not regressed* (§5).
- **CEGIS shape:** a refuted candidate (`ES0406`, discharge refutations)
  becomes a constraint narrowing the next candidate space. Deferred in
  ARCH §9 behind “a candidate representation with a witness exists”; the
  Appendix B pair now satisfies that trigger’s first half, so a research
  spike is admissible work — labelled research until its exit test passes.

### 4.4 Control theory & spacecraft → degraded modes, redundancy, audit

Spacecraft constraints are not exotic to Eigenstate; they are its home
regime: finite energy, no maintenance, deterministic replay, evidence for
audit. Concretely:

- **Degraded-mode profile ladders.** `phone` vs `workstation` in the orbital
  example is the embryonic form: the same semantics under a tighter
  fidelity/resource contract, with admissibility recomputed per profile.
  A spacecraft program would declare `profile` rungs (full → reduced →
  safe-mode) and the *search itself* reports which rungs have admissible
  realizations — “no candidate” is a valid, printable answer at a rung.
- **Budgets as configuration bounds.** `budget work = N` counts evaluated
  configurations identically in both engines and stops with one sentence.
  That is a *work* bound, not a WCET bound; Eigenstate must never call it
  WCET. What it legitimately gives a spacecraft engineer today is a
  deterministic, replayable bound on search work and a refusal when crossed.
- **Semantic redundancy.** The parity suite’s discipline — two independent
  engines, byte-identical evidence — is the software form of triple
  redundancy: the same semantics admitted in two backends (Rust and C)
  that cross-check each other’s records. A voted/redundant flight
  realization is a *profile + Crucible* configuration (require ≥2 backends’
  records to agree before promotion), not a new keyword.
- **Audit traceability.** Evidence bundle + promotion journal + hash-chained
  store give the *shape* of certification evidence (which semantics, which
  obligations discharged by which method, which candidate promoted by whom
  and why, rollback history replayable). Eigenstate claims **no**
  certification (DO-178C or otherwise); it claims the artifacts such a
  process would need to inspect are produced by construction.
- **Faults.** Bit flips in memory are outside what a language can prevent;
  what it can do is make state *checkable*: digest-carrying stores refuse
  tampered/corrupted logs on replay with named sentences, and deterministic
  semantics make a corrupted run reproducible-and-detectable rather than
  silently divergent. ECC/watchdog hardware remains hardware.

---

## 5. KiB binaries and Landauer: the precise version of the ambition

**Size.** Four definitions (ARCH §12), comparisons legal only within one:
(1) executable only, stripped, declared linkage; (2) + required runtime;
(3) + statically linked dependencies; (4) complete deployment. Measured
status: the C backend’s `portable_search` binary is 14,608 bytes under `small` today (20,704 under `default`)
(definition 1-ish, default C profile, this checkout, 2026-12-30) — already
KiB-class *for that workload class*. The Rust backend’s recorded default is
3.8 MB because every binary carries an evidence JSON writer and Rust runtime
overhead; `strip`/`lto`/`abort`/`small` (`opt-level=z`, panic=abort, fat LTO,
strip) profiles exist in `src/codegen/native.mjs` and the per-class budgets
are now all measured (ARCH §12). Budgets (targets, not claims): fixed-point kernel without
I/O ≤ 16 KiB; minimal CLI ≤ 32 KiB; with evidence output ≤ 128 KiB — each
with its timing, because **a smaller binary that is slower on the same
workload is a regression, not a win** (ARCH §12). The structural lever Rust
and Blood cannot easily pull is whole-program specialisation *chosen by
search*: the binary contains one admitted realization, evidence emission
compiled out unless declared, format machinery present only when `print` is
used. That is where orders of magnitude in *bytes* legitimately come from —
dead capability removal — not from compressing the same program harder.

**Energy.** Landauer: erasing one bit costs at least k_B·T·ln2 ≈ 2.9×10⁻²¹ J
at 300 K. Contemporary hardware sits many orders of magnitude above that
floor, and the gap is dominated by leakage, data movement and refresh — not
by logic erasure alone. No language “approaches Landauer’s limit” on
von Neumann hardware, and Eigenstate will not claim to. What a language
*can* do, and what the search axes should therefore minimise, in order:

1. **Less work** — certified pruning (skip provably-bad boxes), memoization
   (117 → 18 propagator executions in the recorded Crucible run),
   incremental reuse (32× fewer evaluated nodes on the derived feasibility
   workload; **1.0× on the canonical orbital workload — the pre-registered
   falsifier fired there and I2’s framing was demoted accordingly**, ARCH §8).
2. **Less movement** — layout as a searched dimension (AoS/SoA with a runtime
   witness in both compiled backends since `docs/ESIR-v0.2.md` §1.41, not only
   the native one), compute-over-fetch for potato graphics (§6), append-only
   stores that never rewrite history.
3. **Less erasure** — logical-erasure accounting where syntactically visible
   (2501’s counter; its dense-beats-sparse result is the standing warning
   that sparsity must be *measured per workload*, never assumed).

Every energy number ships with its measurement profile or it does not ship
(I5 exit test). `calibration: "none"` remains the honest default printed in
every report.

---

## 6. Potato graphics and extreme physics, honestly

The owner’s targets — “DLSS-5-class visuals on a potato PC”, “extreme
physics in hua and odderon” — have a binding constraint that no language
removes: **information and bandwidth**. An integrated GPU’s memory bandwidth
is the wall (hua’s rule: a texel fetch ≈ 100× an ALU evaluation); temporal
reconstruction cannot invent samples that were never taken, it can only
spend priors (learned or declared) to interpolate them. Anyone claiming
DLSS-class output on HD 520-class hardware owes a same-scene, same-hardware
measurement. Eigenstate’s legitimate levers, each measurable in a Crucible
graphics workload that does not yet exist (ARCH §13 lists ray tracing; §8
F1 below proposes the harness):

- **Construct-time specialisation per profile.** The search picks, per
  declared target profile, the realization (layout, precision, sampling,
  LOD) that meets the frame budget — hua’s Q0–Q9 governor expressed as
  `profile` + `space` + evidence, instead of a hand-written if-ladder that
  must be re-tuned per chip.
- **Compute-over-fetch.** Where odderon derives colour from laws rather
  than textures (“computed rather than painted”), the bandwidth bill is
  replaced by ALU at a known exchange rate. The language contribution is
  making the exchange rate a *declared, measured objective* (`cost` with
  calibration provenance) so the trade is an admissible search result, not
  folklore.
- **Fidelity with ε.** Every approximation (resolution scale, reconstruction,
  LOD) is a `tolerance ε` contract with an interval or differential
  envelope in evidence. The report says what was traded, in numbers.
- **Extreme physics = multiscale law composition.** odderon’s QED→chemistry
  ladder and hua’s process ontology (matter/energy/interaction/life as
  interacting rules, not authored animations) are the same shape:
  laws at one scale, invariants handing off to the next scale’s admissible
  space. Eigenstate’s units, conserved-quantity laws and fidelity morphisms
  are the joints of that ladder; the rungs themselves (QED solvers, SPH,
  FEM) are libraries that arrive as promoted candidates once arrays,
  modules and a WASM/GPU backend exist. Pretending the language already
  contains them would be exactly the overclaim this repository exists to
  prevent.

---

## 7. Port map: the owner’s projects onto Eigenstate slices

Porting order follows blockers and evidence cost, not size. “First slice”
means the smallest piece whose port proves the next mechanism; nothing here
is claimed ported today.

| Project | First `.es` slice | Blocking Eigenstate slice | Exit evidence |
|---|---|---|---|
| odderon (Helicity) | orbital kernel — **already the pilot** (`examples/orbital_design.es`, two propagators, RK4 rejected by fidelity constraints) | WASM backend; modules; strings/stdlib | wasm binary, same evidence bytes as native; then dmath transcendentals under fdlibm parity |
| 2501 | `mind` fit/induce stages re-expressed in v0.2 (`space` over law families, `law` refusal, promotion of admitted laws) — the discovery benchmark’s negative control must still refuse | dialect unification (mind `.es` ≠ v0.2); epistemic minimal slice I6 | damped-oscillator fixture ends “no admissible candidate” in v0.2; a power law admitted only with ≥3 observations, held-out replay |
| hua | deterministic chunk-mesh kernel (state side only; presentation split preserved) | arrays at scale, layout search (exists for AoS/SoA), spatial/event substrate (deferred, ARCH §9) | golden chunk bytes identical interpreter ⇄ native; frame-budget evidence under a named integrated GPU |
| holonomy | `.wavefunction` store semantics: bounded live-text budget + chained append-only log | a *live-state* resource bound (new `resource` consumer, §0.6); crypto is library work, not language | budget refusal sentence identical in both engines; recovery replays to the chained head |
| henosis | launcher-under-capability: empty-environment spawn as a `scope`/service pattern | OS-effect substrate (processes/files as capabilities) — deferred | child environment provably empty in evidence; gated call refused at check time |
| spacetime | already converged: ledger ≙ `store`, verifier ladder ≙ Crucible, “false claims don’t advance goals” ≙ promotion gate | none for the pattern; a Crucible-v2 corpus entry for the reasoning workload | cross-check: spacetime-format ledger entries verifiable by `eigenstate verify` semantics (research spike, labels kept) |

---

## 8. First five slices (proposals — none is implemented by this document)

Each follows the house shape: one slice, one guarantee, one test that fails
without it, owning document updated. Ordered by evidence value per unit
risk. Regime is named so no slice borrows another’s evidence.

- **F1 — Crucible v2 footprint + graphics harness (regime A).**
  Machine-readable corpus entries for `portable_search` and
  `orbital_design` under all four size definitions and all profiles
  (default/strip/lto/abort/small, Rust and C), plus one declared graphics
  workload (ray-traced kernel on a named integrated GPU, same scene for
  Eigenstate/Rust/C baselines). *Exit:* the K1–K4 table of ARCH §12 filled
  with measurements; any class budget met only by regressing time withdraws
  the budget (falsifier 4). *Why first:* every magnitude claim in this
  document’s ambition is unfalsifiable until the harness exists.
- **F2 — Degraded-mode spacecraft example (regime B).**
  An `examples/degraded_modes.es` using only existing syntax: one semantics,
  three `profile` rungs (full/reduced/safe), `budget` counting, `certify`
  where the space is continuous, evidence showing which rungs admit
  candidates and which print “no admissible candidate”. *Exit:* interpreter
  ⇄ native evidence byte-identical; the safe rung’s refusal is a sentence,
  not a crash. *Why:* exercises the §4.4 story with zero new semantics and
  gives the spacecraft use-case a concrete, checkable artefact.
- **F3 — Fidelity morphism with ε (regime B).**
  Extend the Appendix B representation pair with a declared `tolerance ε`
  contract: the witness record grows an interval-enclosed max deviation over
  D, and promotion requires measured ≤ ε. *Exit:* a tolerance-carrying
  promotion through the CLI with the shipped verifier; an ε violation is
  refused by name. *Why:* this is the joint between hua’s governor,
  odderon’s profiles and frontier 3.
- **F4 — Evolution substrate, one organism loop (regime C).**
  A bench/example (no syntax): a fixed population rule over `.es`
  candidates, typed variation operators, admission via the existing
  promotion journal, kill reasons logged, novelty measured by a declared
  digest-distance rule. Fixed resource accounting; finite run labelled
  finite. *Exit:* lineage proves at least one promoted candidate was outside
  the author’s generator — or the run honestly reports that none was, which
  is also a publishable result under the I4 falsifier.
- **F5 — CEGIS spike (research, regime B/C boundary).**
  Refuted obligations (`ES0406`) feed back as narrowing constraints on the
  next candidate space for one workload. Gated in ARCH §9 by “a candidate
  representation with a witness exists” — satisfied by Appendix B.
  *Exit:* search evaluates strictly fewer candidates to the same admitted
  result, evidence shows the narrowing; if not, the spike is demoted to a
  research note with the numbers attached.

Explicitly **not** proposed: new syntax for any of the above (ARCH rule 5:
do not add syntax to make an example work), a WASM/GPU backend before F1
measures the need, quantum anything, and live self-modification in any form.

---

## 9. Claims this project will never make

Imported from ARCH §16 and extended for the frontiers. If a future document,
README or commit message needs one of these sentences, the sentence is wrong:

- “orders of magnitude faster/smaller than Rust/Blood/Rattle” without a
  Crucible result covering execution, footprint (one named definition),
  compilation, correctness and effort, on named hardware;
- “perfect simulator”, “universal solver”, “approaches Landauer’s limit” (on
  von Neumann hardware), “DLSS-class on a potato” without the same-scene
  measurement;
- “open-ended evolution achieved” from any finite run; “discovered” for
  anything inside the author’s generator;
- a runtime observation called a proof; a sampled result called optimal;
  an energy figure without its calibration provenance;
- quantum speedup, quantum anything, by analogy or otherwise;
- certification (DO-178C or other) by evidence-shape resemblance.

## 10. Open questions for the owner

1. **Crucible graphics target:** which named integrated GPU + scene is the
   F1 baseline (HD 520-class per hua’s docs?), and is “same scene, same
   pixels-within-ε, median frame time” the accepted comparison vs a Rust
   baseline?
2. **Spacecraft target:** which class anchors F2 — a RAD750-class PPC, a
   modern ARM flight computer, or “deterministic offline Linux” as the
   honest v1 answer? The profiles differ; the evidence discipline does not.
3. **Proof ambitions:** keep the interval fragment as the only discharge
   method (current ARCH assumption), or schedule an SMT/AnTT-class kernel
   behind a named workload that the fragment cannot decide?
4. **Port order:** confirm odderon-orbit → 2501-mind-v0.2 → hua-kernel
   (§7), or promote holonomy’s store slice earlier because its resource
   bound (live sensitive state) is the one genuinely new semantics
   consumer?
5. **Fidelity default:** confirm `exact` as the default numeric contract
   with `tolerance ε` opt-in (ARCH §17 Q2) — F3 assumes yes.

---

## Appendix A — Reconciliation with the 2026-12-30 external assessment (calculory.com)

On 2026-12-30 the owner supplied a second external assessment, *Eigenstate:
Roadmap to a new computational paradigm* (calculory.com, “Research and
architecture assessment · 30 December 2026”; the pasted text ends mid-way
through its §12 on repository organization, so only its closing principle —
one semantic core, enforced dependency direction — is absorbed from that
section). Its thesis converges with §3 of this document from the other
direction: *the objective is not another language but a substrate that
discovers, verifies, specializes and evolves the mechanisms of computation.*
This appendix records, in the style of ARCH §2, what is **adopted** from it,
what is **amended**, and what is **rejected or deferred** — adopted into this
proposal, changing no semantics and freezing no ARCH gate.

### A.1 Adopted

| Assessment item | How it lands here |
|---|---|
| Program tuple `P = (𝒮, 𝒥, 𝒞, 𝒪, ℛ)` (semantics, invariants, constraints, objectives, permitted realizations) and `R\* = ParetoOptimize(T, M, E, B, V)` s.t. `R ⊨ 𝒮`, `R ⊨ 𝒥` | Adopted as notation over §3’s `(S, 𝒯, E)`: `𝒥` splits out of `S` what the status lattice already tracks separately (runtime-checked traits are not semantics digest), and **`V` — verification burden — is named as a first-class Pareto axis**. ARCH §13 already reports V as obligations discharged vs recorded; the assessment’s contribution is putting it in the objective vector, where a realization that is fast because it discharged nothing is visibly trading V. Never collapsed (§4.3 MDL rule) |
| Seven subsystems (Semantic Core, Proof Engine, Realization Engine, Execution Fabric, Resource Intelligence, Evolution Engine, Hardware Abstraction) | Adopted as **responsibility labels over existing files**, not as modules or repositories (ARCH §5 dependency direction governs; the assessment itself warns against splitting per subsystem): Semantic Core = `parser/check/esir`; Proof Engine = `discharge` + `certify` (fragment only, §0.2); Realization Engine = `solver/space/constraint-reuse`; Execution Fabric = `runtime/program` + backends; Resource Intelligence = `budget/thermo/calibration` (I5); Evolution Engine = `promotion` (I7); Hardware Abstraction = `codegen/native` behind the extracted Backend interface |
| Innovation I, step 2 — *discover structure before algorithms*: locality, sparsity, symmetry, conservation, separability, low-rank structure, repeated subproblems, approximate invariants, hierarchical decomposition | Adopted as the **structure-property checklist** for I4 candidates. Rule added: a candidate claiming a structural property must name the detector pass that found it and the witness test that validates it — a property asserted in prose is not evidence. MLIR’s multi-level infrastructure is noted as a reference design; ESIR is Eigenstate’s current multi-level contract and no MLIR dependency is adopted now (see A.3) |
| Innovation II — causal computation as a central capability: invalidate only `I(u) = {v ∣ u ⇝ v}`, plus partial evaluation and persistent computational state | Adopted as the framing of ARCH I2 (already highest-expected-value there). **With its measured caveat attached, not repeated as a promise:** on the canonical unmodified workloads the falsifier fired (<2× on several controls, 1.0× on orbital; ARCH §8 I2 table), so I2 slice 3 (demand-driven recomputation over the `causal` edge) enters only when a workload shows the locality the slice-1 measurement lacked |
| Innovation III — resource decomposition `ℰ(P) = E_compute + E_memory + E_communication + E_erasure + E_idle`; reversible = injective on its domain (`f(x₁)=f(x₂) ⇒ x₁=x₂`); sparse and locality-aware execution | Adopted as the **reporting shape** for I5: each component is either calibrated (with provenance fields, `ES0408`) or printed as unmeasured — never summed into a single invented joule figure. The injectivity definition is the precise form of the reversibility obligation in §4.2; the assessment’s own limitation is adopted verbatim in spirit: a reversible keyword on lossy hardware buys nothing, and reversible lowering keeps its ARCH §9 trigger |
| Innovation IV — structural morphisms `φ(f_A(x)) = f_B(φ(x))` with transferred proofs/algorithms between domains (heat diffusion ≅ conduction ≅ probability diffusion) | Adopted as the **definition** for a future Structural Morphism Engine, and already the shape of §4.3’s I4 witness (Appendix B is the first φ). Deferred as a subsystem (A.3): no consuming pass exists yet, and ARCH §4.2 refuses edges — and engines — without one |
| Innovation V — meta-evolution layers, and `Candidate ≠ Evidence ≠ Admission` | Adopted with layer discipline: **L1 program evolution** = slice F4 below; **L2 operator evolution** gated behind F4’s exit test occurring once — *landed 2026-12-30 in two slices, exit test **MET*** (`bench/evolution_operators.mjs`: credit-proportional integer policy weights over three roles, no role ever extinguished). Slice 1 measured the honest negative: two workloads on one landscape both rewarded step-halving, and the driver refused the gate (`blocked_by: workloads_share_one_credit_profile`) — on a landscape whose optimum is a boundary, only one direction can pay. Slice 2 adds a second L1 landscape with an **interior** optimum (`bench/evolution_structural.mjs`, the M5 bucket index: 352 operations at b32, worse either side), so the winning direction flips: orbital credit → `shrink` (`[6, 1, 1]`, rk4@500 in 14 evaluations vs 18), structural credit → `grow` (`[1, 6, 1]`, b32 in 24 vs 28). Distinct dominant roles open the gate on measurement; starving the grow role leaves the structural loop short of the optimum, so the claim has its counterfactual. Caveat carried in the same sentence: both families and their seeds are author-declared, the cost model is uncalibrated counts, and two finite runs are not adaptive operation; **L3 objective/environment evolution** adopted only under externally specified, versioned meta-constraints that evolution itself cannot amend (an evolving objective with no invariant above it is Goodhart’s law as architecture) — **gate mechanised 2026-12-30** (`src/meta.mjs`, `bench/evolution_l3.mjs`): frozen admissible set/admission rule/seeds, gated objective/fitness ordering, a digest pinned at open time (amendment mid-run refused), orderings, objectives and invariants as shipped code named by data; one ordering change admitted on the M5 landscape (b32 352 → b8 496 work, 1.409×, admissible set unchanged) and eleven refusals exercised, with the no-invariant counterfactual admitting the scan. **L3’s exit test is MET (2026-12-30)** on the criterion written when it was still unmet: the loop generates the proposal from its own measurements (`bench/l3_proposal.mjs`: no credit anywhere ⇒ ask for an exploration objective; credit earned ⇒ keep the smallest admitted realization with a ceiling of its work over the best work, rounded up — the uniform structural run’s own admissions imply 1.091×, admitting b32 352 → b16 384 under `deployment-fit`) and the gate refuses another it actually made (the same proposal under a `strict-work` document with bound 1.0, and the grow-starved run’s objective proposal, which no document may license because objectives are shipped code). Caveat carried with the verdict: the proposal rule is author-declared and versioned as the L1 operators and L2 credit rule are, the proposal space is one ordering kind plus one wrong turn on one landscape, and two finite runs are not adaptive contract evolution — and the gate can never make the author of a meta-constraint honest; **L4 ontology evolution** recorded as research frontier with interface-only status, matching I4 level 3 — and as of 2026-12-31 that status is *code*: `src/ontology.mjs` + `docs/ONTOLOGY-v0.1.md` ship a closed, versioned vocabulary (entity/attribute/relation/process; `real`/`int`/`bool`/`string`) and a loader that refuses every way out of it by code, with a `CAPABILITIES` table that is all `false`, no importer anywhere under `src/` (`tests/layering.test.mjs`), and a named refusal for an ontology attached to a promotion candidate or a meta-constraint. Nothing here reasons over an ontology, so nothing here may claim to: the interface exists to give the first real L4 slice something to be held to. The three-way inequality is adopted as a restatement of ARCH decisions 7–8: novelty, correctness and admissibility are separate records, and no layer may collapse them |
| §8 spacecraft — the absolute separation of *flight-critical* (immutable admitted code, bounded, verified) from *experimental* (candidate generation, evolution, possibly untrusted) environments | Adopted as **policy now**, mechanisms later: it is §3’s Construct/Execute/Evolve rule stated for spacecraft, and §4.4’s redundancy/audit rows assume it. Freestanding execution, static allocation, bounded stack, interrupt/DMA semantics, signed artifacts and WCET analysis are recorded as *requirements on a future spacecraft profile* — WCET in particular needs an analysis tool and a target model; the language supplies budgets and determinism inputs, and will not print a WCET number it did not compute. No current capability is implied |
| §9 demand-driven runtime — include only facilities reachable from the program’s dependency/effect graph; whole-program specialisation, DCE, outlining, section GC, minimal startup | Adopted into the §5 footprint ladder as its organising sentence (“the binary contains one admitted realization and only the facilities its effect graph reaches”). Its two extra target rows — minimal embedded ≤ 32 KiB, scientific kernel ≤ 64 KiB — are added to ARCH §12’s table *as targets, not claims*; F1 (§8) measures before anyone argues |
| §10 Crucible — six dimensions `𝒞 = (T, M, E, B, I, V)`, V explicit; corpus rows for compression, cryptography, memory/cache locality, parallel graph processing, incremental replicated state, cognition/memory retrieval, evolution, dynamic world state; targets: native kernels within 0.9–1.1× of optimized Rust, ≥10× from a discovered structural optimisation on one genuine workload, <100 ms incremental check on 1 kLOC, zero admitted transformations violating obligations | Adopted into F1’s harness specification. Two distinctions kept sharp: the 0.9–1.1× band is a **target**, stricter than ARCH §13’s >2×-slower falsifier (both kept — target ≠ falsifier); and the ≥10× structural target is **not** the 32× constraint-reuse node count, which was evaluated-nodes on a derived workload, not wall-clock against an optimized hand-written baseline (ARCH §8 I2 measurement note) |

### A.2 Amended

- **The five future paradigms (assessment §5) are adopted as workload shapes
  and an evaluation lens, not as syntax.** State-oriented (`state`/`law`/
  `transform`) maps onto today’s `record` + `law` + `fn` — the analysis the
  assessment wants (which realizations suit this state transition) is
  exactly a `space` over a law’s steppers. Resource-oriented
  (`resource spacecraft_cpu { memory <= 256 KiB … }`) maps onto
  `profile` + `budget` + `cost`; the one genuinely new semantics it points
  at is holonomy’s *live-state* bound (§0.6), which enters — if ever — as a
  `resource`-edge consumer with a refusal sentence, not as a declaration
  that registers intent. Uncertainty-oriented maps onto ARCH I6, which
  already specifies `measured<T, sigma>` with Jacobian propagation
  (`σ²_out = Σ (∂f/∂xᵢ)²σ²ᵢ` — the assessment’s `σ²_{x+y} = σ²_x + σ²_y` is
  its independent-errors special case) and a declared-decision-rule
  requirement for comparisons; the assessment’s `Estimate/Measured/
  Approximate` three-type reporting surface stays **deferred** behind the
  same trigger ARCH I6 names (the full lattice waits for the 2501
  workload). Temporal/causal maps onto the `causal` edge (consumer: I2)
  with the `temporal` edge still consumer-less and deferred (ARCH §9).
  Proof-oriented maps onto the status lattice, with the assessment’s
  ladder re-ordered into evidence classes — correction: empirical
  validation and explicit assumption are *weaker* classes, not higher
  assurance: `runtime_checked` (checked per execution) <
  `interval_arithmetic`/SMT discharge (method named in evidence) <
  `formally_proven` (machine-checked derivation — currently unspent);
  empirical results are regime-A/C evidence and assumptions are recorded
  as assumptions. No level is skipped by renaming.
- **Roadmap numbering is not adopted.** The assessment renumbers M0–M7
  (its M1 = complete systems language, M2 = backend portfolio, …),
  colliding with ARCH §15’s M0–M7 (M1 = layout core, M2 = resource-aware
  execution, M3 = incremental, M4 = laws, M5 = representation evolution,
  M6 = adaptive, M7 = open-ended). **ARCH numbering stays normative** —
  two meanings for M1 would corrupt every gate reference in both documents.
  The assessment’s phases are absorbed as a long-horizon overlay: its
  Phase 0 ≈ ARCH M0; its Phase 3 (discovery engine) ≈ ARCH M3+M5;
  its Phase 4 (post-human profiles) ≈ §4.4/F2 here; its Phases 1–2
  (systems completeness, backend portfolio) enter only through ARCH §9’s
  existing triggers, one slice at a time (next bullet).
- **Phase order is amended.** The assessment sequences a complete systems
  language (ownership variants, generics, modules, concurrency, FFI,
  allocators, LSP/debugger/package manager, full stdlib) *before* the
  backend portfolio and discovery engine. Amended order keeps ARCH’s:
  semantics frozen for the *supported subset* → F1 measurement → I2/I4
  exit gates → systems-completeness slices one kind at a time under the
  one-version probation rule (ARCH §7). Reason given by the assessment
  itself (§1): reproducing Rust + Blood + Rattle wholesale yields three
  languages of complexity and none of the substrate advantage. Its
  Phase-1 exit gate — *a meaningful systems application written entirely
  in Eigenstate with no hidden Rust-runtime dependence for core execution*
  — is adopted as a long-term target, not a phase that must complete
  before discovery work starts. The ownership research menu (uniqueness/
  linear/affine types, regions, separation logic) is recorded as the
  design space for that future slice; ARCH §11’s lean (ownership for
  local invariants; regions + declared layout + budgets + causal
  invalidation as the resource model) stands until a workload falsifies it.
- **Backend portfolio order is amended to trigger-gated candidates.**
  Kept: Rust bootstrap + C99 conformance. Already done since the
  assessment’s premise was written: the Backend interface extraction
  (ARCH §7, 2026-12-30) — its footprint clause is the remaining blocker,
  which is F1’s job. Candidates in assessment order (Cranelift, LLVM/MLIR,
  WASM, direct RISC-V, GPU, specialised dataflow) are adopted as a
  *candidate sequence*, each gated: WASM by a named port slice needing
  sandboxed/portable execution (odderon/hua, §7); Cranelift by a measured
  compile-time bottleneck on the F1 corpus (and an integration path that
  does not silently reintroduce the host-dependency it removes); LLVM/MLIR
  last among compilers, for dependency weight; direct RISC-V by the
  spacecraft anchor decision (§10 Q2); GPU by F1’s graphics workload. “A
  machine-level IR first” is adopted in the conditional form ARCH §4.2
  dictates: ESIR is today’s contract; a lower IR is introduced when a
  second backend consumes it, not before. Self-hosting keeps ARCH §9’s
  trigger (stable v1 spec + independent backend + package manager) and
  the assessment’s reproducible multi-stage bootstrap requirement.
- **Phase 0 freeze list is scoped.** Freeze complete semantics for every
  *supported* construct (support matrix is normative), with the checker,
  interpreter and backends agreeing — that exit gate is adopted verbatim.
  Ownership/memory-model/concurrency semantics are defined when those
  constructs enter under probation; freezing semantics for unbuilt
  constructs would be documentation of intentions. One addition is
  adopted as a concrete proposed slice:

  - **F6 (new, proposed) — effect totality.** ESIR transforms already
    carry sorted effect sets and `capability_gating` obligations, but an
    effect can still be present in the fat facts without being declared
    or checked. Slice: every transform’s effect set is derived by the
    checker (never trusted from the source), gated calls must be ⊆ the
    declared/held capabilities, and `compile --support` refusals are
    derived from the resulting effect/status records. *Exit test:* a
    program whose body reaches an undeclared effect is refused with the
    fix named; the matrix stays generated-equal. *Regime B.* This is the
    assessment’s `f : A → B ! ℰ` made falsifiable, and it is also the
    precondition for §9’s demand-driven runtime (you cannot include only
    reachable facilities until reachability is a checked fact).

### A.3 Rejected or deferred (with reasons, not taste)

| Item | Verdict |
|---|---|
| Renumbering M0–M7 to the assessment’s phases | **Rejected** — two meanings per gate corrupts traceability; overlay mapping in A.2 instead |
| Big-bang Phase 1 (complete systems language before discovery/backend work) | **Rejected as sequenced**; its exit gate adopted as a long-term target (A.2) |
| New syntax for the five paradigms (`state`, `resource`, `Estimate<>` types, `transform`, temporal blocks) | **Deferred** — ARCH rule 5 and the probation rule: each enters with enforcement + test + owning doc, one kind at a time; several map onto existing declarations today |
| Structural Morphism Engine as a subsystem now | **Deferred** — no consumer pass (ARCH §4.2). Trigger: one cross-domain pair where a transferred algorithm/proof, with φ-witness, beats the hand-written baseline in the target domain. Until then it is §4.3’s heuristic with Appendix B as its first instance |
| Meta-evolution L3/L4 as near-term work | **Deferred behind L1/L2 exit tests** and L3’s invariant-meta-constraint rule (A.1). An objective that evolution may rewrite is not an objective; it is drift with a store file. L3 has since landed under that rule, and L4 ships only as an **interface** (2026-12-31, `docs/ONTOLOGY-v0.1.md`) — no reasoner, no consumer, no claim |
| MLIR/LLVM/Cranelift adoption as immediate architecture | **Deferred to trigger order** (A.2). MLIR remains a cited reference design for multi-level representation; Eigenstate’s evidence/status/digest layer has no MLIR analogue and would be Eigenstate’s own contribution above any adopted substrate |
| Reading the assessment’s targets (0.9–1.1×, ≥10× structural, KiB budgets) as results | **Rejected as a reading** — they are entered in F1/ARCH §13 as pre-registered targets with falsifiers; nothing in this repository has met the 10× wall-clock structural target or the per-class footprint budgets yet, and the C-backend 20,704-byte figure (§1) is one workload under one definition, not a class result |

### A.4 Net effect on §8

F1 gains the V axis, the §10 corpus rows and the 0.9–1.1× target row.
F2’s wording gains the flight-critical/experimental separation as its
acceptance premise. F4 is relabelled **L1** of the meta-evolution stack,
with L2–L4 gated as above. F6 (effect totality) is added as a proposed
sixth slice, and its classification half now lands as data plus a
measurement: `src/effects.mjs` holds the closed table and
`assertEffectTotality`, `bench/effects_sweep.mjs` checks the engine's
executed effects against the derived closures, and a `scope` body — the
one executable block that is not a transform — carries its own effect set
(docs/ESIR-v0.2.md §1.24). The corpus half is now gated in the other
direction too: every effect in the vocabulary must be performed by some
program the sweep ran, and all ten are (§1.37), which is how the untraced
expression-position `replay` was found. The surface notation `A → B ! ℰ`
itself was unbuilt at the time of writing; it landed with
docs/ESIR-v0.2.md §1.38 as `fn f(x: int) -> int ! {print}` — a checked
declaration, erased by both backends, folded into callers as an
interface. F6's remaining asymmetry is now gone as well. A `service` was one construct
the interpreter *executed* while both compiled backends refused its declaration,
and §1.39 lowered it — one emitted function per method, a direct call, and the
capability gate left where it was, in the checker. A `scope` was the other, and
§1.40 lowered it the same way: one emitted function per body, called before
`main` in source order, with the grant still the checker's. Nothing about the
assessment's F6 wording changes; what changes is that "the interpreter runs it,
the backends refuse it by name" now describes only the three intent statements
(`observe`, `fit`, `provide`), which emit no code because there is nothing for
them to emit. No other slice changes; no gate in ARCHITECTURE-v1.md is renumbered,
waived or reordered by this appendix.

---

---

## Appendix B — Reconciliation with §§12–16 of the 2026-12-30 assessment

The remainder of the assessment (repository organization, the three proving
experiments, the disciplines to study, the 10-item execution checklist, and
the final recommendation) is reconciled here in the same style as Appendix A.
One operational constraint in it is date-bound and binding: **the existing
Rust odderon implementation is retained untouched for its 2026-12-31
first-customer deployment** (§B.2). Nothing in this repository’s Eigenstate
track may make that deadline depend on an immature compiler — and, in the
other direction, no Eigenstate migration of odderon work happens except
through the promotion gate after the reference workloads pass.

### B.1 Repository organization (assessment §12): adopted as a capability map, rejected as directories-to-create

The assessment’s three principles are already ARCH law: one semantic core,
enforced dependency direction (ARCH §5, machine-checked today by
`tests/layering.test.mjs`), and “each subsystem exists only when a concrete
workload, consumer and verification strategy justify it” — which is ARCH
§4.2’s edge rule applied to directories. Its proposed tree is therefore
adopted as a **capability map with creation triggers**, mapped onto what
exists now in `src/` (flat, layers enforced in place; ARCH §5 explicitly
defers physical moves until the layers are stable):

| Proposed area | Exists today (this checkout) | Creation trigger for a physical home |
|---|---|---|
| `language/` (lexer, parser, elaboration, types, effects, semantics) | `src/lexer.mjs`, `parser.mjs`, `check.mjs`, `units.mjs`, `fold.mjs` | Only when a file’s split is itself the slice (ARCH Appendix A already names splitting `check.mjs`); effects totality = F6 (App. A.2) |
| `ir/` (esir, graph, serialization, lineage, verification) | `src/esir.mjs`, `esir-expr.mjs`, `lineage.mjs`; support/layering tests as verification | Serializer/digest pinning is M0 work already; no new home needed to do it |
| `proof/` (contracts, invariants, refinement, solver, replay) | `src/discharge.mjs`, contract/law obligations in `check`/`esir` | **Naming warning adopted:** `proof/solver` (SMT-style) must never be confused with today’s `src/solver.mjs`, which is the *Realization Engine*. A `proof/` home appears only with a second discharge method (App. A.1, Q3) |
| `discovery/` (algorithm, representation, structure, synthesis, superoptimization) | `src/solver.mjs`, `certify.mjs`, `constraint-reuse.mjs`, `space.mjs` — under realization-engine names | `structure/` appears with the first structure-property detector (App. A.1 checklist); `synthesis/`/`superoptimization/` with F5/I3 research spikes producing evidence |
| `fabric/` (dataflow, event, scheduling, incremental, distributed, execution) | interpreter (`runtime.mjs`, `program.mjs`) is the reference executor; incremental slice 1 in `constraint-reuse.mjs` | Event/dataflow/distributed homes only behind their ARCH §9 measured-bottleneck triggers; the shipped “runtime” is generated per program (demand-driven, App. A.1), so a shared `runtime/` library is created only when generated code measurably shares one |
| `resources/` (memory, energy, timing, communication, precision) | `budget.mjs`, `thermo.mjs`, `calibration.mjs`, `measure.mjs` | Grows with I5 calibration slices, each with provenance fields enforced (`ES0408`) |
| `evolution/` (genome, mutation, reproduction, selection, admission) | `src/promotion.mjs` = genome digests + admission/selection + rollback | `mutation`/`reproduction` operators appear only with F4 (meta-evolution L1) and its exit test |
| `backends/` (rust, cranelift, llvm, wasm, riscv, gpu) | `src/codegen/{backend,rust,c,native,fdlibm,sampling}.mjs` — already a backends directory in all but name | Per-backend triggers in App. A.2; the Backend interface (done 2026-12-30) is what makes adding one a local change |
| `runtime/` (core, memory, concurrency, capabilities, embedded) | No shipped common runtime exists — that absence is the footprint feature (§5) | A home is created when ≥2 backends share a measured runtime facility; until then per-program generation |
| `std/` | Does not exist | Arrives as promoted candidates with lineage (App. A.1, Blood lesson), behind the deferred package-manager trigger — not as a directory awaiting content |
| `tools/` (lsp, debugger, package_manager, crucible) | `bin/eigenstate.mjs` (CLI incl. `doctor`/`guide`), `bench/` = crucible precursor | LSP/formatter/debugger deferred (ARCH §9: stable grammar + support matrix first); `crucible/` grows into F1 |
| `research/` (reversible, evolution, structural math, alt. computation) | `bench/` + `docs/RESEARCH-LANDAUER.md` already play this role | Rule adopted: research code lives outside `src/`’s import graph, produces evidence or is demoted by its falsifier, and is never imported by core — the layering test enforces the direction |

**Verdict:** no empty directories are created by this document. The tree is
recorded as the target map; a directory is born in the same slice as its
first consumer and exit test, or not at all.

### B.2 The test triangle (assessment §13): adopted — it answers §10 Q4

Adopted experiments, in the assessment’s priority order, which independently
matches §7’s blocker-derived order (this now *proposes* the answer to §10
Q4, pending the owner’s confirmation):

- **A — Numerical (odderon kernel).** Orbital propagation + physical
  invariants (energy/angular-momentum drift, closure-table rows). Proves
  numerical semantics, dimensional types, native parity, footprint,
  determinism. **The 2026-12-31 constraint governs this experiment:** the
  Rust implementation ships the first-customer deployment; the Eigenstate
  version is developed against the *same validated reference workloads and
  closure expectations* in parallel, and migration is a promotion decision
  taken only when §7’s exit evidence exists (reference rows within declared
  ε, interpreter⇄native evidence parity, measured time/footprint). The
  pilot (`examples/orbital_design.es`; the v0.1 crate was removed in the
  2026-12-30 cleanup, preserved in git history) is A’s seed, not
  A’s completion.
- **B — Cognitive (2501 memory substrate).** A small persistent knowledge/
  memory component. Proves persistent state (chained `store`), causal
  recomputation (I2 slice 3’s first real locality measurement), provenance-
  carrying memory, and it is the named trigger workload for the full I6
  epistemic lattice (ARCH §8 I6). Port blockers per §7 (mind dialect → v0.2)
  apply unchanged.
- **C — Dynamic simulation (hua kernel).** A small dynamic environment with
  physical state transitions. Proves event-driven execution, spatial
  locality, multiscale/fidelity switching — i.e. it is the workload that
  must *earn* the `fabric/event` and GPU/WASM triggers rather than assume
  them. `race`/`par` are deterministic statements, not a concurrency model, and
  a real one is still C’s recorded starting point.

The assessment’s warning is adopted as a regime-C truism: success on A alone
demonstrates a scientific DSL, not a general substrate; the triangle’s
purpose is that B and C fail differently than A, so passing all three is
evidence no single benchmark can manufacture (ARCH §3, regime B).

### B.3 Disciplines and references (assessment §14): adopted as study-with-a-consumer

Each discipline is admitted to the program only paired with the Eigenstate
consumer that will spend it — the same consumer rule as ARCH §4.2, applied
to reading:

| Discipline (assessment) | Consumer / gate it feeds | Status |
|---|---|---|
| Type theory (dependent, linear/affine, refinement) | Contract discharge ladder; ownership research menu (App. A.2) | Fragment shipped (`discharge`); kernel choice is §10 Q3, owner’s |
| Category theory (functors, adjunctions) | Morphism witnesses `φ` (I4, App. A.1 Innovation IV) | Appendix B pair only; engine deferred |
| Formal methods (Hoare, separation, refinement) | Obligation discharge; F6 effect reasoning | `formally_proven` unspent, deliberately |
| Compiler theory (SSA, e-graphs, partial evaluation) | I3 equality saturation, I2 slice 3 | I3 gated on numeric contract + overflow semantics fix (ARCH §8) |
| Algorithms (complexity, randomized, approximation) | `certify`/subsample guarantee discipline | Shipped; guarantees named per strategy |
| Information theory (entropy, compression) | Erasure accounting (I5), description-length axis B (§5) | Abstract counting exists; calibration open |
| Thermodynamics (Landauer, Bennett) | I5 resource model | **Already studied:** `docs/RESEARCH-LANDAUER.md` + 2501’s experiment (§0.3) predate this assessment; the open work is calibration, not literature |
| Biology (heredity, genotype/phenotype) | F4 meta-evolution L1 | Infrastructure (promotion) shipped; loop undemonstrated |
| Physics (dynamics, symmetry, conservation) | Structure checklist; conserved-quantity laws (App. A.1) | Units + one shipped law; detectors future |
| Distributed systems (causality, event sourcing) | `causal` edge; event-sourced `store` pattern (§0.8) | Local forms shipped; distributed execution deferred |
| Operating systems (scheduling, isolation, real-time) | Spacecraft profile (F2/App. A.1) requirements list | Policy adopted; mechanisms behind profile triggers |
| AI (synthesis, meta-learning, automated reasoning) | F4/F5 research spikes | Gated; no consumer yet beyond F4’s single loop |

Prioritised references, verdicts: **CompCert** — study semantic-preservation
proof structure for F6 and any future backend proof; study, not adoption.
**MLIR** — reference design for multi-level representations (App. A.2); not a
dependency. **Lean 4** — candidate future proof kernel *only* if §10 Q3 is
answered against the interval-only assumption; its ecosystem cost is the
Rattle/AnTT lesson (§0.2). **Cranelift** — gated backend candidate (App. A.2);
its fast-compile architecture is the study target when the trigger fires.
**Landauer/reversible** — already Eigenstate’s own research doc; see table.

### B.4 The 10-item checklist (assessment §15): adopted as inventory, re-sequenced by gates — item 1 executed here

The checklist is adopted as the program inventory. Its *order* is amended
where ARCH gates already decided otherwise: item 5 (Cranelift) and item 6
(memory model) remain behind their triggers (App. A.2) rather than leapfrogging
measurement (items 3–4) — and item 8 is already inside ARCH M5 with its
falsifier. Current reconciled status, measured on this checkout:

| # | Item | Status (2026-12-30, HEAD `32ccbc3`) |
|---|---|---|
| 1 | Reproducible baseline | **Executed:** Node v22.22.3, rustc 1.88.0 via `@rustbin` after `npm ci`; full `npm test` → 531 tests, 531 pass, 0 fail (~123 s), and `npm run test:fast` → 370 tests, 369 pass, 1 skipped (post-cleanup counts; delta −1 vs the pre-cleanup 532/371 from replacing two legacy-corpus tests with one inline-sample test). Test-count reconciliation: older “532” / “500/500 (2026-12-29)” figures are date-bound recordings from different suite states — counts are cited only with commit + date + command, as this table does |
| 2 | Freeze ESIR v1 | **Done for the supported subset as ESIR 0.2.0** (`ESIR_VERSION` in `src/esir.mjs`; `docs/ESIR-v0.2.md`); the “v1” name/version bump is the M0 exit decision (ARCH §15), not a rename to perform casually |
| 3 | Crucible corpus | **Partial (F1):** orbital workload + constraint-reuse bench exist (`bench/workloads/damping_feasibility.es` is the causal-locality seed); matrix-multiplication corpus entry not yet written |
| 4 | Optimized Rust baselines | **Partial:** Crucible compares against a hand-written Rust counterpart with local timings (no language claim, by design); energy-where-measurable and the four-definition size table are F1 |
| 5 | Independent Cranelift execution | **Not started — trigger-gated** (App. A.2). The Backend interface it would plug into is extracted; the footprint clause of the trigger is F1’s to satisfy |
| 6 | Foundational memory model | **Partial:** value semantics + fixed arrays with copy-on-bind/call/return are specified and parity-tested; ownership/regions/aliasing for a systems subset is future slice work under ARCH §11’s lean |
| 7 | Causal engine | **Partial with falsifier on record:** I2 slices 1–2 shipped experimentally; canonical-workload measurements triggered the <2× demotion (App. A.1). Slice 3 waits for a locality-showing workload — experiment B/C are the candidates |
| 8 | Witnessed representation search | **I4 exit test met 2026-12-30** on three distinct structural workloads — cell partition (446 vs 666/672), hash-bucket index (352 vs 384/496/2080), tolerance-bounded series prefix (19 vs 65, with the author's round 16 refused by the tail bound) — each recomputed independently, matched by interpreter and C, and each required to reject a declared mutation of its own winner (`src/structural.mjs`, `npm run structural:gate`). Stated caveat: the structural *families* are author-declared; the search supplies the member no author wrote. Journal integration is **done** (2026-12-30): `src/structural-witness.mjs` gives each workload a promotable witness and `structural-workload` is the second named verifier beside `orbital-elements`, so a structural candidate promotes and rolls back through the journal with its domain, differential, analytic bound and payload member recomputed rather than trusted (`tests/structural_witness.test.mjs`) |
| 9 | Port a 2501 subsystem | **Not started in v0.2:** `mind` dialect unification is the blocker (§7, B.2 experiment B) |
| 10 | Isolated computational evolution | **Infrastructure shipped, loop undemonstrated:** promotion/rollback/verify + capability isolation exist and are tested; F4 (L1) is the first run, with L2–L4 gated (App. A.1) |

### B.5 Final recommendation (assessment §16): adopted

`Eigenstate = Semantics + Discovery + Verification + Realization + Evolution`
is adopted as the one-line form of §3’s triple — with Verification named
separately from Semantics, matching the ParsED ≠ Checked ≠ Proved discipline
(assessment §2, adopted in App. A.2’s evidence-class correction). The
leverage hierarchy is adopted with its engineering discipline attached —
*demonstrate each level before the next becomes a dependency* — mapped:
(1) instructions → codegen profiles/F1; (2) algorithms → solver strategies;
(3) representations → I4 witnesses; (4) eliminate computation → I2/causal,
**with its falsifier caveat from B.4 item 7 travelling with it**;
(5) new structures → structure checklist + F4/L1; (6) mechanisms for
discovering structures → meta-evolution L2+, deferred. Read upward it is the
ambition; read downward it is the build order. That both readings hold is
the whole architecture.

---

## Appendix C — Verification against the complete assessment (2026-12-30)

The owner supplied the complete calculory.com assessment (all of §§1–16,
including its final substrate decision, which the earlier paste had cut
off). This appendix records the section-by-section verification of this
document set — `ROADMAP.md`, Appendices A–B above, `ARCHITECTURE-v1.md` —
against that complete text, performed by reading/grep on 2026-12-30.

**Factual check of the assessment’s §2 inventory:** every item it credits
the repository with exists (ESIR, dimensional types + `Convert`, enforced
contract/law/budget, certified search, lineage/cache, capability gating,
AoS/SoA, differential testing, promotion with witnesses/rollback, Rust
backend); `Parsed ≠ Checked ≠ Proved` is the shipped status lattice. Its
3,816,872-byte figure is ARCH §1’s *recorded* 2026-12-29 default-profile run,
not a current measurement (current measured data point: C backend
`portable_search` at 20,704 bytes, FRONTIER §1; Rust per-class budgets are
F1’s to measure).

| Assessment | Verdict in this document set |
|---|---|
| §1 competitors / bottlenecks | Adopted (§0.1–0.2, §1 table); “don’t rebuild all three” = App. A.2 order |
| §2 preserve foundation | Adopted (ARCH §6 retain; ROADMAP M0/M1 done) |
| §3 fabric, `P=(𝒮,𝒥,𝒞,𝒪,ℛ)`, Pareto `(T,M,E,B,V)` | Adopted (App. A.1 row 1; §3 triple) |
| §3.1 multi-mechanism fabric | Adopted as trigger-gated portfolio (ROADMAP sequence); native shipped, others deferred with triggers |
| §3.2 seven subsystems | Adopted as labels over existing files (App. A.1 row 2) |
| §4-I representation discovery, structure-first | Adopted (App. A.1 checklist; M5/F3) |
| §4-II causal engine | Adopted with falsifier caveat (App. A.1; M3 “demoted”) |
| §4-III thermodynamic model, reversible/sparse/locality | Adopted (App. A.1 `ℰ(P)` decomposition; I5) |
| §4-IV structural morphisms | Definition adopted, engine deferred — no consumer yet (App. A.3) |
| §4-V meta-evolution L1–L4, `Candidate≠Evidence≠Admission` | Adopted with layer gates + L3 meta-constraint rule (App. A.1; F4) |
| §5.1–5.5 future paradigms | Amended: workload shapes, not syntax; I6 already specifies `measured<T,σ>`; proof ladder re-ordered into evidence classes (App. A.2). Its `mass: kg` sketch remains a sketch |
| §6 renumbered M0–M7 + Phase 0–4 order | **Amended/rejected:** ARCH numbering normative; overlay mapping (App. A.2). Phase-0 freeze scoped to supported subset; effect system → F6 |
| §6 Phase 1 systems-language table | Exit gate adopted as long-term target; big-bang sequencing rejected (App. A.2). Monomorphization in its §9.2 technique list is inapplicable until generics exist — noted, not scheduled |
| §6 Phase 2 backend portfolio + self-hosting | Amended to trigger-gated candidates (App. A.2); self-hosting trigger unchanged |
| §7.1–7.3 algorithm/structural/invention discovery | Adopted as F3/F5/F4 sequence (ROADMAP steps 3/5/6) |
| §7.4 computational knowledge base | **Gap found in verification → fixed:** ROADMAP step 6 now names the promotion journal + lineage as the seed, with validity-domain/failure-condition fields triggered by the second admitted discovery |
| §8 spacecraft profiles + absolute separation | Adopted as policy; mechanisms as future-profile requirements (App. A.1) |
| §9 demand-driven runtime + KiB targets | Adopted (App. A.1; §5 here; ROADMAP F1 budgets incl. ≤64 KiB scientific) |
| §10 Crucible `(T,M,E,B,I,V)`, corpus, targets | Adopted (App. A.1); **gap fixed:** <100 ms compilation target (ARCH §13) now explicit in ROADMAP F1. Starter-vs-full corpus staged as the assessment itself stages it (§15 item 3 “start with”) |
| §11 seven ambitions reframed | Adopted (§2 here — independently convergent wording) |
| §12 repository tree (§B.1) | Adopted as capability map with triggers; no directories created (App. B.1) |
| §13 experiment triangle + Dec-31 constraint | Adopted (App. B.2; ROADMAP experiments table) |
| §14 disciplines + references | Adopted as study-with-consumer (App. B.3); Landauer already in-repo |
| §15 checklist 1–10 | Adopted as inventory, re-sequenced by gates; item 1 executed and measured (App. B.4; baseline since updated by cleanup: fast suite 370 tests / 369 pass / 1 skipped / 0 fail) |
| §16 hierarchy + formula | Adopted (App. B.5; ROADMAP north star) |
| **Final decision: A independent substrate (long-term) with B heterogeneous substrate (immediate)** | **Gap found → settled and recorded:** ROADMAP execution sequence now carries the decision verbatim in substance — B immediate, A the long-term direction, trigger order unchanged. Until this verification the decision was absent from the document set |

**Net verification result:** no material recommendation in the complete
assessment is unaddressed. Two items were absent (A/B decision, knowledge
base), one was present only in ARCHITECTURE-v1 (compilation target); all
three are patched into `docs/ROADMAP.md` as part of this verification.
Everything else was already adopted, amended with reasons, or rejected with
reasons in Appendices A–B.

*End of proposal. Nothing in this document is implemented by writing it;
each slice in §8 arrives, if it arrives, as code + test + owning-document
update, in that order of honesty.*
