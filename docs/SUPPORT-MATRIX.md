<!-- GENERATED FILE — do not edit by hand.
     Regenerate: node bin/eigenstate.mjs support-matrix > docs/SUPPORT-MATRIX.md
     Source: GRAMMAR_KINDS and BACKEND_SUPPORT in src/esir.mjs.
     tests/support_matrix.test.mjs asserts this file is current (CI equality
     check; docs/ARCHITECTURE-v1.md §15, M0 slice c). -->

# Eigenstate support matrix

The per-backend disposition of every construct the front end can produce,
derived from `GRAMMAR_KINDS` and `BACKEND_SUPPORT` in `src/esir.mjs`
(ESIR v0.2.0). This is the machine-checked form of "would this
compile, and what would be refused?"; `eigenstate compile --support`
answers it for a specific program, from the same records.

Dispositions:

- **lowers** — emitted when reached.
- **inert** — accepted with no codegen effect: declared intent whose
  `registered` status `eigenstate check` prints.
- **refuses** — the exact sentence the compile prints, wherever the
  construct appears (first use order, deduplicated).
- **unreached** — can only occur inside a construct this backend refuses;
  the enclosing refusal is the answer for it.
- **expression** — explicitly listed in the backend's `expressionKinds`;
  the printer lowers it or fails by name (builtin calls are refused by
  name per the tables below). Grammar membership alone is not a pass.
- **structural** — explicitly listed in the backend's `structuralKinds`;
  the walk visits it but no backend emits it as such: the program root,
  type annotations, law `over` clauses.

Two rules sit above these tables. The probation rule: a backend does not
emit a declaration whose S1 status is `registered` — "registered is a
one-version probation status" (docs/ARCHITECTURE-v1.md §14, decision 5);
inert kinds are exempt because registering intent is their declared role.
The fail-closed rule: a kind with no recorded disposition is refused with
a default sentence and fails the support-matrix test — a construct the
grammar gains cannot reach generated code unclassified.

## Backend: C (`c`)

Certified (`certify`) searches are refused as a strategy: branch and
bound is not implemented in this backend.

### C: dimension types

| Construct | Disposition |
|---|---|
| `layout` (AoS/SoA dimension) | refuses — layout dimension (the C backend has no AoS/SoA grid lowering) |

### C: declarations

| Construct | Disposition |
|---|---|
| `Fn` | refuses — fn declarations (the C backend has no statement emitter) |
| `Task` | refuses — task declarations (the C backend has no statement emitter) |
| `Record` | refuses — record declarations (value types are not lowered by the C backend) |
| `Space` | lowers |
| `Constraint` | lowers |
| `Law` | lowers |
| `Budget` | refuses — budget declarations (the C backend carries no counter) |
| `Contract` | refuses — contract declarations (the C backend checks no clauses) |
| `Quantity` | inert — registered intent, no codegen effect |
| `Capability` | inert — registered intent, no codegen effect |
| `Cost` | inert — registered intent, no codegen effect |
| `Profile` | lowers |
| `Service` | refuses — service |
| `Scope` | refuses — scope |
| `Store` | refuses — store |
| `Eigenstate` | lowers |

### C: statements

| Construct | Disposition |
|---|---|
| `Let` | unreached — only inside refused constructs |
| `Assign` | unreached — only inside refused constructs |
| `IndexAssign` | unreached — only inside refused constructs |
| `ExprStmt` | unreached — only inside refused constructs |
| `PrintStmt` | unreached — only inside refused constructs |
| `Return` | unreached — only inside refused constructs |
| `If` | unreached — only inside refused constructs |
| `While` | unreached — only inside refused constructs |
| `For` | unreached — only inside refused constructs |
| `Admit` | refuses — admit |
| `Refuse` | refuses — refuse |
| `Observe` | refuses — observe |
| `Fit` | refuses — fit |
| `Provide` | refuses — provide |
| `Replay` | refuses — replay |
| `race` | refuses — race |
| `par` | refuses — par |
| `Race` | refuses — race |
| `Par` | refuses — par |
| `Scope` | refuses — scope |
| `Space` | lowers |
| `Constraint` | lowers |
| `Contract` | refuses — contract declarations (the C backend checks no clauses) |
| `Service` | refuses — service |
| `Eigenstate` | lowers |

### C: expressions

