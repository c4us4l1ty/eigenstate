# Eigenstate — Research: Landauer's Limit and the Biological/Physical Computation Models That Approach It

> Goal: push Eigenstate so close to the thermodynamic floor of computation that
> it is constrained only by the available hardware — von Neumann, non-von
> Neumann, and neuromorphic — and not by the language's own unnecessary
> erasure, data movement, or recomputation.

This document records the research and extracts the **mechanisms** that let
biology and physical systems approach Landauer's limit, then maps each
mechanism to an Eigenstate language/compiler abstraction.

## 1. Landauer's limit — the floor

**The principle (Landauer, 1961).** Any logically irreversible manipulation of
information — erasing a bit, merging two computation paths — must dissipate at
least

```
E_min = k_B · T · ln(2)
```

of heat into a thermal bath at temperature T. At room temperature (300 K):

```
k_B T ln 2 ≈ 2.87 × 10⁻²¹ J ≈ 0.018 eV ≈ 3 zeptojoules per bit erased
```

The bound was measured directly by Bérut et al. (Nature, 2012) using a
colloidal bead in a double-well optical trap: the mean dissipated heat
saturated at exactly k_B T ln 2 as the erasure was slowed toward quasi-static.

**What it does and does not charge.**
- **Erasure is the priced act, not computation.** Erasing an unknown bit
  collapses two distinguishable states into one (a many-to-one map), shrinking
  phase-space volume by 2; the entropy drop k_B ln 2 must leave as heat.
- **Reversible operations carry no fundamental minimum.** NOT, CNOT, Toffoli,
  Fredkin, swap, and copying onto blank memory are one-to-one; Bennett (1973)
  proved **any computation can be performed reversibly** with zero Landauer
  cost in principle. The price is bookkeeping (keeping history), not heat.
- **It is not "every operation costs kT ln 2."** A known bit has zero entropy
  to lose; a biased bit costs k_B T ln 2 · H(p), less than the full bound.

**Finite-time generalization.** The bound is asymptotically reachable only
quasi-statically (τ → ∞). Finite-time erasure obeys

```
W(τ) = k_B T ln 2 + W_dis(τ),  where W_dis(τ) = a/τ
```

so **faster operation costs more**. This is the central tension: reversibility
and adiabaticity trade speed for energy. The design-space engine must reason
about this trade-off explicitly.

**Temperature dependence (the hardware lever).**

| Environment | T | k_B T ln 2 |
| --- | --- | --- |
| Room temp (CMOS) | 300 K | 2.87 × 10⁻²¹ J |
| Liquid nitrogen (cryogenic logic) | 77 K | 7.4 × 10⁻²² J |
| Liquid helium (superconducting) | 4 K | 3.8 × 10⁻²³ J (75× smaller) |
| Dilution fridge (quantum) | 0.01 K | 9.6 × 10⁻²⁶ J |

**Current gap.** Modern CMOS dissipates ~10⁻¹⁶ J per switch — **~10⁹× above
the floor**. A GPU runs ~10⁻¹¹ J/FLOP. A 64-bit FLOP runs a few million to
tens of millions above the Landauer cost of erasing 64 bits; a DRAM fetch runs
**~10¹⁰×** the thermodynamic price of destroying the same data. The physics
floor is set by erasure, but **the real bill is data movement** (charging/
discharging wire capacitance to shuttle bits across distance).

## 2. How far biology and physical systems get

### 2.1 The brain

- ~20 W metabolic power, 86 billion neurons, ~10¹⁴–10¹⁶ synaptic operations/s.
- Energy per synaptic event: **~10⁻¹³–10⁻¹⁴ J** (femtojoule to low picojoule).
- A 2026 National Science Review analysis (strange-attractor / nonlinear
  framework) estimates the brain's Landauer power limit at ~2.37 W and its
  actual computing+communication power at ~3 W — **~1.26× the limit, ~79%
  efficiency**. This is a modeling claim with a specific (nonlinear) model;
  more conservative estimates place the brain 10⁸× above the floor, but still
  8–10 orders of magnitude better per-joule than silicon's ~10⁹ ops/J.
- **Communication costs ~35× computation** in cortex (PNAS): the energy goes
  to moving signals, not to arithmetic — exactly the data-movement insight.

**Brain mechanisms that buy efficiency:**
1. **Sparse, event-driven activity** — only firing neurons consume dynamic
   energy; inactive neurons draw near-zero leakage.
