import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  CANDIDATE_FORMAT, WITNESS_FORMAT, PROMOTION_LOG_FORMAT, PROMOTION_GENESIS,
  PromotionError, candidateDigest, sourceDigest, lineageDigest, recordDigest,
  validateWitness, validatePromotion, openPromotion, executeCandidate, makeBehaviorRecord,
} from '../src/promotion.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-promotion-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const id = (value) => recordDigest(value);
const CLI = fileURLToPath(new URL('../bin/eigenstate.mjs', import.meta.url));
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const origin = () => ({
  source: 'fixtures/orbital.es',
  sourceDigest: sourceDigest('space s { x: real in [0.0, 1.0] }\n'),
  lineage: lineageDigest({ nodes: [{ id: 'Space:s' }], edges: [] }),
});

function evidence(overrides = {}) {
  return {
    obligations: [{ name: 'units', status: 'formally_proven', required: 'statically_checked' }],
    tests: [{ name: 'orbital parity', status: 'pass', digest: id('test-evidence') }],
    crucible: { corpus: 'orbital', status: 'pass', noRegression: true, digest: id('crucible') },
    ...overrides,
  };
}

function realization(overrides = {}) {
  const semantics = id('semantics');
  return {
    format: CANDIDATE_FORMAT,
    ir: id('ir'),
    realization: id('realization'),
    semantics,
    previousSemantics: semantics,
    change: 'realization',
    origin: origin(),
    evidence: evidence(),
    measurements: { median_ms: 12.5 },
    admission: { decision: 'promote', by: 'reviewer', reason: 'parity and Crucible pass' },
    ...overrides,
  };
}

function representation(overrides = {}) {
  const phiMap = { kind: 'test-map', from: 'cartesian', to: 'elements' };
  const inverseMap = { kind: 'test-inverse', from: 'elements', to: 'cartesian' };
  const typeCheck = { status: 'pass', from: ['L'], to: ['L'] };
  const domainSpec = { boxes: [{ lo: 0, hi: 1 }], seed: 7 };
  const domain = { spec: domainSpec, digest: recordDigest(domainSpec), resolution: 4 };
  const samples = [
    { input: { x: 0 }, error: 1e-10 },
    { input: { x: 1 }, error: 2e-10 },
  ];
  const differentialBody = {
    status: 'pass', domainDigest: domain.digest, resolution: domain.resolution,
    samples, maxError: 2e-10,
  };
  const boundBody = {
    kind: 'interval', status: 'pass', domainDigest: domain.digest,
    enclosure: { kind: 'interval', error: [0, 2e-10] }, maxError: 2e-10,
  };
  const witness = {
    format: WITNESS_FORMAT,
    from: 'cartesian', to: 'elements',
    phi: { map: phiMap, digest: recordDigest(phiMap), typeCheck },
    inverse: { map: inverseMap, digest: recordDigest(inverseMap), typeCheck },
    domain,
    tolerance: 1e-9,
    differential: { ...differentialBody, digest: recordDigest(differentialBody) },
    bound: { ...boundBody, digest: recordDigest(boundBody) },
  };
  const base = realization({
    change: 'representation', semantics: id('new-semantics'), previousSemantics: id('old-semantics'),
    witness,
  });
  base.evidence = evidence({ ...base.evidence, witnessDigest: recordDigest(witness), phiDigest: witness.phi.digest });
  return { ...base, ...overrides, witness: overrides.witness ?? witness };
}

async function verifier(witness) {
  const body = {
    status: 'pass', witnessDigest: recordDigest(witness), phiDigest: witness.phi.digest,
    domainDigest: witness.domain.digest, resolution: witness.domain.resolution,
    maxError: 2e-10,
  };
  return { ...body, digest: recordDigest(body) };
}