| Construct | Disposition |
|---|---|
| `Number` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Bool` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `String` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Ident` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Unary` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Binary` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Field` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Index` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `ArrayLit` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `RecordLit` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Range` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Replay` | refuses — replay |
| `Call` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Cast` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Convert` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |

### C: structural forms

| Construct | Disposition |
|---|---|
| `Program` | structural — explicitly covered as a structural form; no backend emits it as such |
| `Dim` | structural — explicitly covered as a structural form; no backend emits it as such |
| `pair` | structural — explicitly covered as a structural form; no backend emits it as such |
| `target` | structural — explicitly covered as a structural form; no backend emits it as such |

### C: refused builtins

| Name | Sentence a compile prints |
|---|---|
| `len` | builtin 'len' |
| `push` | builtin 'push' |
| `print` | builtin 'print' |
| `round` | builtin 'round' (the C backend lowers floor and ceil only) |

### C: refused search strategies

| Name | Sentence a compile prints |
|---|---|
| `certify` | search strategy 'certify' (branch and bound, not yet in the C backend) |
| `subsample` | search strategy 'subsample' (the C backend enumerates the grid) |

### C: refused statement contexts

| Name | Sentence a compile prints |
|---|---|
| `Eigenstate` | 'eigenstate' inside a function body (no engine runs a search statement) |

## Backend: native (Rust) (`native`)

`certify` searches are enclosed in the emitted binary (interval branch
and bound); whatever the enclosure cannot carry is refused per reason,
by `certifyNativeBlockers`, before any toolchain runs.

### native (Rust): dimension types

| Construct | Disposition |
|---|---|
| `layout` (AoS/SoA dimension) | lowers — independent AoS/SoA grid paths and a runtime differential witness |

### native (Rust): declarations

| Construct | Disposition |
|---|---|
| `Fn` | lowers |
| `Task` | lowers |
| `Record` | lowers |
| `Space` | lowers |
| `Constraint` | lowers |
| `Law` | lowers |
| `Budget` | lowers |
| `Contract` | lowers |
| `Quantity` | inert — registered intent, no codegen effect |
| `Capability` | inert — registered intent, no codegen effect |
| `Cost` | inert — registered intent, no codegen effect |
| `Profile` | lowers |
| `Service` | refuses — service |
| `Scope` | refuses — scope |
| `Store` | lowers |
| `Eigenstate` | lowers |

### native (Rust): statements

| Construct | Disposition |
|---|---|
| `Let` | lowers |
| `Assign` | lowers |
| `IndexAssign` | lowers |
| `ExprStmt` | lowers |
| `PrintStmt` | lowers |
| `Return` | lowers |
| `If` | lowers |
| `While` | lowers |
| `For` | lowers |
| `Admit` | refuses — admit |
| `Refuse` | refuses — refuse |
| `Observe` | refuses — observe |
| `Fit` | refuses — fit |
| `Provide` | refuses — provide |
| `Replay` | lowers |
| `race` | refuses — race |
| `par` | refuses — par |
| `Race` | refuses — race |
| `Par` | refuses — par |
| `Scope` | refuses — scope |
| `Space` | lowers |
| `Constraint` | lowers |
| `Contract` | lowers |
| `Service` | refuses — service |
| `Eigenstate` | lowers |

### native (Rust): expressions

| Construct | Disposition |
|---|---|
| `Number` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Bool` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `String` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Ident` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Unary` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Binary` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Field` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Index` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `ArrayLit` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `RecordLit` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Range` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Replay` | lowers |
| `Call` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Cast` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |
| `Convert` | expression — explicitly covered by the backend printer; it lowers the kind or fails by name |

### native (Rust): structural forms

| Construct | Disposition |
|---|---|
| `Program` | structural — explicitly covered as a structural form; no backend emits it as such |
| `Dim` | structural — explicitly covered as a structural form; no backend emits it as such |
| `pair` | structural — explicitly covered as a structural form; no backend emits it as such |
| `target` | structural — explicitly covered as a structural form; no backend emits it as such |

### native (Rust): refused builtins

| Name | Sentence a compile prints |
|---|---|
| `len` | builtin 'len' |
| `push` | builtin 'push' |

### native (Rust): refused search strategies

None: every strategy the grammar names is lowered (the `certify` enclosure refusals are per-reason, reported by `certifyNativeBlockers`).

### native (Rust): refused statement contexts

| Name | Sentence a compile prints |
|---|---|
| `Eigenstate` | 'eigenstate' inside a function body (no engine runs a search statement; declare it at top level) |