2. **Massive parallelism** — 10¹⁴–10¹⁵ local operations simultaneously.
3. **Co-located memory & computation** — synaptic weights sit next to the
   neuron; no off-chip DRAM, no von Neumann bus.
4. **Analog / multi-state signaling** — ~4.7 distinguishable states per
   synapse, not binary; continuous membrane potentials.
5. **Cooperative/collective dynamics** — strange attractors and global
   cooperation compute via the spatiotemporal structure, not linear
   superposition.
6. **Chemical/electrochemical signaling** — very efficient energy transport.

### 2.2 DNA / molecular computing

- **~5 × 10⁻²⁰ J per operation** (hybridization/ligation), i.e.
  **~2 × 10¹⁹ operations per joule**.
- The second-law ceiling at room temperature is ~34 × 10¹⁹ irreversible ops/J
  — so **DNA operates within ~17× of the thermodynamic maximum**, vs silicon's
  10⁹ ops/J (a ~10¹⁰× gap).
- **Massive parallelism**: 10¹⁴–10²⁰ operations/sec in a test tube; trillions
  of molecules reacting simultaneously.
- **ATP-fueled, ambient temperature** — no heat-dissipation problem of
  electronics.
- **Reversibility in chemistry**: enzymatic cycles with ATP-driven reversals
  recycle components; "compuzymes" perform reversible bond formation/cleavage.
- **Input-as-fuel**: Shapiro's ATP-free automaton uses the DNA input molecule
  itself as the energy source — hydrolysis of the input's backbone drives the
  computation, so the substrate is both data and fuel.
- **Storage density**: ~1 bit per nm³ vs silicon ~10⁻⁶ bit/nm³.
- **Trade-off**: slow per-operation (seconds–minutes, diffusion-limited), but
  volumetric parallelism and energy efficiency are exceptional.

### 2.3 Reversible & adiabatic computing (the digital route to the floor)

- **Bennett's compute–copy–uncompute (1973):** run forward saving all
  intermediates → reversibly copy the answer to a blank register (CNOT) → run
  backward to uncompute the garbage. Nothing erased → no Landauer cost.
- **Universal reversible gates:** Toffoli (CCNOT) and Fredkin (controlled-SWAP);
  both one-to-one, conservative (bit-count preserving).
- **Adiabatic / charge-recovery switching:** ramp supply voltage slowly through
  a resonant power clock. Dissipated energy:
  `E_diss = (RC/T) · C·V² → 0` as transition time T → ∞.
  Most of the signal energy is returned to the supply instead of burned.
- **The two adiabatic rules (Frank):** never turn a switch on with a
  voltage difference across it; never turn it off with current through it.
  Obeying both makes erasure **impossible** — the circuit is necessarily
  logically reversible.
- **Measured:** Vaire's Ice River chip (2025, 22 nm) — adiabatic reversible
  circuits + on-chip resonator, ~30% less energy than conventional drive at
  500 MHz.
- **Costs:** history memory (garbage bits), reduced speed/pipelining, area
  overhead, leakage that eats the savings at small nodes.

**Key distinction:** logical reversibility alone saves nothing in ordinary
CMOS (its losses are ½CV² charging, far above Landauer). The energy saving
needs **both** logical reversibility **and** adiabatic (physically reversible)
switching.

### 2.4 Cellular automata

- **Massive parallelism + locality**: uniform local rules, no global control,
  no tape, no actions at a distance. Energy is spent on local state updates,
  not long-distance signaling.
- **Turing-universal**: Rule 110 (1-D, 8-neighborhood), Game of Life (2-D,
  B3/S23) — a single byte of rule can compute anything.
- **Computation via solitons**: persistent, particle-like propagating
  patterns carry information and interact; no central controller.
- **Self-reproduction**: von Neumann's CA; computation embedded in
  reproduction.
- **Edge of chaos / self-organized criticality**: the trade-off between
  computational universality and efficiency. Asynchronous updating can break
  the trade-off, reaching reachable states faster while retaining universality.
- **Computational irreducibility (Wolfram):** some computations have no
  shortcut — the only way to know the outcome is to run them. This bounds how
  much any compiler can eliminate.

### 2.5 Neuromorphic hardware

