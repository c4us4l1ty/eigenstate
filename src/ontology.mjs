// Eigenstate — the L4 ontology interface (FRONTIER App. A.1, the layer ladder)
//
// The meta-evolution ladder has four layers, each allowed to vary less than the
// one below it (src/meta.mjs states the whole ladder):
//
//   L1  the program:          a genome (integrator, step count, bucket scheme…)
//   L2  the operators:        which variation steps the loop prefers
//   L3  the search contract:  the objective, the fitness ordering
//   L4  the ontology:         what a genome or a realization *is*
//
// L4 is the layer that would change the vocabulary in which L1–L3 are written:
// what an entity is, what may relate to what, what a process consumes and
// produces. It is the most powerful of the four, which is why it is admitted last
// and why this file is an **interface only**.
//
// What "interface only" means here, precisely:
//
//   * There is a **closed, versioned vocabulary** — four declaration kinds and
//     five attribute types — and a loader that validates a document against it.
//     A document that uses anything else is refused with a code and a sentence;
//     nothing is coerced, defaulted or ignored. That is the whole implementation.
//   * There is **no reasoner, no axiom, no inference, no consistency check, no
//     code generation**. `CAPABILITIES` below is the list of things the other
//     layers do, each set to `false`, and it is what `describeOntology()` prints,
//     so the claim "the interface does nothing" is a value a test can read rather
//     than a paragraph a reader has to trust (`tests/ontology.test.mjs`).
//   * **No engine imports this module.** Nothing in the compiler, the search, the
//     IR, the promotion journal or either code generator reads an ontology; the
//     layering test (`tests/layering.test.mjs`) fails if an edge appears. So an
//     ontology cannot alter the objective, the admissible set, the fitness
//     ordering or the seeds — not because a check forbids it, but because there
//     is no wire from here to anywhere that decides anything.
//   * The two places where an unchanged L3 artifact could carry one are refused
//     by name, so "interface only" cannot be smuggled in as data: a promotion
//     candidate may not declare `ontology` (`src/promotion.mjs`), and a
//     meta-constraint may not either (`src/meta.mjs`, `meta-ontology-not-admitted`)
//     — a meta-constraint that redefined what an entity is would be an L4
//     amendment, and no gate above L4 exists to admit one.
//
// Why not go further now: every step past "validate the shape" requires a claim
// this repository cannot check. A reasoner would need axioms whose consequences
// are testable; an ontology that *changes a decision* would need the decision to
// be recomputable from the ontology alone, which is exactly the kind of assertion
// this codebase refuses to make without a gate (ARCH §8, the "claim ⇔ gate"
// rule). The criterion for the first real L4 slice is written down in
// `docs/ONTOLOGY-v0.1.md` §5 and repeated here so it cannot drift: an ontology
// layer may only land with (a) one shipped, named check that consumes it and
// whose verdict a gate re-derives, (b) an invariant above it that it cannot
// amend, and (c) evidence that the same verdict is not derived from the names
// alone.
import { recordDigest } from './promotion.mjs';

export const ONTOLOGY_FORMAT = 'eigenstate-ontology-v1';

/** The only version this interface knows. A newer document is refused, not read. */
export const ONTOLOGY_VERSION = 1;

/** What this module is. Not a status about L4's research question — about the code. */
export const ONTOLOGY_STATUS = 'interface-only';

/**
 * The four declaration kinds. The vocabulary is closed: a document naming a
 * fifth kind is refused, because a kind this interface does not describe is a
 * kind no future layer can be held to.
 */
export const KINDS = Object.freeze({
  entity: 'a thing an ontology names — the identity of a genome, a realization, or a part of one (not its value)',
  attribute: 'a named property of one entity, typed by one of ATTRIBUTE_TYPES',
  relation: 'a named, directed edge between two declared entities',
  process: 'a named step that consumes and produces declared entities (the only kind that carries time)',
});

/** The attribute types. They exist to be *checked*, not computed with. */
export const ATTRIBUTE_TYPES = Object.freeze(['real', 'int', 'bool', 'string']);

