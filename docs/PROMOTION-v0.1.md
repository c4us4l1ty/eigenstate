# Offline candidate and promotion journal — v0.1

**Status:** implemented foundation for I4/I7, not a completed representation-evolution milestone. This is an offline JSON/CLI mechanism. It does not add `.es` syntax, change interpreter or native program semantics, propose candidates, or promote anything autonomously. The native transcendental work is separate from this mechanism.

## What is retained

`src/promotion.mjs` stores a directory with:

```
<promotion-dir>/
  candidates/<candidate-id>.json   write-once, content-addressed artifacts
  realizations/<digest>.es         retained Eigenstate source payloads
  promotions.log                   append-only, SHA-256-chained JSON records
```

A candidate id is the SHA-256 digest of its exact canonical JSON content,
excluding `id` and `admission`; evidence fields are not discarded as AST
annotations or source positions. `recordDigest` is the public helper for map,
domain, differential, bound, verifier, and journal records. Declaration lineage
keeps its separate AST-specific projection. The admission decision belongs to
the journal, so reviewing the
same candidate again does not silently rewrite its artifact. A candidate file
can be stored as a **hypothesis** without meeting the promotion gate. Existing
artifacts are never overwritten by promotion or rollback.

The log uses `eigenstate-promotion-log-v1`. Each record contains its sequence,
previous log digest, previous candidate, operation, candidate, origin, evidence,
measurements, admission and verification data. Records are canonical JSON with
sorted keys, one record per line, and a final newline. Replay checks the digest,
the chain links, contiguous sequence numbers, candidate artifact digests, and the
candidate/evidence copies in the log. It also requires the exact canonical JSON
bytes: blank lines, whitespace changes, key reordering, and a missing final
newline are refused rather than silently normalized. A writer holds
`.promotions.lock`, verifies the expected head, and appends one JSON line;
existing log bytes are never rewritten or replaced. An edited or partially
written journal is refused, not silently replayed. As with the
existing `store` chain, SHA-256 detects accidental edits; it is not a signature
against an attacker who can replace every file and recompute the chain.

## Candidate record

The required candidate fields are:

| Field | Meaning |
|---|---|
| `format` | `eigenstate-candidate-v1` |
| `ir` | digest of the candidate's semantic IR |
| `realization` | digest of the retained realization artifact |
| `payload` | optional `{kind: "eigenstate-source", text, digest}` source payload; its digest must equal `realization` |
| `semantics`, `previousSemantics` | observable-semantics digests; equal for a realization-only promotion |
| `change` | `realization` or `representation` |
| `origin` | source name, raw-source digest, lineage digest, and optional parent/closure |
| `evidence` | obligations, named passing tests, Crucible result, optional executable behavior, and witness digests when applicable |
| `measurements` | measurement evidence; non-empty for promotion |
| `witness` | `null` for a realization, or a representation witness for a hypothesis/representation candidate |
| `admission` | optional on input; `{decision: "promote", by, reason}` is required by the promotion gate |

When `payload` is present, its source text must be valid UTF-8 without lone
surrogates. Raw string digest inputs use the same Unicode requirement. Evidence
must contain only plain JSON objects, arrays, and JSON values; class instances,
`Date`/`Map`/`Set`, symbol-keyed or hidden properties, and extra array properties
are rejected instead of being discarded by canonicalization. The payload is
retained byte-for-byte under `realizations/` and its digest is checked on every
replay. Digest-only
candidates remain valid for journal-only history, but they cannot provide
executable behavior evidence. A candidate with `evidence.behavior` must include
a retained source payload; promotion and rollback execute that payload and
compare the actual backend, resolution, exit status, stdout, and stderr with the
record. `verify --execute` repeats the check for the current candidate.

A behavior record has `{backend, resolution, status, stdout, stderr, digest}`.
Its digest covers the other fields. The journal stores a separate behavior
verification containing the output digests and the behavior-record digest, so
replay can check that promotion and rollback used the same admitted observable
record. The interpreter path invokes the real CLI; the Rust path compiles and
runs the retained source. A custom `verifyBehavior` callback must return
`backend`, `resolution`, `status`, `stdout`, and `stderr`. Execution is explicit
and offline, not a capability-isolated production runner. Spawned execution has
a default 10-second timeout and 16 MiB output bound; both are configurable through
the library API. Static admission and witness refusals happen before payload
execution, and a journal-head change during admission invalidates the stale write.