- **Event-driven, sparse, asynchronous**: neurons update only on spikes;
  communication via Address-Event Representation (AER) — point-to-point event
  messages, no global clock, no von Neumann bottleneck.
- **Co-located memory & compute**: weights and state in on-chip SRAM next to
  the neuron; no off-chip DRAM during inference.
- **Measured efficiency:**
  - TrueNorth: 1M neurons, 256M synapses, 65–70 mW, **26 pJ/synaptic op**,
    ~5.7 × 10¹² SOPS/W.
  - Loihi 2: **~1 pJ/synaptic op**, ~1000× more efficient than GPUs on
    sparse spiking workloads; on-chip STDP learning.
  - Break-even: spiking beats dense ANN when `T·r < E_MAC/E_AC ≈ 5.1` —
    i.e. **short windows + sparse activity**. Sparsity of input representation
    matters as much as the processor.
- **Analog subthreshold**: femtojoule/op, direct physical emulation of neural
  dynamics.
- **The bet validated**: 100–1000× energy advantage on event-driven, sparse
  workloads (DVS sensing, low-power pattern recognition) — not on dense
  arithmetic.

## 3. The extracted mechanisms — what makes a computation approach Landauer

Across biology, DNA, reversible logic, CA, and neuromorphic hardware, the
efficiency mechanisms are **not** about faster arithmetic. They are about
**not doing unnecessary irreversible work**. The recurring mechanisms:

| # | Mechanism | Where it appears | Why it approaches the floor |
| --- | --- | --- | --- |
| 1 | **Reversibility** — no erasure; compute-copy-uncompute | Bennett, reversible gates, DNA enzymatic cycles | Removes the only fundamentally-priced act |
| 2 | **Sparsity / event-driven** — compute only when state changes | Brain spikes, neuromorphic AER, DNA reactions | Energy scales with activity, not capacity |
| 3 | **Locality** — local interactions, no global data movement | CA, neuromorphic co-located memory, brain synapses | Data movement (not arithmetic) is the real bill |
| 4 | **Massive parallelism** — many simple simultaneous units | DNA test tube, CA grid, neuron array | Volumetric throughput without per-unit control overhead |
| 5 | **Analog / multi-state** — more than 1 bit per element | Brain (4.7 states/synapse), subthreshold analog | More computation per unit energy; fewer erasures |
| 6 | **Thermodynamic driving** — free-energy minimization as compute | DNA self-assembly, input-as-fuel | Computation powered by spontaneous chemistry, not clocked charge |
| 7 | **Dependency-aware elimination** — don't recompute what didn't change | Brain reuse, self-adjusting computation | Removes whole subcomputations (level-3 optimization) |
| 8 | **Self-organized criticality** — balance universality & efficiency | CA edge of chaos, brain attractors | Maximizes information flow per energy |
| 9 | **Deterministic replay** — same inputs → same state | All biological systems | Makes recomputation eliminable and verifiable |
| 10 | **Adaptive resolution** — allocate effort by significance | Brain (sparse), fidelity-aware solvers | Spend energy only where it matters |

## 4. What this means for Eigenstate's design

The user's target: Eigenstate should be **only constrained by the hardware**
(von Neumann, non-von Neumann, neuromorphic), not by the language's own
unnecessary erasure, data movement, or recomputation. That means the
mechanisms above must be **native, first-class abstractions** — not
optimizations the programmer hand-writes.

### 4.1 Reversibility as a language property, not a hardware detail

Eigenstate should make **logical reversibility a first-class, checkable
property of a program**, not a manual discipline.

- A `reversible` block declares that its computation must be invertible; the
  compiler enforces it (no destructive overwrites, no many-to-one merges) and
  emits a **compute–copy–uncompute** schedule.
- The language tracks **garbage**: intermediate values that must be retained
  for invertibility, and the `uncompute` that reclaims them — making the
  space/speed trade-off explicit and searchable.
- `reversible fn f(x) -> y` carries a proof obligation that the mapping is
  bijective (or is made so via ancilla/history).
- This is the **proof-carrying** idea from Rattle, applied to thermodynamics:
  reversibility is the proof that Landauer's toll is not coming due.

### 4.2 Sparsity and event-driven execution as the default

Eigenstate's execution model should be **event-driven and sparse by
construction**, not clocked-and-dense:

- Values are **logical, persistent cells** that update only when their
  dependencies change — the language's answer to the brain's "spike only on
  threshold crossing" and neuromorphic AER.
