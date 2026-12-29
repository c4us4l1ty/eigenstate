# Eigenstate — Vision & Architecture (authoritative)

> **Reconciliation (2026-12-29, per `docs/ARCHITECTURE-v1.md` Appendix A):**
> the vision's intent is unchanged; the engineering specification that answers
> it is `docs/ARCHITECTURE-v1.md` (sharpened thesis §0, evidence regimes §3,
> introduction order §8, roadmap §15). Where the two differ on engineering
> commitments, ARCHITECTURE-v1's frozen decisions (§14) govern; the vision
> remains the statement of *what we are building and why*.

> **Definition of what we are building:**
> *A general-purpose computational language in which meaning, correctness,
> resources, implementation, and optimization are jointly represented and
> continuously improved.*

This is not "a faster, safer, more expressive language." That is too small.
Eigenstate is a **new computational system** — the convergence of four
disciplines:

```
Programming Languages + Formal Methods + Automated Computational Discovery + Hardware-Aware Computation
```

Rust is only the bootstrap. The goal is that 2501, Hua, Helicity/Odderon,
Holonomy, Henosis, and Spacetime are eventually written in `.es`, because
`.es` lets you express what each of them currently hand-builds in Rust — and
lets the compiler *search, verify, and evolve* implementations rather than
forcing the programmer to write and check each one.

## 0. Why ordinary languages are the wrong shape for this workload

Rust, C, and TypeScript each optimize a single axis. None of them jointly
represent meaning, correctness, resources, implementation choice, and
optimization. For the owner's workloads — computational intelligence, physical
simulation, rendering, distributed systems, scientific computing, and systems
that do not yet exist — the bottleneck is not instruction speed. It is:

- **algorithm selection** (which method is even the right one),
- **computational elimination** (not computing what is unchanged, irrelevant,
  or already known),
- **correctness that travels** (evidence that survives optimization),
- **implementation evolution** (improving implementations without silently
  changing declared semantics).

Amdahl's law means no language can make arbitrary arithmetic 100× faster than
optimized C. The real gains come from **changing what work needs to be done**.
Eigenstate's job is to make that change expressible and discoverable.

## 0.5 Eigenstate must be leverage — the next transistor, the next N₂ + 3H₂ → 2NH₃

The user's bar is not "a good language." It is **leverage on the scale of the
transistor or the Haber–Bosch process.**

- The **transistor** did not make any single program faster. It removed a
  physical constraint (vacuum-tube size, heat, reliability) and *multiplied*
  the capability of every system built on it. Computation became something
  you could scale.
- **Haber–Bosch (N₂ + 3H₂ → 2NH₃)** did not make farming marginally better.
  It removed nitrogen as a binding constraint on food production and, with it,
  on population, cities, and civilization. An estimated two billion people are
  fed by it. One reaction changed the trajectory of the species.

Both are **constraint-removing multipliers**: a single enabling mechanism that,
once it exists, makes entire classes of previously-intractable work suddenly
possible. Eigenstate must be this kind of leverage. It must remove the
constraint that **every computation must be manually authored, manually
verified, and manually optimized** — and in removing it, multiply what a
programmer (and a civilization) can build.

This is why "beating Rust on a benchmark" is the wrong target. A benchmark
measures a point. Leverage measures a *trajectory*. Eigenstate's test is: does
it remove a constraint that, once removed, makes things possible that were not
possible before? If yes, benchmarks follow. If no, it is a curiosity.

## 0.6 What previous languages could not allow — Eigenstate must make it easy

This is the defining list. Every item below is something Rust, C, TypeScript,
Rattle, and Blood **cannot do natively** — not because they lack a feature,
but because their foundational abstraction (the procedure, the instruction
stream) makes these structurally awkward or impossible. Eigenstate's
state-and-transformation, design-space, and thermodynamic foundations make
each one natural.

### A. Self-replicating systems with open-ended evolution