async function executableRealization(source, label, options = {}) {
  const payload = { kind: 'eigenstate-source', text: source, digest: id(source) };
  const candidate = realization({
    payload,
    realization: payload.digest,
    ir: id(source),
    origin: { ...origin(), source: label, sourceDigest: sourceDigest(source) },
  });
  const started = performance.now();
  const actual = await executeCandidate(candidate, {
    backend: options.backend ?? 'interpreter', resolution: options.resolution ?? 16,
  });
  const elapsed = performance.now() - started;
  candidate.evidence = evidence({
    tests: [{ name: 'byte-identical behavior', status: 'pass', digest: id(actual.stdout) }],
    crucible: { corpus: 'promotion-fixture', status: 'pass', noRegression: true, digest: id(actual.stdout) },
    behavior: makeBehaviorRecord(actual),
  });
  candidate.measurements = { median_ms: elapsed, samples: 1, method: 'local fixture timing' };
  return { candidate, actual };
}

test('promotion: candidate identity is canonical and artifacts are write-once', () => {
  const dir = join(work, 'identity');
  const store = openPromotion(dir);
  const candidate = realization();
  const first = store.writeCandidate(candidate);
  assert.equal(first.id, candidateDigest(candidate));
  assert.equal(first.admission, undefined, 'admission is a journal decision, not candidate identity');
  const reordered = { ...candidate, evidence: { ...candidate.evidence }, measurements: { median_ms: 12.5 } };
  assert.equal(store.writeCandidate(reordered).id, first.id);
  assert.equal(store.readCandidate(first.id).realization, candidate.realization);
  const changed = realization({ measurements: { median_ms: 13 } });
  assert.notEqual(candidateDigest(changed), first.id);
  assert.throws(() => store.writeCandidate({ ...changed, id: first.id }), PromotionError);
  const changedOrigin = realization({ origin: { ...origin(), lineage: id('new-lineage') } });
  assert.notEqual(candidateDigest(changedOrigin), first.id, 'lineage is part of origin and identity');
});

test('promotion: realization gate checks obligations, tests, Crucible, measurements and semantics', async () => {
  const base = realization();
  await assert.rejects(() => validatePromotion(realization({
    evidence: evidence({ obligations: [{ name: 'units', status: 'runtime_checked', required: 'formally_proven' }] }),
  })), /below required/);
  await assert.rejects(() => validatePromotion(realization({
    evidence: evidence({ tests: [] }),
  })), /non-empty array/);
  await assert.rejects(() => validatePromotion(realization({
    evidence: evidence({ crucible: { ...base.evidence.crucible, noRegression: false } }),
  })), /noRegression/);
  await assert.rejects(() => validatePromotion(realization({ measurements: {} })), /measurement evidence/);
  await assert.rejects(() => validatePromotion(realization({ previousSemantics: id('different') })), /semantics digest unchanged/);
  await assert.rejects(() => validatePromotion(realization({ admission: undefined })), /admission/);
  await assert.rejects(() => validatePromotion(realization({ id: id('wrong-id') })), /candidate.id/);
});

test('promotion: representation witnesses need executable, witness-bound verification', async () => {
  const candidate = representation();
  assert.equal(validateWitness(candidate.witness), candidate.witness);
  await assert.rejects(() => validatePromotion(candidate), /executable witness verifier/);
  const accepted = await validatePromotion(candidate, { verifyWitness: verifier });
  assert.equal(accepted.verification.status, 'pass');
  await assert.rejects(() => validatePromotion(representation({
    evidence: evidence({ ...candidate.evidence, witnessDigest: id('wrong') }),
  }), { verifyWitness: verifier }), /witnessDigest/);
  await assert.rejects(() => validatePromotion(candidate, {
    verifyWitness: async (witness) => {
      const body = { ...await verifier(witness), maxError: 1 };
      delete body.digest;
      return { ...body, digest: recordDigest(body) };
    },
  }), /<= witness.tolerance/);
  const badMap = structuredClone(candidate.witness);
  badMap.phi.map.kind = 'changed';
  assert.throws(() => validateWitness(badMap), /phi.digest/);
});