- A computation is a **set of transformations** (`transform`) applied to
  `state`; the runtime schedules only the affected subgraph (mechanism 7 +
  ARCHITECTURE-v1 I2's dependency-aware (causal) computation).
- `event` / `spike` primitives let programs express sparse, asynchronous
  signaling directly, targetable at neuromorphic hardware.

### 4.3 Locality as a first-class concern

Data movement is the real energy cost. Eigenstate should make **locality an
explicit, optimizable property**:

- `region` / `layout` declarations (from ARCHITECTURE-v1 §11's memory-and-layout model)
  specify co-location of data and compute — the neuromorphic principle.
- The design-space engine **searches data layouts** (AoS vs SoA vs local
  buffers vs GPU buffers) against a target, minimizing movement.
- Local transformations (`local` rule blocks) mirror CA: a transformation
  that depends only on a neighborhood, with no long-distance dependencies.

### 4.4 Massive parallelism + local rules (cellular automata as a substrate)

A `cellular` declaration expresses a uniform local-rule computation over a
grid — the CA model, native. This is the natural substrate for:
- Hua's voxel world (chunked, local update),
- Helicity's field evolution,
- diffusion/reaction systems.
The compiler can target it at GPU (one thread per cell) or neuromorphic
(one unit per cell) or a reversible CA substrate.

### 4.5 Fidelity types — allocate energy by significance (mechanism 10)

The `tolerance ε` numeric contract (ARCHITECTURE-v1 §8 I3) is the language-level expression of "spend
energy only where it matters." Combined with sparsity, it lets the
design-space engine choose low-energy, low-fidelity representations for
regions where the error budget allows — the biological principle of sparse,
adaptive effort — rather than maximum precision everywhere.

### 4.6 Hardware-agnostic semantics, substrate-aware lowering

The deepest implication: **Eigenstate's semantics must not bake in von
Neumann assumptions.** The same `state`/`transform`/`law` program should
lower to:
- a **von Neumann** backend (deterministic, incremental, reversible-aware),
- a **non-von Neumann** backend (dataflow, cellular, data-parallel),
- a **neuromorphic** backend (spiking, event-driven, sparse),

with the design-space engine **choosing the substrate** against the energy
objective and the fidelity constraints — and the **evidence** recording which
substrate was chosen and why. This is exactly "only constrained by the
hardware."

### 4.7 Thermodynamic accounting as a first-class metric

Eigenstate should **measure and report** the thermodynamic cost of a
computation against Landauer's floor:

- Per-operation energy, with the irreversible erasures counted explicitly.
- A `thermo` report: `ops`, `bits_erased`, `min_heat = bits_erased · k_B T ln 2`,
  `measured`, `efficiency = min_heat / measured`.
- The design-space engine **optimizes for the ratio** (or for the absolute
  floor), not just wall-clock time — making the Landauer limit a real,
  searchable objective rather than an abstraction.

## 5. The concrete consequence for the build

This research adds a **new axis to the design-space objective (ARCHITECTURE-v1 §0)**:
**thermodynamic efficiency**, alongside correctness, runtime, memory, and
compilation time. Eigenstate's candidates are now `C_i = (S, T, I, P, O, E)`
where **E (evidence) includes thermodynamic cost**, and the optimizer searches
for implementations that minimize erasure, data movement, and recomputation —
the three things that actually cost energy above the floor.

The language primitives this implies (on top of ARCHITECTURE-v1 §8's introduction list):

- `reversible` block / `reversible fn` — enforced logical reversibility with
  compute–copy–uncompute scheduling and garbage tracking.
- `state` cells with **dependency-driven, event-driven** update (sparse by
  construction).
- `cellular` rule blocks — uniform local-rule computation over a grid.
- `region` / `layout` — explicit co-location and data-layout declarations.
- `fidelity` — error-budget-driven representation choice.
- `thermo` — thermodynamic cost accounting against Landauer's floor.
- Substrate selection: `target { von_neumann | dataflow | cellular | neuromorphic }`
  as a design-space dimension the engine searches.

With these, Eigenstate's programs can be written to **avoid erasure, avoid
data movement, avoid recomputation** — the three unnecessary costs — and the
compiler can search, verify, and lower them onto whichever substrate is
closest to the thermodynamic floor. That is the path to being "only
constrained by the hardware."