`origin.sourceDigest` is the SHA-256 of the raw source text (`sourceDigest` in
the module). `origin.lineage` is the digest of the canonical lineage value
(`lineageDigest`). An optional `origin.closure` contains `{decl, digest}`
records from declaration lineage. A parent candidate, when present, is another
content digest. These fields make the origin and lineage part of candidate
identity rather than prose attached after the fact.

The journal validates the structure and digests of evidence; it does not rerun
an external test or Crucible command and does not treat a reviewer-supplied
`pass` as an independent proof. The admission record identifies who accepted
that evidence and why.

For promotion, every obligation must have a status at or above its declared
`required` status using the ESIR status lattice. `evidence.tests` must be a
non-empty array of named records with `status: "pass"` and a SHA-256 evidence
digest. `evidence.crucible` must name the corpus, have `status: "pass"`,
`noRegression: true`, and carry a result digest. `measurements` must contain at
least one JSON measurement value; it does not by itself claim a speedup or a
portable performance result.

For a realization candidate, `semantics === previousSemantics` and `witness`
must be `null`. The semantics digest must be defined by the producer as the
canonical digest of the observable result being preserved; the journal does not
invent that digest from a filename or a timing measurement.

## Representation witness

A representation candidate uses `representation-witness-v1` and names `from`,
`to`, `phi`, `inverse`, `domain`, `tolerance`, `differential`, and `bound`.
The schema is deliberately explicit:

- `phi` and `inverse` each contain a canonical JSON `map`, its `digest`, and a
  `typeCheck` record with `status: "pass"` and non-empty `from`/`to` dimension
  name arrays.
- `domain` contains a canonical JSON `spec`, its `digest`, and a positive
  integer `resolution`.
- `differential` contains the domain digest, the same resolution, a non-empty
  array of `{input, error}` samples, and `maxError` equal to the largest sample
  error. Its record digest covers the complete record except the digest field.
- `bound` is an `interval` or `analytic` record with a domain digest, an
  `enclosure` JSON value, a non-negative `maxError`, and its own record digest.
  The shipped verifier's enclosure also carries `boxEnclosures` (F3): per
  declared-domain cell, the cell's halving max and analytic Newton term plus
  outward-rounded interval enclosures of the conversion and advance maps
  over that cell. `maxError` is the worst cell total; the verifier
  recomputes the enclosures, requires an exact match, and checks each
  enclosure contains the point maps at the cell's vertices. Enclosure
  widths are map variation over the cell, not errors, and carry no
  tolerance gate; the RK4 halving term remains a labelled empirical
  estimate at cell vertices.
- Both differential and bound errors must be at most `tolerance`.
- `evidence.witnessDigest` is the digest of the complete witness and
  `evidence.phiDigest` is the digest of `phi.map`.

Validation checks internal consistency and JSON replayability. **It does not
prove the mathematical map or the enclosure.** Promotion additionally requires
an executable `verifyWitness(witness, candidate)` callback in the library API.
The callback must execute/check the maps and domain evidence and return a
`status: "pass"` verification record bound to `witnessDigest`, `phiDigest`,
`domainDigest`, `resolution`, and a `maxError` within tolerance. The record's
own digest covers all other fields. A JSON assertion without that executable
check is only a hypothesis.

The CLI intentionally does not load arbitrary verifier plugins. It ships two
named executable verifiers:

- `orbital-elements` (`src/representation.mjs`) — the ARCHITECTURE-v1 Appendix B
  pair (Cartesian state + RK4 ↔ orbital elements + Kepler). It recomputes the
  domain samples, the φ round-trip and the analytic/empirical bound from the
  witness itself, and executes the retained elements payload.