test('promotion: static witness refusal happens before behavior execution', async () => {
  const executable = await executableRealization('fn main {\n  print 7\n}\n', 'ordering');
  const template = representation();
  const candidate = {
    ...executable.candidate,
    change: 'representation',
    witness: template.witness,
    evidence: {
      ...executable.candidate.evidence,
      witnessDigest: recordDigest(template.witness),
      phiDigest: template.witness.phi.digest,
    },
  };
  let called = false;
  await assert.rejects(() => validatePromotion(candidate, {
    verifyBehavior: async () => {
      called = true;
      return executable.actual;
    },
  }), /executable witness verifier/);
  assert.equal(called, false, 'a refused candidate must not execute its payload');
});

test('promotion: realization execution has timeout and output bounds', async () => {
  const loopingSource = 'fn main {\n  while true {\n  }\n}\n';
  const loopingPayload = { kind: 'eigenstate-source', text: loopingSource, digest: id(loopingSource) };
  const looping = realization({
    payload: loopingPayload, realization: loopingPayload.digest, ir: id(loopingSource),
    origin: { ...origin(), source: 'looping', sourceDigest: sourceDigest(loopingSource) },
  });
  await assert.rejects(() => executeCandidate(looping, { timeout: 100 }), /timed out/);

  const outputSource = 'fn main {\n  print 7\n}\n';
  const outputPayload = { kind: 'eigenstate-source', text: outputSource, digest: id(outputSource) };
  const output = realization({
    payload: outputPayload, realization: outputPayload.digest, ir: id(outputSource),
    origin: { ...origin(), source: 'output', sourceDigest: sourceDigest(outputSource) },
  });
  await assert.rejects(() => executeCandidate(output, { timeout: 1000, maxBuffer: 1 }), /output exceeded/);
});

test('promotion: retained source must round-trip as UTF-8', async () => {
  const text = '\ud800';
  assert.throws(() => recordDigest(text), /valid Unicode/);
  const payload = { kind: 'eigenstate-source', text, digest: id('invalid-unicode-placeholder') };
  const candidate = realization({ payload, realization: payload.digest, ir: id('invalid-unicode-ir'), origin: origin() });
  await assert.rejects(() => executeCandidate(candidate), /valid Unicode/);
});

test('promotion: non-JSON object values cannot be canonicalized away', () => {
  for (const value of [new Date(), new Map(), new Set()]) {
    assert.throws(() => candidateDigest(realization({ measurements: value })), /JSON object|non-JSON/);
  }
  const hidden = realization();
  Object.defineProperty(hidden.measurements, 'hidden', { value: 'not hashed', enumerable: false });
  assert.throws(() => candidateDigest(hidden), /non-JSON property/);
  const symbol = realization();
  symbol.measurements[Symbol('hidden')] = 'not hashed';
  assert.throws(() => candidateDigest(symbol), /non-JSON property/);
  const array = realization({ measurements: { values: [1, 2] } });
  array.measurements.values.extra = 'not hashed';
  assert.throws(() => candidateDigest(array), /non-JSON array property/);
});

test('promotion: hypotheses can be stored but never promoted without a gate', async () => {
  const dir = join(work, 'hypothesis');
  const store = openPromotion(dir);
  const candidate = realization({ admission: undefined, change: 'representation', witness: null });
  const stored = store.writeCandidate(candidate);
  assert.equal(store.replay().current, null);
  await assert.rejects(() => store.promote(candidate), /admission/);
  assert.equal(store.replay().records, 0);
  assert.equal(store.readCandidate(stored.id).change, 'representation');
});

