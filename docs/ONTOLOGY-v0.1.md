# The L4 ontology interface (v0.1) — interface only

Status: **`interface-only`**. This document describes a vocabulary that can be
validated and nothing that can be computed with. There is no reasoner, no
inference, no consistency check, no candidate generation, and no engine in this
repository that reads a document written in it. Every capability the other layers
have is listed as `false` in `CAPABILITIES` (`src/ontology.mjs`), and that object
is what `eigenstate ontology` prints, so the claim is a value a test reads rather
than a paragraph a reader has to trust (`tests/ontology.test.mjs`).

Regenerate nothing here: this file is hand-written prose about a module whose
behaviour is pinned by tests. `node bin/eigenstate.mjs ontology` prints the
machine-readable interface.

## 1. Why an interface exists at all

The meta-evolution ladder (`docs/FRONTIER.md`, App. A.1) has four layers, each
allowed to vary less than the one below:

| Layer | Varies | Held by |
|---|---|---|
| L1 | the program (a genome) | the L1 landscape laws |
| L2 | which variation steps the loop prefers | the L1 credit measurement |
| L3 | the objective, the fitness ordering | a versioned meta-constraint (`src/meta.mjs`) |
| L4 | the ontology — what a genome or a realization *is* | nothing above it |

L4 is the most powerful layer in the ladder and the one with no gate above it. An
ontology that could change what an entity is would change the vocabulary in which
the objective, the admissible set and the fitness ordering are written — which is
why the ladder says L3 needs an external invariant and L4 needs, at minimum, a
stated interface before anything else. This module is that interface: it says what
a document may look like so that a future slice has something to be held to, and
it refuses everything else.

## 2. The vocabulary (closed)

A document is JSON with exactly these top-level fields — anything else is
`ontology-unknown-field`:

```json
{
  "format": "eigenstate-ontology-v1",
  "version": 1,
  "name": "orbital_process",
  "description": "optional free text",
  "entities": [ { "name": "orbit", "attributes": [ { "name": "semi_major_axis", "type": "real" } ] } ],
  "relations": [ { "name": "propagates_to", "from": "orbit", "to": "state" } ],
  "processes": [ { "name": "propagate", "consumes": ["orbit", "integrator"], "produces": ["state"] } ]
}
```

- **entity** — a thing the ontology names: the identity of a genome, a
  realization, or a part of one. Not a value, not a type, not a dimension.
- **attribute** — a named property of one entity, typed by one of `real`, `int`,
  `bool`, `string`. The types exist to be *checked*. Nothing computes with them.
- **relation** — a named, directed edge between two declared entities.
- **process** — a named step that consumes and produces declared entities; the
  only kind in the vocabulary that carries time.

A valid document is in `docs/ontologies/orbital_process.ontology.json` and is
accepted by `node bin/eigenstate.mjs ontology docs/ontologies/orbital_process.ontology.json`.

## 3. What validation refuses (and why refusing is the feature)

Everything the vocabulary does not describe is an error with a code and a
sentence — never a warning, never a default, never a silent drop:

| Code | Refused |
|---|---|
| `ontology-format` | a document without `format: "eigenstate-ontology-v1"` |
| `ontology-version` | a non-integer/zero version, or one **newer** than this interface (a document this code cannot check is not read) |
| `ontology-unknown-field` | any top-level field outside the five above |
| `ontology-shape` | a non-object, a non-list where a list is expected, a non-string description |
| `ontology-name` | a name that is not an identifier |
| `ontology-duplicate` | the same entity, attribute (within an entity), relation or process declared twice |
| `ontology-attribute-type` | an attribute type outside `real`, `int`, `bool`, `string` |
| `ontology-unknown-entity` | a relation end or a process end naming an entity no `entities` entry declares |
| `ontology-empty` | no entities: there is no shape to check |

Two properties of that table are the point. First, the vocabulary is **closed**:
extension by data is refused, so an implementation cannot be smuggled in as a
field. Second, the digest is the repository's `recordDigest` — canonical JSON,
the same rule a candidate, a promotion entry and a search contract follow. Key
order and whitespace do not change it; any value does. It names the document's
*content*, not the file's bytes, and the difference is stated here because a
reader comparing digests needs to know which of the two they are comparing.

## 4. What cannot carry an ontology

An ontology may not ride into a lower layer as a field:

- **a promotion candidate** — `src/promotion.mjs` refuses a candidate declaring
  `ontology`, because nothing reads one and a candidate carrying a vocabulary
  nobody interprets is a claim wearing the clothes of evidence;
- **a meta-constraint** — `src/meta.mjs` refuses it as
  `meta-ontology-not-admitted`: a meta-constraint that redefined what an entity
  is would amend the vocabulary L3 is written in, and no gate above L4 exists to
  admit that.

And no engine imports `src/ontology.mjs` at all. `tests/layering.test.mjs` reads
the import graph and fails if an edge appears, so "an ontology cannot change the
objective, the admissible set, the fitness ordering or the seeds" is a structural
fact about the checkout rather than a promise: there is no wire from the
interface to anything that decides anything.

## 5. The exit criterion for the first real L4 slice

Recorded here and in `describeOntology().exitCriterion` so it cannot drift with
enthusiasm. An ontology layer may land only with all three:

1. **One shipped, named check that consumes it**, whose verdict a gate
   re-derives independently — the same discipline as `src/structural.mjs`'s
   structural witnesses being recomputed in JS (`npm run structural:gate`).
2. **An invariant above it that it cannot amend.** L3 has a versioned
   meta-constraint and a frozen admissible set; L4 has nothing above it, so a
   slice that would let an ontology change a decision must first say what holds
   the ontology itself fixed, and that thing must not be the ontology.
3. **Evidence that the verdict is not derived from the names alone.** If the
   check's answer follows from the strings in the document, then the ontology is
   decoration: a reviewer must be able to see a case where the names are unchanged
   and the verdict moves, or the names changed and it does not.

Until those three exist, the honest status of L4 in this repository is
`interface-only` — a vocabulary, a validator, and a set of refusals. Claiming more
would be claiming a capability no gate here checks.
