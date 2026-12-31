// The L4 ontology interface (docs/ONTOLOGY-v0.1.md).
//
// This suite exists because "interface only" is a claim, and a claim needs a
// check. Four things are checked, and none of them is that an ontology *means*
// anything:
//
//   1. a valid document is accepted, and its digest is of the bytes given;
//   2. every way the vocabulary can be left is refused with a code — a closed
//      vocabulary is what stops an implementation being smuggled in as data;
//   3. the capability table is all `false` and is what the language prints, so
//      "it does nothing" is a value rather than a paragraph;
//   4. the two places a lower-layer artifact could carry an ontology — a
//      promotion candidate and a meta-constraint — refuse it by name, and no
//      engine imports the module at all (`tests/layering.test.mjs`).
//
// What is deliberately NOT tested: that anything reasons over a document. There
// is nothing to test, and a test that pretended otherwise would be the first
// false claim in the layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ATTRIBUTE_TYPES, CAPABILITIES, KINDS, ONTOLOGY_FORMAT, ONTOLOGY_STATUS, ONTOLOGY_VERSION,
  OntologyError, describeOntology, loadOntology,
} from '../src/ontology.mjs';
import { candidateDigest, validateCandidate } from '../src/promotion.mjs';
import { openMetaConstraint, MetaConstraintError } from '../src/meta.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const EXAMPLE = join(ROOT, 'docs', 'ontologies', 'orbital_process.ontology.json');
const work = mkdtempSync(join(tmpdir(), 'es-ontology-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

const VALID = {
  format: ONTOLOGY_FORMAT,
  version: 1,
  name: 'orbital_process',
  description: 'a tiny valid document',
  entities: [
    { name: 'orbit', attributes: [{ name: 'eccentricity', type: 'real' }] },
    { name: 'state', attributes: [{ name: 'steps', type: 'int' }, { name: 'ok', type: 'bool' }] },
  ],
  relations: [{ name: 'propagates_to', from: 'orbit', to: 'state' }],
  processes: [{ name: 'propagate', consumes: ['orbit'], produces: ['state'] }],
};

const clone = (value) => JSON.parse(JSON.stringify(value));

/** Load `document`, expecting a refusal, and return its code. */
function codeOf(document) {
  try {
    loadOntology(document);
  } catch (error) {
    assert.ok(error instanceof OntologyError, `expected an OntologyError, got ${error}`);
    assert.ok(error.message.length > 20, 'a refusal has to be a sentence an author can act on');
    return error.code;
  }
  assert.fail('the document was accepted but should have been refused');
}

test('ontology: the shipped example document validates', () => {
  const document = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
  const loaded = loadOntology(document);
  assert.equal(loaded.format, ONTOLOGY_FORMAT);
  assert.equal(loaded.name, 'orbital_process');
  assert.equal(loaded.status, 'interface-only');
  assert.equal(loaded.entities.length, 3);
  assert.equal(loaded.relations.length, 2);
  assert.equal(loaded.processes.length, 1);
  assert.equal(loaded.attributes.length, 7);
  // The digest is of the document exactly as given, not of a canonical rewrite.
  assert.match(loaded.digest, /^[0-9a-f]{64}$/);
});

test('ontology: a document and its digest move together', () => {
  const a = loadOntology(clone(VALID));
  const b = loadOntology(clone(VALID));
  assert.equal(a.digest, b.digest, 'the same bytes digest the same');
  const changed = clone(VALID);
  changed.entities[0].attributes[0].type = 'int';
  assert.notEqual(loadOntology(changed).digest, a.digest, 'a changed type is a changed document');
  const renamed = clone(VALID);
  renamed.processes[0].name = 'propagate_twice';
  assert.notEqual(loadOntology(renamed).digest, a.digest, 'a changed name is a changed document');
  // Canonical JSON: the digest names content, not formatting — key order is not
  // content, which is the rule every digest in this repository follows.
  const reordered = {
    name: VALID.name, version: 1, format: ONTOLOGY_FORMAT, description: VALID.description,
    processes: clone(VALID.processes), relations: clone(VALID.relations), entities: clone(VALID.entities),
  };
  assert.equal(loadOntology(reordered).digest, a.digest, 'the same content in another key order is the same document');
});

test('ontology: the vocabulary is closed — every way out is refused by code', () => {
  const cases = [];
  const add = (expected, mutate) => {
    const document = clone(VALID);
    mutate(document);
    cases.push([expected, document]);
  };

  add('ontology-format', (d) => { delete d.format; });
  add('ontology-format', (d) => { d.format = 'eigenstate-ontology-v2'; });
  add('ontology-version', (d) => { d.version = ONTOLOGY_VERSION + 1; });
  add('ontology-version', (d) => { d.version = 0; });
  add('ontology-version', (d) => { d.version = 1.5 });
  add('ontology-unknown-field', (d) => { d.axioms = [{ name: 'disjoint', a: 'orbit', b: 'state' }]; });
  add('ontology-name', (d) => { d.name = '2bad'; });
  add('ontology-shape', (d) => { d.description = 7; });
  add('ontology-shape', (d) => { d.entities = 'orbit'; });
  add('ontology-empty', (d) => { d.entities = []; });
  add('ontology-duplicate', (d) => { d.entities.push({ name: 'orbit' }); });
  add('ontology-duplicate', (d) => { d.entities[0].attributes.push({ name: 'eccentricity', type: 'int' }); });
  add('ontology-attribute-type', (d) => { d.entities[0].attributes[0].type = 'quantity'; });
  add('ontology-duplicate', (d) => { d.relations.push({ name: 'propagates_to', from: 'state', to: 'orbit' }); });
  add('ontology-unknown-entity', (d) => { d.relations.push({ name: 'drifts', from: 'orbit', to: 'ghost' }); });
  add('ontology-unknown-entity', (d) => { d.processes[0].consumes = ['nothing']; });
  add('ontology-unknown-entity', (d) => { d.processes.push({ name: 'diffuse', produces: ['ghost'] }); });
  add('ontology-duplicate', (d) => { d.processes.push({ name: 'propagate', consumes: [], produces: [] }); });

  for (const [expected, document] of cases) {
    assert.equal(codeOf(document), expected, `expected ${expected} for ${JSON.stringify(document).slice(0, 80)}`);
  }
  // Sorting out the malformed ones: the untouched document still loads.
  assert.equal(loadOntology(clone(VALID)).name, 'orbital_process');
});

test('ontology: what is not an object at all is refused, not coerced', () => {
  for (const value of [null, 42, 'ontology', [], [{ name: 'x' }]]) {
    assert.equal(codeOf(value), 'ontology-shape', `expected a refusal for ${JSON.stringify(value)}`);
  }
});

test('ontology: the interface says it does nothing, in a value a test can read', () => {
  const described = describeOntology();
  assert.equal(described.status, ONTOLOGY_STATUS);
  assert.equal(described.status, 'interface-only');
  assert.deepEqual(Object.keys(described.kinds).sort(), ['attribute', 'entity', 'process', 'relation']);
  assert.deepEqual([...described.attributeTypes], ['real', 'int', 'bool', 'string']);
  assert.deepEqual(Object.keys(CAPABILITIES).sort(), [
    'amendsAdmissibleSet', 'amendsFitnessOrdering', 'amendsObjectives', 'amendsSeeds',
    'attachesToSearches', 'checksConsistency', 'executes', 'generatesCandidates', 'infers', 'reasons',
  ]);
  for (const [name, value] of Object.entries(CAPABILITIES)) {
    assert.equal(value, false, `${name} must be false: the interface implements nothing`);
  }
  assert.deepEqual(described.capabilities, CAPABILITIES);
  assert.match(described.consumes, /nothing/);
  assert.match(described.exitCriterion, /gate/);
  assert.ok(KINDS.entity.length > 20);
  assert.deepEqual([...ATTRIBUTE_TYPES], ['real', 'int', 'bool', 'string']);
});

test('ontology: a promotion candidate may not carry one', () => {
  const candidate = {
    format: 'eigenstate-candidate-v1',
    id: 'c1',
    kind: 'realization',
    genome: { integrator: 'rk4' },
    ontology: clone(VALID),
  };
  assert.throws(() => validateCandidate(candidate), (error) => {
    assert.match(error.message, /may not declare `ontology`/);
    assert.match(error.message, /interface-only/);
    return true;
  });
  // The same candidate without the field is a candidate: the refusal is about the
  // ontology, not about the artifact.
  delete candidate.ontology;
  assert.ok(candidateDigest(candidate).length === 64);
});

test('ontology: a meta-constraint may not carry one either', () => {
  assert.throws(() => openMetaConstraint({
    format: 'eigenstate-meta-constraint-v1',
    name: 'l3-experiment',
    version: 1,
    permits: ['fitness_ordering'],
    ontology: clone(VALID),
  }), (error) => {
    assert.ok(error instanceof MetaConstraintError);
    assert.equal(error.code, 'meta-ontology-not-admitted');
    assert.match(error.message, /interface-only/);
    assert.match(error.message, /above this gate/);
    return true;
  });
});

// ---- the CLI ---------------------------------------------------------------

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...options });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('ontology CLI: printing the interface prints the capability table', () => {
  const text = run(['ontology']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /ontology interface eigenstate-ontology-v1 v1 — interface-only/);
  for (const name of Object.keys(CAPABILITIES)) {
    assert.match(text.stdout, new RegExp(`${name}\\s+no`), `${name} must print as "no"`);
  }
  const json = JSON.parse(run(['ontology', '--json']).stdout);
  assert.equal(json.ontology.status, 'interface-only');
  assert.deepEqual(json.ontology.capabilities, CAPABILITIES);
});