test('promotion: promote and rollback are replayable and retain immutable evidence', async () => {
  const dir = join(work, 'journal');
  const store = openPromotion(dir);
  const first = realization({ realization: id('first'), origin: { ...origin(), source: 'first' } });
  const second = realization({ realization: id('second'), origin: { ...origin(), source: 'second' } });
  const firstId = candidateDigest(first);
  const secondId = candidateDigest(second);
  await store.promote({ ...first, admission: { decision: 'promote', by: 'reviewer', reason: 'first parity pass' } });
  const firstLog = readFileSync(store.logPath, 'utf8');
  await store.promote({ ...second, admission: { decision: 'promote', by: 'reviewer', reason: 'second parity pass' } });
  const secondLog = readFileSync(store.logPath, 'utf8');
  assert.ok(secondLog.startsWith(firstLog), 'promotion appends without replacing prior log bytes');
  assert.equal(store.current(), secondId);
  const beforeFirst = readFileSync(store.candidatePath(firstId), 'utf8');
  const beforeSecond = readFileSync(store.candidatePath(secondId), 'utf8');
  const beforeRollbackLog = readFileSync(store.logPath, 'utf8');
  const rolled = await store.rollback(firstId, {
    admission: { decision: 'rollback', by: 'reviewer', reason: 'restore the prior realization' },
  });
  assert.equal(rolled.status, 'rolled_back');
  assert.ok(readFileSync(store.logPath, 'utf8').startsWith(beforeRollbackLog), 'rollback appends too');
  assert.equal(store.current(), firstId);
  assert.deepEqual(store.replay().entries.map((entry) => entry.op), ['promote', 'promote', 'rollback']);
  assert.equal(store.replay().entries[0].format, PROMOTION_LOG_FORMAT);
  assert.equal(store.replay().entries[0].prev, PROMOTION_GENESIS);
  assert.equal(store.replay().entries[0].evidence.tests[0].name, 'orbital parity');
  assert.equal(store.replay().entries[0].measurements.median_ms, 12.5);
  assert.equal(readFileSync(store.candidatePath(firstId), 'utf8'), beforeFirst);
  assert.equal(readFileSync(store.candidatePath(secondId), 'utf8'), beforeSecond);
  assert.deepEqual(store.replay(), store.replay(), 'replay is deterministic');
  await assert.rejects(() => store.rollback(secondId, {
    admission: { decision: 'promote', by: 'nobody', reason: 'wrong operation' },
  }), /decision/);
});

test('promotion: representation verification and its rollback are replayed', async () => {
  const dir = join(work, 'representation-journal');
  const store = openPromotion(dir);
  const candidate = representation();
  const candidateId = candidateDigest(candidate);
  const promoted = await store.promote(candidate, { verifyWitness: verifier });
  assert.equal(promoted.status, 'promoted');
  assert.equal(promoted.entry.verification.witnessDigest, recordDigest(candidate.witness));
  await store.promote(realization({ realization: id('after-representation') }));
  const rolled = await store.rollback(candidateId, {
    admission: { decision: 'rollback', by: 'reviewer', reason: 'restore representation' },
  });
  assert.equal(rolled.status, 'rolled_back');
  assert.equal(store.current(), candidateId);
  assert.equal(store.replay().records, 3);
  assert.deepEqual(store.replay().entries[2].verification, promoted.entry.verification);
});

test('promotion: replay refuses an artifact edit and an unpromoted rollback target', async () => {
  const dir = join(work, 'integrity');
  const store = openPromotion(dir);
  const candidate = realization();
  const candidateId = candidateDigest(candidate);
  await store.promote(candidate);
  const artifact = store.candidatePath(candidateId);
  const original = readFileSync(artifact, 'utf8');
  writeFileSync(artifact, original.replace(id('ir'), id('edited-ir')));
  assert.throws(() => store.replay(), /artifact digest|cannot read a valid artifact|candidate.id/);
  writeFileSync(artifact, original);

  const never = realization({ realization: id('never-promoted') });
  store.writeCandidate(never);
  await assert.rejects(() => store.rollback(candidateDigest(never), {
    admission: { decision: 'rollback', by: 'reviewer', reason: 'not a promotion' },
  }), /never promoted/);
});