Biology's deepest trick is not computation — it is **open-ended evolution**:
systems that reproduce, vary, and continuously generate *new forms*, without a
central controller and without converging on a fixed optimum. The research
(Langton's self-reproducing loops, Sayama's evoloops, von Neumann's reproductive
automata, Lenia) shows this requires: heredity, variability, differing fitness,
finite lifetime, finite space/resources — and crucially a **genotype/phenotype
decoupling** so the structural space of possible forms vastly exceeds the forms
occupied at any time ("unlimited heredity").

Previous languages can *simulate* a self-replicator by hand-coding each rule
and each generation. None make **self-replication and open-ended evolution a
first-class, expressible, searchable property of the language.** Eigenstate
must, because:

- **Self-replication is a transformation composition**: `offspring = T(parent,
  environment)`. The state-and-transformation model makes the replicator's
  genome, phenotype, and lineage explicit.
- **Open-endedness is a design-space property**: the `space`/`eigenstate`
  machinery can search for novel forms against constraints, and the `evidence`
  records lineage — exactly the genotype/phenotype decoupling that open-ended
  evolution needs.
- **Evolution is a substrate-level search**: a `cellular` rule block with
  local update is the natural substrate (evoloops, Lenia are CA). The
  design-space engine can run evolution *as* a search, not as a hand-written
  loop.
- **Reversibility matters**: a self-replicating system that can reversibly
  uncompute is thermodynamically cheaper and can be replayed — a first-class
  win no previous language exposes.

Eigenstate should make "write a self-replicating, open-endedly-evolving
system" a *short declaration*, not a multi-year Rust project.

### B. Real physics, not 3D models — the tree, the wood, the sky

The user's games (Hua, Odderon) must contain **no authored 3D models and no
skybox.** A tree must be a *real tree*: leaves with stomata, wood as a
hierarchical anisotropic biocomposite, the sky as the *actual sky* — the sun
running real fusion, Rayleigh scattering in the atmosphere. This is not a
rendering preference; it is a statement about what a simulation should *be*.