test('ontology CLI: a valid document prints its digest, and nothing else', () => {
  const result = run(['ontology', EXAMPLE, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(result.stdout);
  assert.equal(record.name, 'orbital_process');
  assert.equal(record.status, 'interface-only');
  assert.deepEqual(record.counts, { entities: 3, attributes: 7, relations: 2, processes: 1 });
  assert.match(record.digest, /^[0-9a-f]{64}$/);
  const text = run(['ontology', EXAMPLE]);
  assert.match(text.stdout, /capabilities: none/);
});

test('ontology CLI: a malformed document is refused with its code, exit 1', () => {
  const path = join(work, 'broken.ontology.json');
  const broken = clone(VALID);
  broken.relations.push({ name: 'drifts', from: 'orbit', to: 'ghost' });
  writeFileSync(path, `${JSON.stringify(broken, null, 2)}\n`);
  const result = run(['ontology', path]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ONTOLOGY REFUSED: ontology-unknown-entity/);
  assert.match(result.stderr, /ghost/);

  const notJson = join(work, 'not-json.json');
  writeFileSync(notJson, '{ this is not json');
  const bad = run(['ontology', notJson]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /ONTOLOGY REFUSED/);
  assert.match(bad.stderr, /not-json\.json/);
});

test('ontology CLI: the usage text says it is an interface, not an implementation', () => {
  const help = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.match(help, /eigenstate ontology \[<file\.json>\] \[--json\]/);
  assert.match(help, /nothing here\s+reasons over an ontology|nothing here reasons over an ontology/s);
});