/**
 * What the interface does. Every entry is `false`; the object is the whole
 * answer to "can an ontology change anything here?".
 */
export const CAPABILITIES = Object.freeze({
  reasons: false,
  infers: false,
  checksConsistency: false,
  generatesCandidates: false,
  executes: false,
  attachesToSearches: false,
  amendsObjectives: false,
  amendsAdmissibleSet: false,
  amendsFitnessOrdering: false,
  amendsSeeds: false,
});

const TOP_LEVEL = Object.freeze(['format', 'version', 'name', 'description', 'entities', 'relations', 'processes']);
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export class OntologyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OntologyError';
    this.code = code;
  }
}

function refuse(code, message) {
  throw new OntologyError(code, message);
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function name(value, where) {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    refuse('ontology-name', `${where} must be an identifier (got ${JSON.stringify(value)})`);
  }
  return value;
}

function list(value, where) {
  if (!Array.isArray(value)) refuse('ontology-shape', `${where} must be a list`);
  return value;
}

/**
 * Validate an ontology document against the interface, or refuse it by name.
 *
 * Fail-closed, in one direction only: everything the vocabulary does not
 * describe — an unknown top-level field, an unknown kind, an attribute type
 * outside the table, a relation to an entity that was never declared, a version
 * newer than this interface — is an error with a code, never a warning and never
 * a silent drop. What comes back is the validated shape, the digest of the
 * validated shape, the digest of its content, and the capability table, so a
 * caller cannot get a summary without the statement of what the summary is worth.
 *
 * The digest is `recordDigest`'s — the repository's canonical JSON, the same rule
 * a candidate, a promotion entry and a search contract follow. Key order and
 * whitespace do not change it; any value does. It identifies *this document's
 * content*, not the file's bytes, and saying which of the two it is matters: a
 * reader comparing digests is comparing meaning, not formatting.
 */