The research on wood (the user's own example) reveals the structure:

> Wood is a hierarchically structured natural composite. At the molecular
> scale, cohesion arises from **quantum electrodynamics** — covalent bonds,
> electrostatics, dispersion, hydrogen bonding. β-1,4-glucan chains form
> semicrystalline cellulose microfibrils embedded in a hydrogen-bonded
> hemicellulose matrix and a cross-linked aromatic lignin network. These
> self-assemble into nanofibrils → fibrils → macrofibrils → cell walls
> (primary + S1/S2/S3 secondary layers) → cells → fibers → annual rings →
> trunk. The result is porous cellular architecture, directional stiffness
> (microfibril angle controls anisotropy), and moisture-dependent swelling —
> properties that emerge from the hierarchy, not from a brown texture.

**Previous languages cannot express this** because they lack any notion of:

- **Multiscale law-to-emergence**: one law (QED at the molecular scale)
  composing through hierarchical assembly into a macro property. There is no
  language construct for "derive the macro from the micro."
- **Isomorphic structure across scales**: the same structural pattern
  (fibers in a matrix, channels for transport, porous architecture) recurs
  from molecular to macro. No language lets you express the *isomorphism* and
  reuse it.
- **Derived-not-authored geometry**: a tree's shape is not a mesh; it is the
  *consequence* of growth rules, water transport, light, and mechanics. The
  language must make geometry an *output of physics*, not an input asset.

Eigenstate makes this work because:

- **`law` + multiscale `transform`**: declare the physical law at each scale;
  the compiler/search derives the emergent structure. The tree is a
  `state` evolved by `transform`s governed by `law`s.
- **The sky is a `law`**: Rayleigh scattering, solar fusion, atmospheric
  optics are all declared `law`s; the visible sky is an `observe` projection of
  the evolved state — never a texture.
- **`cellular` / `region` substrates**: wood's hierarchical assembly is a
  local-rule, multiscale structure — expressible as nested `cellular`/`region`
  blocks, targetable at any fidelity.

This is the deepest test of the language: if Eigenstate can make a *real tree*
(emergent from QED through hierarchy) as naturally as a language makes a
sprite, it has done something no previous language could.

### C. Cross-domain isomorphism as a language primitive

The "isomorph ideas" research reveals the deepest structural principle. From
category theory and structuralism:

- **Objects are defined by their morphisms, not their internals.** Two
  structures are isomorphic if there is a structure-preserving bijection
  between them — they are *the same structure* under different labels.
- **Universal properties define objects up to isomorphism.** A product, a
  limit, an adjunction is specified by *what maps to/from it*, not by a
  particular construction. Any construction satisfying the property is
  interchangeable.
- **Functors preserve equations**: a theorem in one domain has a shadow in
  another. Morphisms "should be everywhere" — the universal mechanism for
  understanding, reasoning, and explanation, in every domain of knowledge.
- **Bertalanffy**: "formally identical or isomorphic laws are found in
  different fields, irrespective of the nature of the entities involved." The
  same differential equations govern fluid flow, heat conduction, and current.
- **West's scaling laws**: metabolic rate scales as a power law across
  27 orders of magnitude of organisms; cities show analogous scaling. The
  *same mathematical structure* organizes biology and urbanism.
- **Wigner's unreasonable effectiveness**: invariants — conserved quantities,
  symmetries, structural regularities that survive transformation — form
  mathematical structures. Precision of mathematical description corresponds to
  the endurance of the invariant.

**Previous languages have no notion of isomorphism.** They treat each domain's
data structures as bespoke. Eigenstate must make **isomorphism a first-class,
checkable, exploitable property**:

- A `law` or `type` can be declared **up to isomorphism** — specified by its
  universal property, with any concrete realization interchangeable. The
  compiler treats isomorphic realizations as equivalent and can translate
  between them.
- **Morphisms between laws**: the same structural pattern (a fiber-in-matrix
  composite, a channel network, a conservation law) expressed in chemistry,
  mechanics, and computation should be *the same object* to the language,
  translatable via a declared morphism. Write the law once; it holds wherever
  the isomorphism holds.
- **Functor-style translation**: a theorem proved about one realization
  carries, via the morphism, to all isomorphic realizations — so the
  `evidence` (proof, measurement) travels across domains automatically.

This is what makes Eigenstate **civilization-level**: it lets a civilization
express "the thing that makes a tree and the thing that makes a city and the
thing that makes a brain are, structurally, the same thing" — and have the
language *know* that, and exploit it. No previous language can.

### D. Thermodynamic-aware, reversibility-native computation

(Covered in depth in `RESEARCH-LANDAUER.md`.) Previous languages are
thermodynamically oblivious: they have no concept of erasure cost, no
reversibility checking, no energy budget, no substrate awareness. Eigenstate
makes **logical reversibility a checkable proof obligation**, **event-driven
sparsity the default execution model**, **data movement an optimizable
property**, and **Landauer's floor a real searchable objective**. This is
leverage: it removes the constraint that computation must be irreversibly,
densely, clocked — and lets the same program approach the floor on von Neumann,
non-von Neumann, or neuromorphic hardware.

### E. The unifying claim

What ties A–D together is that each is a case of the **same structural move**:
**express the invariant / the law / the universal property, and let the
system derive, search, and verify the concrete realization.** Self-replication
is a transform composition with a search over forms. A real tree is a law
composed through hierarchy into emergence. Isomorphism is a morphism between
laws. Reversibility is a proof that no erasure occurs.

Previous languages all describe **operations**. Eigenstate describes
**structures, laws, and their transformations** — and searches over them. That
is the difference between a tool that executes instructions and a lever that
removes a constraint on what can be built. That is the transistor. That is
Haber–Bosch. That is the leverage Eigenstate MUST bring.

## 1. Three layers — do not collapse them, do not discard the thesis

Eigenstate contains three products that must share one semantic foundation:

- **Eigenstate A — the computational design-space engine.** Finds superior
  implementations among constrained alternatives, evaluates them, and produces
  evidence. *This is the existing thesis; preserve it.*
- **Eigenstate B — the general-purpose programming language.** Compiles
  arbitrary programs, controls memory, schedules execution, manages
  concurrency, targets hardware.
- **Eigenstate C — the evolving computational system.** Generates, evaluates,
  compares, and promotes new implementations while retaining formal
  guarantees and reproducible lineage. *This is where 2501 converges.*

The central thesis that must survive: **make consequential change explicit,
searchable, and accountable.** The bounded design space
`D = (L, I, V, P, O, E)` — Laws, Invariants, Variations, Profiles, Objectives,
Evidence — is not thrown away; it is expanded into a full language.

## 2. Architecture

```
.es source
  │
  ▼
1. Semantic frontend
   Parsing · type inference · effects · units · laws · contracts
  │
  ▼
2. Eigenstate Semantic IR  (critical layer)
   Typed computation graph · data dependencies · ownership · proof obligations · error bounds
  │
  ▼
3. Optimization & design-space engine
   Algorithm selection · scheduling · fusion · layout search · approximation · parallelization
  │
  ▼
4. Multi-level lowering
   Domain IR → Loop IR → Vector IR → Hardware IR
   → CPU (native/SIMD) · GPU (compute shaders) · Portable (WASM)
  │
  ▼
5. Evidence & evolutionary feedback
   Verification · profiling · reproducibility · candidate lineage · promotion/rollback
```

**Eigenstate owns the meaning of programs.** MLIR/LLVM are downstream
transformation and code-generation infrastructure, not the definition of the
language. Build an Eigenstate-owned semantic IR; investigate MLIR as a
backend.

## 3. The novel abstractions (beyond variables / loops / if-else)

The deepest direction: **make the computational state space the primary
abstraction**, not the procedure. A program is a composition of transformations
`S_{t+1} = T(S_t, θ)`, each with a domain, permitted input/output states,
invariants, and cost.

| Construct | Represents |
| --- | --- |
| `state` | A typed, potentially evolving system state |
| `transform` | A transformation between states |
| `law` | Semantic rules governing transformations |
| `invariant` | A property that must remain true |
| `observe` | A measurement or projection of state |
| `variation` | A permitted alternative implementation |
| `fidelity` | An approximation and error contract |
| `profile` | A hardware/resource execution environment |
| `evolve` | Generation and evaluation of new candidates |
| `replay` | Reproduction of an execution from recorded inputs |

### 3.1 Computational laws as first-class constructs

A function is associated with a `law`. The compiler then knows the
computation's mathematical system and can: check types and units, generate
invariant checks, find optimizations that preserve declared semantics, reject
transformations that violate the law, compare alternative numerical
implementations, and attach reproducible evidence.

**A declared law is not automatically a proven law.** Eigenstate needs
explicit proof obligations, assumptions, and validation methods. A simulation
passing an energy-conservation test is not thereby proven to implement
Newtonian mechanics. That separation is part of the language's semantics.

### 3.2 Fidelity types: computation with explicit approximation

Precision (`f32`/`f64`) is not fidelity. A double-precision calculation can be
physically inaccurate; a high-accuracy one can be wasteful. Propose:

```
Fidelity<M, ε, D>   where M = mathematical model, ε = permitted error, D = valid domain
```

The compiler can choose among low/medium/high-fidelity implementations based
on the actual error budget, and **propagate error through dependent
calculations** (Jacobian-based uncertainty, interval arithmetic, validated
numerics). This lets a simulation allocate computational effort by physical
significance rather than blindly applying maximum precision everywhere.

### 3.3 Memory as a mathematical resource

Combine affine/linear types, region-based allocation, ownership inference,
explicit data-layout descriptions, cache-aware scheduling, and compile-time
lifetime/alias analysis. Go further: expose the distinction between **logical
data structure** and **physical memory layout** (AoS vs SoA vs AoSoA vs
compressed vs GPU buffers), and let the design-space engine search layouts
against a target — while keeping them inspectable, not opaque.

### 3.4 Dependency-aware computation

**The strongest performance opportunity.** Maintain a dependency graph
`G = (V, E)`; when an input changes, recompute only the affected subgraph.
Self-adjusting computation has demonstrated 3-order-of-magnitude wins.
Generalize without turning every program into a reactive framework via:
explicit dependency tracking, memoization with semantic validity conditions,
incremental computation, change propagation, ownership-aware invalidation,
deterministic replay. **The runtime should understand the history of
computation, not just the instructions being executed now.**

### 3.5 Effects as capabilities

Koka-style algebraic effects and handlers, unified into a resource model.
Effects are visible to the optimizer and execution model. A function that reads
external state is not interchangeable with a pure one; a nondeterministic
function cannot be replayed as if deterministic. Compositional and
machine-checkable — critical for 2501, distributed systems, cryptography, and
reproducibility.

### 3.6 Computation as a search space

The programmer specifies what is permitted, what must remain true, and what to
optimize; the system explores candidates. The search space goes beyond
hand-written alternatives to include loop interchange/tiling, kernel fusion,
data layout, allocation strategies, parallel decomposition, numerical
algorithms, precision, scheduling, and hardware implementations. A candidate
is an object with a lineage `C_i = (S_i, T_i, I_i, P_i, O_i, E_i)` — source,
transformations, invariants, profile, objectives, evidence — all preserved.
The optimizer uses **measured cost**, never source aesthetics or misleading
operation counts. It must preserve the possibility that **no candidate
satisfies the constraints.**

## 4. Type system

Beyond primitives, types must **compose**:

| Family | Examples | Purpose |
| --- | --- | --- |
| Primitive | `i64`, `f64`, `bool` | Basic computation |
| Dimensional | `Length`, `Mass`, `Energy` | Dimensional correctness |
| Geometric | `Vector3<WorldFrame>` | Coordinate-aware computation |
| Numerical | `Approx<T, ε>` | Explicit approximation |
| Probabilistic | `Distribution<T>` | Uncertainty-aware computation |
| Temporal | `Instant`, `Duration` | Time semantics |
| Resource | `Region<T>`, `Buffer<T>` | Memory ownership and layout |
| Concurrent | `Task<T>`, `Channel<T>` | Parallel execution |
| Proof | `Proof<P>` | Evidence of a proposition |
| Effect | `Result<T, E>` + effect rows | Failure and execution effects |

`Vector3<WorldFrame> ≠ Vector3<BodyFrame>` even though both have three floats —
that distinction prevents entire classes of physics errors.

**Dependent / refinement types** (Rattle's direction), used where useful without
making every function a theorem-proving exercise. Distinguish: statically
established properties, properties discharged by an automated solver,
runtime-checked conditions, empirically tested properties, and assumptions
that remain unverified.

## 5. Three levels of optimization

1. **Instruction optimization** — SIMD, instruction selection, register
   allocation, vectorization. Incremental gains.
2. **Algorithmic optimization** — replace an expensive algorithm; change
   complexity, exploit structure, remove unnecessary operations. Large gains.
3. **Computational elimination** — avoid computing what is already known,
   unchanged, irrelevant to the required fidelity, or derivable from existing
   results. **Orders-of-magnitude gains.**

Eigenstate targets level 3 through its fidelity, state, and design-space
abstractions — adaptive resolution, multirate integration, sparse computation,
hierarchical representations, event-driven simulation, reduced-order modeling,
incremental computation.

## 6. Compiler design for speed

| Mechanism | Desired property |
| --- | --- |
| Incremental semantic analysis | Recheck only affected declarations |
| Parallel compilation | Compile independent modules concurrently |
| Content-addressed artifacts | Reuse identical compilation results |
| Query-based compiler architecture | Cache individual semantic computations |
| Deterministic builds | Same inputs + toolchain → reproducible outputs |
| Fine-grained dependency tracking | Avoid unnecessary invalidation |
| Separate debug/release pipelines | Fast iteration without sacrificing release opt |
| Incremental linking | Avoid rebuilding unaffected binary sections |
| Cross-module optimization | Optimize across abstraction boundaries |
| Profile-guided optimization | Use actual execution data |

The compiler is its own research project with a measurable performance budget
per stage. Do not let it become one enormous `main.rs`.

## 7. The first concrete deliverable

> An Eigenstate-native program that compiles into an independently executable
> native binary, produces the same verified result as its optimized Rust
> counterpart, and demonstrates at least one measurable capability that the
> Rust-only workflow lacks.

That is the point where Eigenstate becomes a language rather than a language
proposal. It is the foundation on which 2501, Hua, Helicity, and the rest of
the ecosystem converge.

## 8. Evidence-gated build sequence

Do not implement all abstractions simultaneously. Each phase has an exit
condition.

- **Phase I — Semantic foundation.** Formal spec, lexer, parser, AST, typed
  HIR, general-purpose functions/modules, static type system, error/effect
  semantics, units and dimensional types.
  *Exit: Eigenstate can express and type-check useful general-purpose programs.*
- **Phase II — Semantic IR.** Eigenstate Semantic IR, SSA representation,
  explicit data dependencies, ownership/resource analysis, transformation
  interfaces, semantic verification.
  *Exit: the same program can be represented and transformed without losing its
  essential semantic contracts.*
- **Phase III — Native compilation.** LLVM/MLIR integration, native CPU
  backend, SIMD, memory-layout optimization, debug info, linking.
  *Exit: compile and execute real programs without hard-coded Rust adapters.*
- **Phase IV — Advanced execution.** Parallel execution, structured
  concurrency, incremental computation, resource-aware scheduling, GPU backend,
  fidelity/approximation contracts.
  *Exit: measurable improvements on multiple real workloads.*
- **Phase V — Design-space optimization.** Candidate generation, algorithm
  alternatives, constraint checking, multi-objective optimization, automated
  profiling, reproducible evidence.
  *Exit: find superior implementations that manual optimization misses.*
- **Phase VI — Evolutionary computation.** Isolated candidate compilation,
  transformation lineage, automated verification, performance evaluation,
  atomic promotion, rollback.
  *Exit: safely improve implementations without silently changing declared
  semantics.*
- **Phase VII — Ecosystem.** Package manager, cross-language interop, LSP,
  debugger, documentation tooling, stable ABI, cross-platform support.
  *Exit: Eigenstate supports independent projects, not just the owner's repos.*

Keep Rust as the bootstrap implementation language for now. Self-hosting is a
consequence of a stable spec, not a prerequisite.

## 9. The five decisions to freeze

1. **Semantic foundation:** a typed, effect-aware, state-and-transformation
   model, with ordinary imperative and functional programming supported.
2. **Intermediate representation:** an Eigenstate-owned semantic IR, with
   multiple lowering levels and MLIR/LLVM integration downstream.
3. **Performance strategy:** traditional compiler optimization + algorithm
   selection + incremental computation + memory-layout optimization +
   fidelity-aware execution.
4. **Correctness:** refinement/dependent types where useful, formal contracts,
   ownership guarantees, proof-carrying transformations, runtime checks,
   reproducible empirical evidence.
5. **Evolution:** implementations as versioned candidates with explicit
   constraints, lineage, isolated evaluation, and controlled promotion.

## 10. Benchmark methodology (Eigenstate Crucible)

Every benchmark has at least four implementations: optimized C, optimized
Rust, TypeScript, Eigenstate — plus a specialized library where relevant.
Metrics are kept separate and reported as a Pareto frontier, not collapsed
into one score: runtime, throughput, memory, allocations, energy, compilation
time, edit-to-verdict latency, binary size, correctness, development effort.

**Never confuse a faster benchmark with a better language.** A language must
improve the relationship between programmer intent, generated computation,
correctness, and hardware utilization.

## 11. Strategic rule

Do not port all six projects just because Eigenstate exists. First establish
the language is better on **one real workload**, then expand. A language that
forces all projects onto unvalidated abstractions multiplies problems rather
than eliminating them.