- `structural-workload` (`src/structural-witness.mjs`) — the M5 structural
  realizations (cell partition, hash-bucket index, series-prefix truncation). It
  rebuilds the declared domain for the member, recomputes every probe, requires
  the analytic bound to cover the measured differential (the partition bound is
  Higham's re-association term γ_(n−1)·Σ|t| on top of the exactly-zero skipped
  terms), and executes the payload to require that the program returns the
  member the witness claims.

Both fail closed on any tampered number. Promote with
`promote --witness-verifier orbital-elements` or
`promote --witness-verifier structural-workload`. A representation candidate promoted without a named
verifier, with an unknown verifier name, or whose verifier does not return
`pass`, is refused with:

```
representation candidate requires an executable witness verifier; record it as a hypothesis instead
```

This is a fail-closed boundary, not a claim that no verifier can ever be added:
a new representation pair joins by adding a named shipped verifier, never by
loading a plugin.

## Commands

```sh
# Record a hypothesis or a reviewed candidate without promoting it.
node bin/eigenstate.mjs candidate candidate.json --promotion /tmp/es-promotions --json

# Append an explicit realization admission decision.
node bin/eigenstate.mjs promote candidate.json --promotion /tmp/es-promotions \
  --by reviewer --reason "orbital parity and Crucible passed" --json

# Promote a representation candidate with the shipped Appendix B verifier.
node bin/eigenstate.mjs promote elements-candidate.json --promotion /tmp/es-promotions \
  --witness-verifier orbital-elements \
  --by reviewer --reason "Appendix B witness within tolerance over D" --json

# Promote an M5 structural candidate with the structural verifier.
node bin/eigenstate.mjs promote structural-candidate.json --promotion /tmp/es-promotions \
  --witness-verifier structural-workload \
  --by reviewer --reason "structural witness recomputed; payload returns the claimed member" --json

# Restore a retained candidate that was previously promoted.
node bin/eigenstate.mjs rollback <candidate-id> --promotion /tmp/es-promotions \
  --by reviewer --reason "restore the previous realization" --json

# Replay and verify the complete journal and its artifacts.
node bin/eigenstate.mjs verify /tmp/es-promotions --json

# Also execute the current retained realization and compare its behavior.
node bin/eigenstate.mjs verify /tmp/es-promotions --execute --json
```

`--promotion` is distinct from `--store`: the latter is the durable program
`store` used by `.es` execution. `promote` accepts an admission already present
in the input when `--by`/`--reason` are omitted; otherwise the flags provide the
explicit decision. `rollback` always requires a new rollback admission. If a
candidate declares behavior evidence, `promote` and `rollback` execute and check
it automatically; use `verify --execute` to check the current candidate again.

The library API exposes `openPromotion`, `writeCandidate`, `readCandidate`,
`readRealization`, `candidateDigest`, `validateCandidate`, `validateWitness`,
`validatePromotion`, `validateBehavior`, `makeBehaviorRecord`,
`executeCandidate`, `verifyCandidateBehavior`, `sourceDigest`, `lineageDigest`,
and `recordDigest`. `store.promote` and `store.rollback` return
the resulting status, candidate id, current id, and appended entry (or an
`already_current` result).

## What remains open

- A structural witness now promotes, but the gate's caveat is unchanged: each
  structural *family* is author-declared, and the search supplies only the
  member no author wrote. Promotion records the witness, not a claim that the
  family was discovered.
- The executable fixture promotes and rolls back two distinct source
  realizations and compares exact stdout, stderr, and exit status in both the
  interpreter and Rust paths. This closes the mechanical byte-identical
  rollback test, but it is not a real-workload Crucible admission or a claim
  that all language behaviors are preserved.
- Two verifiers are shipped (`orbital-elements`, `structural-workload`, with
  `tests/representation.test.mjs` and `tests/structural_witness.test.mjs` as
  their evidence). No other representation pair has one, arbitrary verifier
  plugins are not loaded, and there is no automatic Crucible runner integration.
  Those need real workload evidence, not a plugin that merely returns `pass`.
- No autonomous evolution, live self-modification, capability-isolated candidate
  execution, or unrestricted representation invention is implemented.