export function loadOntology(document) {
  if (!isObject(document)) refuse('ontology-shape', 'an ontology must be an object');
  for (const key of Object.keys(document)) {
    if (!TOP_LEVEL.includes(key)) {
      refuse('ontology-unknown-field',
        `field '${key}' is not part of the ontology interface (known: ${TOP_LEVEL.join(', ')})`);
    }
  }
  if (document.format !== ONTOLOGY_FORMAT) {
    refuse('ontology-format',
      `an ontology must declare format '${ONTOLOGY_FORMAT}' (got ${JSON.stringify(document.format)})`);
  }
  if (!Number.isInteger(document.version) || document.version < 1) {
    refuse('ontology-version', `ontology version must be a positive integer (got ${JSON.stringify(document.version)})`);
  }
  if (document.version > ONTOLOGY_VERSION) {
    refuse('ontology-version',
      `ontology version ${document.version} is newer than this interface (v${ONTOLOGY_VERSION}); a document this code cannot check is refused, not read`);
  }
  const ontologyName = name(document.name, 'ontology name');
  if (document.description !== undefined && typeof document.description !== 'string') {
    refuse('ontology-shape', 'ontology description must be a string');
  }

  const entities = new Map();
  const attributes = [];
  for (const [index, entity] of list(document.entities, 'entities').entries()) {
    if (!isObject(entity)) refuse('ontology-shape', `entities[${index}] must be an object`);
    const entityName = name(entity.name, `entities[${index}].name`);
    if (entities.has(entityName)) refuse('ontology-duplicate', `entity '${entityName}' is declared twice`);
    const seen = new Set();
    const declared = [];
    for (const [ai, attribute] of (entity.attributes ?? []).entries()) {
      if (!isObject(attribute)) refuse('ontology-shape', `attribute ${ai} of entity '${entityName}' must be an object`);
      const attributeName = name(attribute.name, `attribute ${ai} of entity '${entityName}'`);
      if (seen.has(attributeName)) {
        refuse('ontology-duplicate', `entity '${entityName}' declares attribute '${attributeName}' twice`);
      }
      seen.add(attributeName);
      if (!ATTRIBUTE_TYPES.includes(attribute.type)) {
        refuse('ontology-attribute-type',
          `attribute '${entityName}.${attributeName}' has type ${JSON.stringify(attribute.type)}, which this interface does not know (known: ${ATTRIBUTE_TYPES.join(', ')})`);
      }
      declared.push(Object.freeze({ entity: entityName, name: attributeName, type: attribute.type }));
      attributes.push(Object.freeze({ entity: entityName, name: attributeName, type: attribute.type }));
    }
    entities.set(entityName, Object.freeze({ name: entityName, attributes: Object.freeze(declared) }));
  }
  if (entities.size === 0) {
    refuse('ontology-empty',
      'an ontology with no entities describes nothing; the interface checks shape, so there is no shape to check');
  }

  const relations = [];
  const relationNames = new Set();
  for (const [index, relation] of (document.relations ?? []).entries()) {
    if (!isObject(relation)) refuse('ontology-shape', `relations[${index}] must be an object`);
    const relationName = name(relation.name, `relations[${index}].name`);
    if (relationNames.has(relationName)) refuse('ontology-duplicate', `relation '${relationName}' is declared twice`);
    relationNames.add(relationName);
    for (const end of ['from', 'to']) {
      const entityName = relation[end];
      if (typeof entityName !== 'string' || !entities.has(entityName)) {
        refuse('ontology-unknown-entity',
          `relation '${relationName}' names ${JSON.stringify(entityName)} as its '${end}', which no entity declares`);
      }
    }
    relations.push(Object.freeze({ name: relationName, from: relation.from, to: relation.to }));
  }

  const processes = [];
  const processNames = new Set();
  for (const [index, process] of (document.processes ?? []).entries()) {
    if (!isObject(process)) refuse('ontology-shape', `processes[${index}] must be an object`);
    const processName = name(process.name, `processes[${index}].name`);
    if (processNames.has(processName)) refuse('ontology-duplicate', `process '${processName}' is declared twice`);
    processNames.add(processName);
    const ends = {};
    for (const end of ['consumes', 'produces']) {
      ends[end] = list(process[end] ?? [], `process '${processName}' ${end}`).map((entityName) => {
        if (typeof entityName !== 'string' || !entities.has(entityName)) {
          refuse('ontology-unknown-entity',
            `process '${processName}' ${end} ${JSON.stringify(entityName)}, which no entity declares`);
        }
        return entityName;
      });
    }
    processes.push(Object.freeze({ name: processName, consumes: Object.freeze(ends.consumes), produces: Object.freeze(ends.produces) }));
  }

  return Object.freeze({
    format: ONTOLOGY_FORMAT,
    version: document.version,
    name: ontologyName,
    description: document.description ?? null,
    entities: Object.freeze([...entities.values()]),
    attributes: Object.freeze(attributes),
    relations: Object.freeze(relations),
    processes: Object.freeze(processes),
    digest: recordDigest(document),
    status: ONTOLOGY_STATUS,
    capabilities: CAPABILITIES,
  });
}

/** The interface, as data: what it accepts, and what it does not do. */
export function describeOntology() {
  return Object.freeze({
    format: ONTOLOGY_FORMAT,
    version: ONTOLOGY_VERSION,
    status: ONTOLOGY_STATUS,
    kinds: KINDS,
    attributeTypes: ATTRIBUTE_TYPES,
    capabilities: CAPABILITIES,
    consumes: 'nothing: no engine, search, IR, journal or code generator reads an ontology (tests/layering.test.mjs enforces the absence of the edge)',
    refuses: Object.freeze({
      candidate: 'a promotion candidate may not declare `ontology` (src/promotion.mjs)',
      metaConstraint: 'a meta-constraint may not declare `ontology` (src/meta.mjs, meta-ontology-not-admitted)',
    }),
    exitCriterion: 'an ontology layer may land only with one shipped named check that consumes it and whose verdict a gate re-derives, an invariant above it it cannot amend, and evidence the verdict is not derived from the names alone (docs/ONTOLOGY-v0.1.md §5)',
  });
}