test('promotion: retained realizations reproduce byte-identical behavior across rollback', async () => {
  const dir = join(work, 'executable-journal');
  const first = await executableRealization('fn main {\n  print 7\n}\n', 'first-source');
  const second = await executableRealization('fn main {\n  let x = 7\n  print x\n}\n', 'second-source');
  assert.equal(first.actual.stdout, second.actual.stdout, 'the fixture realizations have identical observable output');
  const store = openPromotion(dir);
  const firstId = candidateDigest(first.candidate);
  await store.promote(first.candidate);
  assert.equal(store.replay().entries[0].behaviorVerification.status, 'pass');
  await store.promote(second.candidate);
  const payloadPath = store.realizationPath(firstId);
  assert.equal(readFileSync(payloadPath, 'utf8'), first.candidate.payload.text);
  await store.rollback(firstId, {
    admission: { decision: 'rollback', by: 'reviewer', reason: 'restore the first executable realization' },
  });
  const restored = await executeCandidate(store.readCandidate(firstId));
  assert.equal(restored.stdout, first.actual.stdout, 'rollback restores exact stdout bytes');
  assert.equal(restored.stderr, first.actual.stderr, 'rollback restores exact stderr bytes');
  assert.equal(restored.status, first.actual.status, 'rollback restores the exit status');
  assert.equal(store.replay().records, 3);
  assert.equal(store.replay().entries[2].behaviorVerification.status, 'pass');

  const originalPayload = readFileSync(payloadPath, 'utf8');
  writeFileSync(payloadPath, `${originalPayload}// edited\n`);
  assert.throws(() => store.replay(), /payload edit detected/);
  writeFileSync(payloadPath, originalPayload);

  const changedBehavior = structuredClone(first.candidate);
  changedBehavior.evidence.behavior = makeBehaviorRecord({ ...first.actual, stdout: 'different\n' });
  await assert.rejects(() => store.promote(changedBehavior), /behavior mismatch/);
});

test('promotion: Rust retained payloads execute with matching realization behavior', async (t) => {
  const { detectRustc } = await import('../src/codegen/native.mjs');
  if (!detectRustc()) {
    t.skip('Rust toolchain is unavailable');
    return;
  }
  const first = await executableRealization('fn main {\n  print 7\n}\n', 'native-first', { backend: 'rust' });
  const second = await executableRealization('fn main {\n  let x = 7\n  print x\n}\n', 'native-second', { backend: 'rust' });
  assert.equal(first.actual.status, 0, first.actual.stderr);
  assert.equal(second.actual.status, 0, second.actual.stderr);
  assert.equal(first.actual.stdout, second.actual.stdout);
  assert.equal(first.actual.stderr, second.actual.stderr);
});

test('promotion CLI: candidate, promote, rollback and verify compose one journal', () => {
  const dir = join(work, 'cli-journal');
  const first = realization({ realization: id('cli-first'), origin: { ...origin(), source: 'cli-first' } });
  const second = realization({ realization: id('cli-second'), origin: { ...origin(), source: 'cli-second' } });
  const firstFile = join(work, 'cli-first.json');
  const secondFile = join(work, 'cli-second.json');
  writeFileSync(firstFile, JSON.stringify(first));
  writeFileSync(secondFile, JSON.stringify(second));

  const recorded = runCli(['candidate', firstFile, '--promotion', dir, '--json']);
  assert.equal(recorded.status, 0, recorded.stderr);
  const firstId = JSON.parse(recorded.stdout).candidate;
  assert.equal(firstId, candidateDigest(first));

  const promoted = runCli(['promote', firstFile, '--promotion', dir, '--by', 'reviewer', '--reason', 'CLI parity pass', '--json']);
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(JSON.parse(promoted.stdout).current, firstId);
  const secondPromotion = runCli(['promote', secondFile, '--promotion', dir, '--by', 'reviewer', '--reason', 'second parity pass', '--json']);
  assert.equal(secondPromotion.status, 0, secondPromotion.stderr);

  const rolled = runCli(['rollback', firstId, '--promotion', dir, '--by', 'reviewer', '--reason', 'restore first', '--json']);
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(JSON.parse(rolled.stdout).current, firstId);
  const verified = runCli(['verify', dir, '--json']);
  assert.equal(verified.status, 0, verified.stderr);
  const replay = JSON.parse(verified.stdout);
  assert.equal(replay.ok, true);
  assert.equal(replay.records, 3);
  assert.equal(replay.current, firstId);
  assert.deepEqual(replay.entries.map((entry) => entry.op), ['promote', 'promote', 'rollback']);
});

test('promotion CLI: representation promotion refuses without an executable verifier', () => {
  const dir = join(work, 'cli-representation');
  const file = join(work, 'cli-representation.json');
  writeFileSync(file, JSON.stringify(representation()));
  const result = runCli(['promote', file, '--promotion', dir, '--json']);
  assert.equal(result.status, 1);
  // `--json` means the refusal is a record, not prose on stderr
  // (docs/ESIR-v0.2.md §1.69): the reason travels in `error.message`, and the
  // human sentence is still what a run without the flag prints.
  const record = JSON.parse(result.stdout);
  assert.equal(record.ok, false);
  assert.equal(record.error.category, 'promotion');
  assert.match(record.error.message, /executable witness verifier/);
  const plain = runCli(['promote', file, '--promotion', join(work, 'cli-representation-plain')]);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /executable witness verifier/);
  assert.equal(openPromotion(dir).replay().records, 0);
});

test('promotion CLI: verify --execute checks the current retained behavior', async () => {
  const dir = join(work, 'cli-executable-journal');
  const { candidate } = await executableRealization('fn main {\n  print 7\n}\n', 'cli-executable');
  const file = join(work, 'cli-executable.json');
  writeFileSync(file, JSON.stringify(candidate));
  const recorded = runCli(['candidate', file, '--promotion', dir, '--json']);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.ok(JSON.parse(recorded.stdout).realizationPath, 'the CLI reports the retained source payload');
  const promoted = runCli(['promote', file, '--promotion', dir, '--json']);
  assert.equal(promoted.status, 0, promoted.stderr);
  const verified = runCli(['verify', dir, '--execute', '--json']);
  assert.equal(verified.status, 0, verified.stderr);
  const replay = JSON.parse(verified.stdout);
  assert.equal(replay.records, 1);
  assert.equal(replay.behavior.status, 'pass');
  assert.equal(replay.behavior.backend, 'interpreter');
});

test('promotion: evidence position fields are hashed, not discarded as AST annotations', async () => {
  const dir = join(work, 'exact-evidence-digest');
  const store = openPromotion(dir);
  const candidate = realization({
    evidence: evidence({ tests: [{ name: 'orbital parity', status: 'pass', digest: id('test-evidence'), line: 17 }] }),
  });
  const changed = structuredClone(candidate);
  changed.evidence.tests[0].line = 18;
  assert.notEqual(candidateDigest(candidate), candidateDigest(changed));
  await store.promote(candidate);
  const original = readFileSync(store.logPath, 'utf8');
  writeFileSync(store.logPath, original.replace('"line":17', '"line":18'));
  assert.throws(() => store.replay(), /digest does not match/);
});

test('promotion: a journal change during admission invalidates the stale write', async () => {
  const dir = join(work, 'admission-race');
  const store = openPromotion(dir);
  await store.promote(realization({ realization: id('race-first') }));
  const candidate = representation({ origin: { ...origin(), source: 'race-representation' } });
  const other = realization({ realization: id('race-other') });
  const candidateId = candidateDigest(candidate);
  const otherId = candidateDigest(other);
  let nested = false;
  await assert.rejects(() => store.promote(candidate, {
    verifyWitness: async (witness) => {
      nested = true;
      await store.promote(other);
      return verifier(witness);
    },
  }), /changed while the admission/);
  assert.equal(nested, true);
  assert.equal(existsSync(store.candidatePath(candidateId)), false);
  assert.equal(store.current(), otherId);
});

test('promotion: replay authenticates canonical raw journal bytes', async () => {
  const dir = join(work, 'raw-journal');
  const store = openPromotion(dir);
  await store.promote(realization({ realization: id('raw-journal') }));
  const original = readFileSync(store.logPath, 'utf8');
  const entry = JSON.parse(original);
  const reordered = Object.fromEntries(Object.keys(entry).reverse().map((key) => [key, entry[key]]));

  writeFileSync(store.logPath, `${original}\n`);
  assert.throws(() => store.replay(), /blank record/);
  writeFileSync(store.logPath, original.replace('{', '{ '));
  assert.throws(() => store.replay(), /non-canonical JSON bytes/);
  writeFileSync(store.logPath, `${JSON.stringify(reordered)}\n`);
  assert.throws(() => store.replay(), /non-canonical JSON bytes/);
  writeFileSync(store.logPath, original.slice(0, -1));
  assert.throws(() => store.replay(), /does not end with a newline/);
  writeFileSync(store.logPath, original);
  assert.equal(store.replay().records, 1);
});

test('promotion: a tampered journal is refused rather than silently replayed', async () => {
  const dir = join(work, 'tamper');
  const store = openPromotion(dir);
  await store.promote(realization({
    admission: { decision: 'promote', by: 'reviewer', reason: 'parity pass' },
  }));
  const original = readFileSync(store.logPath, 'utf8');
  writeFileSync(store.logPath, original.replace('"op":"promote"', '"op":"rollback"'));
  assert.throws(() => store.replay(), /digest does not match|chain does not link|previous candidate/);
  const next = realization({ realization: id('must-not-be-written') });
  await assert.rejects(() => store.promote(next), /digest does not match|chain does not link|previous candidate/);
  assert.equal(existsSync(store.candidatePath(candidateDigest(next))), false,
    'a damaged journal must not gain a candidate artifact');
});

test('§1.76 a candidate that is not a JSON object is refused, not dereferenced', () => {
  // `promote` read `candidate.admission` before anything validated the shape, so
  // a file containing `null` — or a number, or a string — died with
  // `TypeError: Cannot read properties of null (reading 'admission')` and a Node
  // traceback: exit 1 with no record, and nothing a caller could act on.
  const dir = join(work, 'cli-shape');
  const cases = [['null', 'null'], ['number', '42'], ['string', '"candidate"'], ['array', '[]']];
  for (const [label, body] of cases) {
    const file = join(work, `cli-shape-${label}.json`);
    writeFileSync(file, body);

    const plain = runCli(['promote', file, '--promotion', dir]);
    assert.equal(plain.status, 1, `${label}: expected exit 1`);
    assert.doesNotMatch(plain.stderr, /TypeError|at .*\.mjs:\d+/, `${label}: leaked a JS traceback`);
    assert.match(plain.stderr, /candidate: .*not a JSON object/, `${label}: ${plain.stderr}`);

    const withJson = runCli(['promote', file, '--promotion', dir, '--json']);
    assert.equal(withJson.status, 1, label);
    const record = JSON.parse(withJson.stdout.trim());
    assert.equal(record.ok, false);
    assert.equal(record.exit, 1);
    assert.equal(record.error.category, 'promotion');
    assert.match(record.error.message, /not a JSON object/);
  }
  // Nothing was written to the journal by any of those attempts.
  assert.equal(openPromotion(dir).replay().records, 0);
});
