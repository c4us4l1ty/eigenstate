// Eigenstate — immutable candidates and the I7 promotion journal.
//
// This is an offline foundation, not autonomous evolution and not a claim that
// M5/I4 is complete. A candidate records its IR digest, realization digest,
// observable-semantics digest, origin/lineage, evidence and measurements.
// Candidate artifacts are write-once. An optional eigenstate-source payload is
// retained byte-for-byte, and a declared behavior record is checked by executing
// that payload during promotion and rollback. Promotion and rollback are separate
// entries in a SHA-256-chained JSON-lines log; replay derives the current
// candidate instead of overwriting a production file.
//
// A representation candidate is a hypothesis until an executable verifier has
// checked its differential and bound evidence. The library API accepts that
// verifier as a callback. The CLI intentionally has no verifier plugin: it can
// record hypotheses and promote realization candidates, but refuses to promote
// a representation candidate rather than trusting a JSON assertion.

import {
  existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync,
  openSync, closeSync, mkdtempSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { digest } from './lineage.mjs';
import { statusRank } from './esir.mjs';

export const CANDIDATE_FORMAT = 'eigenstate-candidate-v1';
export const WITNESS_FORMAT = 'representation-witness-v1';
export const PROMOTION_LOG_FORMAT = 'eigenstate-promotion-log-v1';
export const PROMOTION_GENESIS = '--------';

const CLI = fileURLToPath(new URL('../bin/eigenstate.mjs', import.meta.url));
const DIGEST = /^[0-9a-f]{64}$/;
const isObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const prototype = Object.getPrototypeOf(v);
  return prototype === Object.prototype || prototype === null;
};
const isDigest = (v) => typeof v === 'string' && DIGEST.test(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

export class PromotionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PromotionError';
  }
}

function fail(message) {
  throw new PromotionError(message);
}

function object(value, where) {
  if (!isObject(value)) fail(`${where} must be a JSON object`);
  return value;
}

function digestField(value, where) {
  if (!isDigest(value)) fail(`${where} must be a lowercase SHA-256 digest`);
  return value;
}

function nonEmptyString(value, where) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${where} must be a non-empty string`);
  return value;
}

/** Reject values which cannot be replayed as JSON evidence. */
function jsonValue(value, where, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`${where} contains a non-finite number`);
    return value;
  }
  if (typeof value !== 'object') fail(`${where} contains a non-JSON value`);
  if (seen.has(value)) fail(`${where} contains a cycle`);
  if (!Array.isArray(value) && !isObject(value)) fail(`${where} contains a non-JSON value`);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value)) {
      if (key === 'length') continue;
      if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) {
        fail(`${where} contains a non-JSON array property`);
      }
    } else if (typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)) {
      fail(`${where} contains a non-JSON property`);
    }
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) jsonValue(item, `${where}[${index}]`, seen);
  } else {
    for (const [key, item] of Object.entries(value)) jsonValue(item, `${where}.${key}`, seen);
  }
  seen.delete(value);
  return value;
}

// Unlike lineage's AST projection, evidence canonicalization must not drop
// `_`-prefixed fields or position-named fields such as `line`. Those fields are
// part of an audit record and are part of its digest.
function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
      || typeof value === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function recordDigest(value) {
  if (typeof value === 'string') {
    if (Buffer.from(value, 'utf8').toString('utf8') !== value) {
      fail('digest input strings must be valid Unicode without lone surrogates');
    }
  } else {
    jsonValue(value, 'digest input');
  }
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(text).digest('hex');
}

function normalize(candidate) {
  object(candidate, 'candidate');
  // The L4 ontology interface is interface-only (src/ontology.mjs): nothing in
  // this repository reasons over an ontology, so a candidate that carried one
  // would be an artifact asserting a vocabulary nothing reads — a claim wearing
  // the clothes of evidence. Refused by name, at the artifact boundary, rather
  // than silently ignored by a digest that would then differ from the one the
  // author computed.
  if (Object.hasOwn(candidate, 'ontology')) {
    fail('a candidate may not declare `ontology`: the L4 ontology interface is interface-only and nothing here reads one (docs/ONTOLOGY-v0.1.md); remove the field, or land the ontology layer first');
  }
  const out = { ...candidate };
  if (out.format === undefined) out.format = CANDIDATE_FORMAT;
  if (out.evidence === undefined) out.evidence = {};
  if (out.measurements === undefined) out.measurements = {};
  if (out.witness === undefined) out.witness = null;
  return out;
}

/** The semantic candidate, excluding id and the separate admission decision. */
function semantic(candidate) {
  const c = normalize(candidate);
  const { id, admission, ...rest } = c;
  return rest;
}

function withoutDigest(record) {
  const { digest: ignored, ...body } = record;
  return body;
}

function checkRecordDigest(record, where) {
  object(record, where);
  digestField(record.digest, `${where}.digest`);
  let expected;
  try { expected = recordDigest(withoutDigest(record)); }
  catch (e) { fail(`${where}: cannot compute its digest: ${e.message}`); }
  if (record.digest !== expected) fail(`${where}.digest does not match its contents`);
  return record;
}

/**
 * Candidate identity is content-derived. Admission is deliberately not part
 * of it: the same candidate can be reviewed again without changing its name.
 */
export function candidateDigest(candidate) {
  try {
    jsonValue(semantic(candidate), 'candidate');
    return recordDigest({ line: PROMOTION_LOG_FORMAT, candidate: semantic(candidate) });
  } catch (e) {
    if (e instanceof PromotionError) throw e;
    fail(`candidate: cannot compute its digest: ${e.message}`);
  }
}

/** The raw source-text and lineage digests used by origin records. */
export const sourceDigest = (sourceText) => {
  if (typeof sourceText !== 'string') fail('source text must be a string');
  return recordDigest(sourceText);
};
export const lineageDigest = (lineage) => digest(lineage);

function validateOrigin(origin) {
  object(origin, 'candidate.origin');
  nonEmptyString(origin.source, 'candidate.origin.source');
  digestField(origin.sourceDigest, 'candidate.origin.sourceDigest');
  digestField(origin.lineage, 'candidate.origin.lineage');
  if (origin.parent !== undefined && origin.parent !== null) digestField(origin.parent, 'candidate.origin.parent');
  if (origin.closure !== undefined) {
    if (!Array.isArray(origin.closure)) fail('candidate.origin.closure must be an array');
    for (const [index, item] of origin.closure.entries()) {
      object(item, `candidate.origin.closure[${index}]`);
      nonEmptyString(item.decl, `candidate.origin.closure[${index}].decl`);
      digestField(item.digest, `candidate.origin.closure[${index}].digest`);
    }
  }
  return origin;
}

function validatePayload(payload, realization) {
  object(payload, 'candidate.payload');
  if (payload.kind !== 'eigenstate-source') {
    fail("candidate.payload.kind must be 'eigenstate-source'");
  }
  if (typeof payload.text !== 'string') fail('candidate.payload.text must be a string');
  if (Buffer.from(payload.text, 'utf8').toString('utf8') !== payload.text) {
    fail('candidate.payload.text must be valid Unicode without lone surrogates');
  }
  digestField(payload.digest, 'candidate.payload.digest');
  if (payload.digest !== recordDigest(payload.text)) {
    fail('candidate.payload.digest does not match candidate.payload.text');
  }
  if (payload.digest !== realization) {
    fail('candidate.realization must equal candidate.payload.digest when a payload is retained');
  }
  jsonValue(payload, 'candidate.payload');
  return payload;
}

/** Validate the fields needed to store a candidate, including a hypothesis. */
export function validateCandidate(candidate) {
  const c = normalize(candidate);
  if (c.format !== CANDIDATE_FORMAT) fail(`candidate format must be '${CANDIDATE_FORMAT}'`);
  digestField(c.ir, 'candidate.ir');
  digestField(c.realization, 'candidate.realization');
  if (c.payload !== undefined && c.payload !== null) validatePayload(c.payload, c.realization);
  digestField(c.semantics, 'candidate.semantics');
  digestField(c.previousSemantics, 'candidate.previousSemantics');
  if (c.change !== 'realization' && c.change !== 'representation') {
    fail("candidate.change must be 'realization' or 'representation'");
  }
  validateOrigin(c.origin);
  object(c.evidence, 'candidate.evidence');
  object(c.measurements, 'candidate.measurements');
  if (c.witness !== null) object(c.witness, 'candidate.witness');
  if (c.change === 'realization' && c.witness !== null) {
    fail('a realization candidate must not carry a representation witness');
  }
  if (c.change === 'representation' && c.witness !== null) validateWitness(c.witness);
  if (c.admission !== undefined) object(c.admission, 'candidate.admission');
  if (c.id !== undefined) digestField(c.id, 'candidate.id');
  jsonValue(semantic(c), 'candidate');
  if (c.id !== undefined) {
    const expected = candidateDigest(c);
    if (c.id !== expected) fail(`candidate.id does not match its content digest (${expected})`);
  }
  return c;
}

function validateMap(map, where) {
  object(map, where);
  jsonValue(map, where);
  return map;
}

function validateTypeCheck(typeCheck, where) {
  object(typeCheck, where);
  if (typeCheck.status !== 'pass') fail(`${where}.status must be 'pass'`);
  for (const side of ['from', 'to']) {
    if (!Array.isArray(typeCheck[side]) || typeCheck[side].length === 0
        || typeCheck[side].some((d) => typeof d !== 'string' || d.trim() === '')) {
      fail(`${where}.${side} must be a non-empty array of dimension names`);
    }
  }
  jsonValue(typeCheck, where);
  return typeCheck;
}

/**
 * Validate the recorded representation-witness schema. Map and domain payloads
 * are canonical JSON descriptions, so their digests and the differential and
 * bound records can be checked without trusting a prose summary. The executable
 * verifier must still execute the maps and establish the mathematical claims.
 */
export function validateWitness(witness) {
  object(witness, 'witness');
  if (witness.format !== WITNESS_FORMAT) fail(`witness format must be '${WITNESS_FORMAT}'`);
  nonEmptyString(witness.from, 'witness.from');
  nonEmptyString(witness.to, 'witness.to');
  if (witness.from === witness.to) fail('witness.from and witness.to must name different representations');
  for (const [key, value] of [['phi', witness.phi], ['inverse', witness.inverse]]) {
    object(value, `witness.${key}`);
    validateMap(value.map, `witness.${key}.map`);
    digestField(value.digest, `witness.${key}.digest`);
    if (value.digest !== recordDigest(value.map)) fail(`witness.${key}.digest does not match witness.${key}.map`);
    validateTypeCheck(value.typeCheck, `witness.${key}.typeCheck`);
  }
  object(witness.domain, 'witness.domain');
  object(witness.domain.spec, 'witness.domain.spec');
  digestField(witness.domain.digest, 'witness.domain.digest');
  if (witness.domain.digest !== recordDigest(witness.domain.spec)) fail('witness.domain.digest does not match witness.domain.spec');
  if (!Number.isInteger(witness.domain.resolution) || witness.domain.resolution < 1) {
    fail('witness.domain.resolution must be a positive integer');
  }
  jsonValue(witness.domain.spec, 'witness.domain.spec');
  if (!isFiniteNumber(witness.tolerance) || witness.tolerance < 0) {
    fail('witness.tolerance must be a finite non-negative number');
  }
  object(witness.differential, 'witness.differential');
  const d = witness.differential;
  if (d.status !== 'pass') fail("witness.differential.status must be 'pass'");
  digestField(d.domainDigest, 'witness.differential.domainDigest');
  if (d.domainDigest !== witness.domain.digest) fail('witness.differential domain digest does not match witness.domain');
  if (d.resolution !== witness.domain.resolution) fail('witness.differential resolution must equal witness.domain.resolution');
  if (!Array.isArray(d.samples) || d.samples.length === 0) fail('witness.differential.samples must be a non-empty array');
  let largest = 0;
  for (const [index, sample] of d.samples.entries()) {
    object(sample, `witness.differential.samples[${index}]`);
    jsonValue(sample.input, `witness.differential.samples[${index}].input`);
    if (!isFiniteNumber(sample.error) || sample.error < 0) {
      fail(`witness.differential.samples[${index}].error must be finite and non-negative`);
    }
    largest = Math.max(largest, sample.error);
  }
  if (!isFiniteNumber(d.maxError) || d.maxError !== largest) {
    fail('witness.differential.maxError must equal the largest recorded sample error');
  }
  if (d.maxError > witness.tolerance) fail('witness differential error must be <= witness.tolerance');
  checkRecordDigest(d, 'witness.differential');
  object(witness.bound, 'witness.bound');
  const b = witness.bound;
  if (b.kind !== 'interval' && b.kind !== 'analytic') fail("witness.bound.kind must be 'interval' or 'analytic'");
  if (b.status !== 'pass') fail("witness.bound.status must be 'pass'");
  digestField(b.domainDigest, 'witness.bound.domainDigest');
  if (b.domainDigest !== witness.domain.digest) fail('witness.bound domain digest does not match witness.domain');
  object(b.enclosure, 'witness.bound.enclosure');
  jsonValue(b.enclosure, 'witness.bound.enclosure');
  if (!isFiniteNumber(b.maxError) || b.maxError < 0) fail('witness.bound.maxError must be finite and non-negative');
  if (b.maxError > witness.tolerance) fail('witness bound error must be <= witness.tolerance');
  checkRecordDigest(b, 'witness.bound');
  jsonValue(witness, 'witness');
  return witness;
}

/** Every declared obligation must meet its own required status. */
export function validateObligations(evidence) {
  object(evidence, 'candidate.evidence');
  if (!Array.isArray(evidence.obligations)) fail('candidate.evidence.obligations must be an array');
  for (const [index, obligation] of evidence.obligations.entries()) {
    object(obligation, `candidate.evidence.obligations[${index}]`);
    nonEmptyString(obligation.name || obligation.subject || obligation.id,
      `candidate.evidence.obligations[${index}].name`);
    if (statusRank(obligation.status) < 0) fail(`obligation has unknown status '${obligation.status}'`);
    if (statusRank(obligation.required) < 0) fail(`obligation has unknown required status '${obligation.required}'`);
    if (statusRank(obligation.status) < statusRank(obligation.required)) {
      fail(`obligation '${obligation.name || obligation.subject || obligation.id}' is ${obligation.status}, below required ${obligation.required}`);
    }
    jsonValue(obligation, `candidate.evidence.obligations[${index}]`);
  }
}

/** Named, passing test evidence is required for admission, not just for replay. */
export function validateTests(evidence) {
  object(evidence, 'candidate.evidence');
  if (!Array.isArray(evidence.tests) || evidence.tests.length === 0) {
    fail('candidate.evidence.tests must be a non-empty array for promotion');
  }
  for (const [index, test] of evidence.tests.entries()) {
    object(test, `candidate.evidence.tests[${index}]`);
    nonEmptyString(test.name, `candidate.evidence.tests[${index}].name`);
    if (test.status !== 'pass') fail(`candidate test '${test.name}' must have status pass`);
    digestField(test.digest, `candidate.evidence.tests[${index}].digest`);
    jsonValue(test, `candidate.evidence.tests[${index}]`);
  }
}

/** The Crucible corpus and its no-regression decision are explicit evidence. */
export function validateCrucible(evidence) {
  object(evidence, 'candidate.evidence');
  object(evidence.crucible, 'candidate.evidence.crucible');
  const c = evidence.crucible;
  nonEmptyString(c.corpus, 'candidate.evidence.crucible.corpus');
  if (c.status !== 'pass' || c.noRegression !== true) {
    fail('candidate Crucible evidence must have status pass and noRegression true');
  }
  digestField(c.digest, 'candidate.evidence.crucible.digest');
  jsonValue(c, 'candidate.evidence.crucible');
}

function validateMeasurements(measurements) {
  object(measurements, 'candidate.measurements');
  if (Object.keys(measurements).length === 0) fail('candidate.measurements must contain measurement evidence for promotion');
  jsonValue(measurements, 'candidate.measurements');
}

function validateAdmission(admission, decision = 'promote') {
  object(admission, 'candidate.admission');
  if (admission.decision !== decision) fail(`admission.decision must be '${decision}'`);
  nonEmptyString(admission.by, 'admission.by');
  nonEmptyString(admission.reason, 'admission.reason');
  jsonValue(admission, 'candidate.admission');
}

/** Validate the executable observable record attached to candidate evidence. */
export function validateBehavior(behavior) {
  object(behavior, 'candidate.evidence.behavior');
  if (behavior.backend !== 'interpreter' && behavior.backend !== 'rust') {
    fail("candidate.evidence.behavior.backend must be 'interpreter' or 'rust'");
  }
  if (!Number.isInteger(behavior.resolution) || behavior.resolution < 1) {
    fail('candidate.evidence.behavior.resolution must be a positive integer');
  }
  if (!Number.isInteger(behavior.status)) fail('candidate.evidence.behavior.status must be an integer exit status');
  if (typeof behavior.stdout !== 'string' || typeof behavior.stderr !== 'string') {
    fail('candidate.evidence.behavior stdout and stderr must be strings');
  }
  checkRecordDigest(behavior, 'candidate.evidence.behavior');
  jsonValue(behavior, 'candidate.evidence.behavior');
  return behavior;
}

/** Turn an execution result into the canonical behavior evidence record. */
export function makeBehaviorRecord(execution) {
  const body = {
    backend: execution.backend,
    resolution: execution.resolution,
    status: execution.status,
    stdout: execution.stdout,
    stderr: execution.stderr,
  };
  const record = { ...body, digest: recordDigest(body) };
  return validateBehavior(record);
}

function runRealizationProcess(command, args, backend, timeout, maxBuffer) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout, maxBuffer });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') fail(`${backend} realization timed out after ${timeout} ms`);
    if (result.error.code === 'ENOBUFS') fail(`${backend} realization output exceeded ${maxBuffer} bytes`);
    fail(`${backend} realization process failed: ${result.error.message}`);
  }
  if (result.signal) fail(`${backend} realization process terminated by ${result.signal}`);
  return result;
}

/**
 * Execute a retained Eigenstate source payload. The interpreter path invokes
 * the real CLI so stdout includes program output and the normal JSON report.
 * The Rust path compiles the same source and runs the resulting binary.
 * Execution is bounded by default; callers can tune the limits explicitly.
 */
export async function executeCandidate(candidate, options = {}) {
  const c = validateCandidate(candidate);
  if (!c.payload) fail('candidate has no retained eigenstate-source payload');
  const backend = options.backend ?? 'interpreter';
  const resolution = options.resolution ?? 16;
  if (backend !== 'interpreter' && backend !== 'rust') fail(`unknown realization backend '${backend}'`);
  if (!Number.isInteger(resolution) || resolution < 1) fail('realization resolution must be a positive integer');
  const timeout = options.timeout ?? 10_000;
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024;
  if (!Number.isInteger(timeout) || timeout < 1) fail('realization timeout must be a positive integer');
  if (!Number.isInteger(maxBuffer) || maxBuffer < 1) fail('realization maxBuffer must be a positive integer');
  const temporary = mkdtempSync(join(tmpdir(), 'es-realization-'));
  try {
    if (backend === 'interpreter') {
      const file = join(temporary, 'realization.es');
      writeFileSync(file, c.payload.text);
      const result = runRealizationProcess(process.execPath,
        [CLI, 'run', file, '--json', '--resolution', String(resolution)], backend, timeout, maxBuffer);
      return {
        backend, resolution, status: result.status, stdout: result.stdout, stderr: result.stderr,
      };
    }

    const [{ parse }, { checkProgram }, { compileRust }, { compileNative }] = await Promise.all([
      import('./parser.mjs'), import('./check.mjs'),
      import('./codegen/rust.mjs'), import('./codegen/native.mjs'),
    ]);
    const ast = parse(c.payload.text);
    const checked = checkProgram(ast);
    if (checked.errors.length > 0) fail(`realization check failed: ${checked.errors.join('; ')}`);
    const rust = compileRust(ast, { source: 'realization.es', resolution });
    const native = compileNative(rust, { out: join(temporary, 'realization') });
    const result = runRealizationProcess(native.binary, [], backend, timeout, maxBuffer);
    return { backend, resolution, status: result.status, stdout: result.stdout, stderr: result.stderr };
  } catch (e) {
    if (e instanceof PromotionError) throw e;
    fail(`${backend} realization failed: ${e.message}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function behaviorVerificationRecord(actual, expected) {
  const body = {
    status: 'pass',
    backend: expected.backend,
    resolution: expected.resolution,
    exit: actual.status,
    stdoutDigest: recordDigest(actual.stdout),
    stderrDigest: recordDigest(actual.stderr),
    behaviorDigest: recordDigest(withoutDigest(expected)),
  };
  return { ...body, digest: recordDigest(body) };
}

function validateBehaviorVerification(verification, expected) {
  object(verification, 'behavior verification');
  validateBehavior(expected);
  if (verification.status !== 'pass') fail('behavior verification must have status pass');
  if (verification.backend !== expected.backend || verification.resolution !== expected.resolution
      || verification.exit !== expected.status) {
    fail('behavior verification does not match the recorded backend, resolution, or exit status');
  }
  if (verification.stdoutDigest !== recordDigest(expected.stdout)
      || verification.stderrDigest !== recordDigest(expected.stderr)
      || verification.behaviorDigest !== recordDigest(withoutDigest(expected))) {
    fail('behavior verification does not match the recorded observable output');
  }
  checkRecordDigest(verification, 'behavior verification');
  jsonValue(verification, 'behavior verification');
  return verification;
}

/**
 * Execute and compare a candidate's declared behavior. A custom callback can
 * supply another isolated runner, but it must return the same observable
 * fields. The returned verification is stored in the promotion log.
 */
export async function verifyCandidateBehavior(candidate, options = {}) {
  const c = validateCandidate(candidate);
  const expected = c.evidence?.behavior;
  if (expected === undefined || expected === null) return null;
  validateBehavior(expected);
  if (expected.status !== 0) fail('behavior evidence must record a successful run for promotion');
  if (!c.payload) fail('behavior evidence requires a retained eigenstate-source payload');
  const actual = typeof options.verifyBehavior === 'function'
    ? await options.verifyBehavior(c)
    : await executeCandidate(c, {
      backend: options.backend ?? expected.backend,
      resolution: options.resolution ?? expected.resolution,
    });
  object(actual, 'behavior execution result');
  for (const field of ['backend', 'resolution', 'status', 'stdout', 'stderr']) {
    if (actual[field] !== expected[field]) fail(`behavior mismatch: ${field} differs from the admitted record`);
  }
  return behaviorVerificationRecord(actual, expected);
}

/**
 * A verifier result is bound to the exact witness, not merely labelled pass.
 * Its own digest covers every field except the digest itself.
 */
function verificationRecord(result, witness) {
  object(result, 'witness verifier result');
  if (result.status !== 'pass') fail('executable witness verifier must return status pass');
  if (result.witnessDigest !== recordDigest(witness)) fail('witness verifier result.witnessDigest does not match the witness');
  if (result.phiDigest !== witness.phi.digest) fail('witness verifier result.phiDigest does not match witness.phi.digest');
  if (result.domainDigest !== witness.domain.digest) fail('witness verifier result.domainDigest does not match witness.domain');
  if (result.resolution !== witness.domain.resolution) fail('witness verifier result.resolution must equal witness.domain.resolution');
  if (!isFiniteNumber(result.maxError) || result.maxError < 0 || result.maxError > witness.tolerance) {
    fail('witness verifier result.maxError must be finite, non-negative, and <= witness.tolerance');
  }
  checkRecordDigest(result, 'witness verifier result');
  jsonValue(result, 'witness verifier result');
  return result;
}

/**
 * Check the promotion gate. Representation changes additionally require an
 * executable verifier returning a verification record bound to this witness.
 */
export async function validatePromotion(candidate, options = {}) {
  const c = validateCandidate(candidate);
  validateObligations(c.evidence);
  validateTests(c.evidence);
  validateCrucible(c.evidence);
  validateMeasurements(c.measurements);
  validateAdmission(c.admission, 'promote');

  // Finish every static and witness gate before executing a candidate. A
  // refused representation must not get to run its payload as a side effect of
  // checking behavior evidence.
  let verification = null;
  if (c.change === 'realization') {
    if (c.witness !== null) fail('a realization candidate must not carry a representation witness');
    if (c.semantics !== c.previousSemantics) fail('a realization promotion must keep the semantics digest unchanged');
  } else {
    const witness = validateWitness(c.witness);
    let witnessDigest;
    try { witnessDigest = recordDigest(witness); } catch (e) { fail(`witness: ${e.message}`); }
    if (c.evidence.witnessDigest !== witnessDigest) fail('candidate.evidence.witnessDigest does not match the recorded witness');
    if (c.evidence.phiDigest !== witness.phi.digest) fail('candidate.evidence.phiDigest does not match witness.phi.digest');
    if (typeof options.verifyWitness !== 'function') {
      fail('representation candidate requires an executable witness verifier; record it as a hypothesis instead');
    }
    const result = await options.verifyWitness(witness, c);
    verification = verificationRecord(result, witness);
  }

  const behaviorVerification = c.evidence.behavior == null
    ? null
    : await verifyCandidateBehavior(c, options);
  return { candidate: c, verification, behaviorVerification };
}

function candidateFile(dir, id) {
  digestField(id, 'candidate id');
  return join(dir, 'candidates', `${id}.json`);
}

function realizationFile(dir, payload) {
  digestField(payload.digest, 'realization digest');
  return join(dir, 'realizations', `${payload.digest}.es`);
}

function writePayload(dir, payload) {
  if (!payload) return null;
  const file = realizationFile(dir, payload);
  try { mkdirSync(join(dir, 'realizations'), { recursive: true }); }
  catch (e) { fail(`realization '${payload.digest}': cannot create payload directory: ${e.message}`); }
  const matches = () => {
    let existing;
    try { existing = readFileSync(file, 'utf8'); }
    catch (e) { fail(`realization '${payload.digest}': cannot read retained payload: ${e.message}`); }
    return existing === payload.text && recordDigest(existing) === payload.digest;
  };
  if (existsSync(file)) {
    if (!matches()) fail(`realization '${payload.digest}': an immutable payload with different contents already exists`);
    return file;
  }
  try { writeFileSync(file, payload.text, { flag: 'wx' }); }
  catch (e) {
    // Another writer may have completed the same content-addressed write
    // between the existence check and wx. Accept only identical bytes.
    if (e.code === 'EEXIST' && matches()) return file;
    fail(`realization '${payload.digest}': cannot write immutable payload: ${e.message}`);
  }
  return file;
}

/** Read a retained source payload and verify both its bytes and digest. */
export function readRealization(dir, candidateOrId) {
  const candidate = typeof candidateOrId === 'string'
    ? readCandidate(dir, candidateOrId)
    : validateCandidate(candidateOrId);
  if (!candidate.payload) fail(`candidate '${candidate.id ?? candidate.realization}': no source payload is retained`);
  const file = realizationFile(dir, candidate.payload);
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) { fail(`realization '${candidate.payload.digest}': cannot read retained payload: ${e.message}`); }
  if (text !== candidate.payload.text || recordDigest(text) !== candidate.payload.digest) {
    fail(`realization '${candidate.payload.digest}': payload edit detected`);
  }
  return { candidate, path: file, text };
}

/** Read and verify one immutable candidate artifact. */
export function readCandidate(dir, id) {
  const file = candidateFile(dir, id);
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { fail(`candidate '${id}': cannot read a valid artifact: ${e.message}`); }
  const c = validateCandidate(value);
  if (c.id !== id || candidateDigest(c) !== id) fail(`candidate '${id}': artifact digest does not match its filename`);
  return c;
}

/** Write a candidate once. Existing identical artifacts are idempotent. */
export function writeCandidate(dir, candidate) {
  const c = validateCandidate(candidate);
  const id = candidateDigest(c);
  if (c.id !== undefined && c.id !== id) fail(`candidate.id does not match its content digest (${id})`);
  // Admission belongs to the journal, not to the content-addressed artifact.
  const record = { ...semantic(c), id };
  const file = candidateFile(dir, id);
  const existed = existsSync(file);
  let result = record;
  if (existed) {
    const existing = readCandidate(dir, id);
    if (canonicalJson(semantic(existing)) !== canonicalJson(semantic(record))) {
      fail(`candidate '${id}': an immutable artifact with different contents already exists`);
    }
    result = existing;
  }
  writePayload(dir, c.payload);
  if (!existed) {
    try { mkdirSync(join(dir, 'candidates'), { recursive: true }); }
    catch (e) { fail(`candidate '${id}': cannot create candidate directory: ${e.message}`); }
    try { writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' }); }
    catch (e) {
      if (e.code === 'EEXIST') {
        const existing = readCandidate(dir, id);
        if (canonicalJson(semantic(existing)) !== canonicalJson(semantic(record))) {
          fail(`candidate '${id}': an immutable artifact with different contents already exists`);
        }
        return existing;
      }
      fail(`candidate '${id}': cannot write immutable artifact: ${e.message}`);
    }
  }
  return result;
}

/**
 * Open a promotion store. The log is appended one record at a time while
 * holding a lock; existing bytes are never rewritten. A partial or edited log
 * is refused on replay. Candidate artifacts remain untouched by both promotion
 * and rollback.
 */
export function openPromotion(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') fail('promotion store directory is required');
  try {
    mkdirSync(join(dir, 'candidates'), { recursive: true });
    mkdirSync(join(dir, 'realizations'), { recursive: true });
  } catch (e) { fail(`promotion store: cannot create ${dir}: ${e.message}`); }
  const logPath = join(dir, 'promotions.log');
  const lockPath = join(dir, '.promotions.lock');

  function replay() {
    let lines = [];
    if (existsSync(logPath)) {
      let raw;
      try { raw = readFileSync(logPath, 'utf8'); }
      catch (e) { fail(`promotion log: cannot read ${logPath}: ${e.message}`); }
      if (raw !== '') {
        if (!raw.endsWith('\n')) fail('promotion log does not end with a newline; refusing partial record');
        const body = raw.slice(0, -1);
        if (body === '') fail('promotion log contains a blank record');
        lines = body.split('\n');
      }
    }
    const entries = [];
    let current = null;
    let head = PROMOTION_GENESIS;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === '') fail(`promotion log record ${i + 1}: blank record`);
      let entry;
      try { entry = JSON.parse(lines[i]); } catch (e) { fail(`promotion log record ${i + 1}: invalid JSON: ${e.message}`); }
      object(entry, `promotion log record ${i + 1}`);
      // The digest covers the value, so also require the exact canonical
      // JSON-line representation. Otherwise whitespace, key order, duplicate
      // keys, or blank lines could be changed without changing the value digest.
      if (canonicalJson(entry) !== lines[i]) {
        fail(`promotion log record ${i + 1}: non-canonical JSON bytes`);
      }
      if (entry.format !== PROMOTION_LOG_FORMAT) fail(`promotion log record ${i + 1}: wrong format`);
      checkRecordDigest(entry, `promotion log record ${i + 1}`);
      const claimed = entry.digest;
      if (entry.seq !== i + 1) fail(`promotion log record ${i + 1}: sequence is not contiguous`);
      if (entry.prev !== head) fail(`promotion log record ${i + 1}: chain does not link`);
      if (entry.previous !== current) fail(`promotion log record ${i + 1}: previous candidate does not match replay`);
      if (entry.op !== 'promote' && entry.op !== 'rollback') fail(`promotion log record ${i + 1}: unknown operation`);
      const candidate = readCandidate(dir, entry.candidate);
      if (candidate.payload) readRealization(dir, candidate);
      if (candidateDigest(candidate) !== entry.candidate) fail(`promotion log record ${i + 1}: candidate digest mismatch`);
      if (entry.change !== candidate.change || canonicalJson(entry.origin) !== canonicalJson(candidate.origin)
          || canonicalJson(entry.evidence) !== canonicalJson(candidate.evidence)
          || canonicalJson(entry.measurements) !== canonicalJson(candidate.measurements)) {
        fail(`promotion log record ${i + 1}: candidate evidence does not match its artifact`);
      }
      const behavior = candidate.evidence.behavior;
      const behaviorVerification = entry.behaviorVerification ?? null;
      if (behavior !== undefined && behavior !== null) {
        validateBehavior(behavior);
        if (behavior.status !== 0) fail(`promotion log record ${i + 1}: behavior was not successful`);
        if (!candidate.payload) fail(`promotion log record ${i + 1}: behavior has no retained payload`);
        validateBehaviorVerification(behaviorVerification, behavior);
      } else if (behaviorVerification !== null) {
        fail(`promotion log record ${i + 1}: behavior verification has no behavior record`);
      }
      if (candidate.change === 'realization') {
        if (candidate.witness !== null || candidate.semantics !== candidate.previousSemantics) {
          fail(`promotion log record ${i + 1}: realization semantics or witness is invalid`);
        }
      } else {
        validateWitness(candidate.witness);
        if (candidate.evidence.witnessDigest !== recordDigest(candidate.witness)
            || candidate.evidence.phiDigest !== candidate.witness.phi.digest) {
          fail(`promotion log record ${i + 1}: representation evidence does not match its witness`);
        }
      }
      if (entry.op === 'promote') {
        if (entry.candidate === current) fail(`promotion log record ${i + 1}: redundant promotion`);
        validateAdmission(entry.admission, 'promote');
        validateObligations(candidate.evidence);
        validateTests(candidate.evidence);
        validateCrucible(candidate.evidence);
        validateMeasurements(candidate.measurements);
        if (candidate.change === 'realization') {
          if (entry.verification !== null) fail(`promotion log record ${i + 1}: realization verification must be null`);
        } else {
          if (!isObject(entry.verification)) fail(`promotion log record ${i + 1}: representation verification is missing`);
          verificationRecord(entry.verification, candidate.witness);
        }
      } else {
        validateAdmission(entry.admission, 'rollback');
        if (!isDigest(entry.promotion)) fail(`promotion log record ${i + 1}: rollback must name its promotion`);
        if (entry.candidate === current) fail(`promotion log record ${i + 1}: redundant rollback`);
        const priorPromotion = [...entries].reverse().find((prior) => prior.op === 'promote'
          && prior.candidate === entry.candidate && prior.digest === entry.promotion);
        if (!priorPromotion) fail(`promotion log record ${i + 1}: rollback does not name an earlier promotion`);
        if (behavior !== undefined && behavior !== null
            && canonicalJson(behaviorVerification) !== canonicalJson(priorPromotion.behaviorVerification ?? null)) {
          fail(`promotion log record ${i + 1}: rollback behavior verification does not match its promotion`);
        }
        if (candidate.change === 'realization') {
          if (entry.verification !== null) fail(`promotion log record ${i + 1}: realization verification must be null`);
        } else {
          if (!isObject(entry.verification)) fail(`promotion log record ${i + 1}: representation verification is missing`);
          verificationRecord(entry.verification, candidate.witness);
          if (canonicalJson(entry.verification) !== canonicalJson(priorPromotion.verification)) {
            fail(`promotion log record ${i + 1}: rollback verification does not match its promotion`);
          }
        }
      }
      entries.push(entry);
      current = entry.candidate;
      head = claimed;
    }
    return { entries, current, head, records: entries.length };
  }

  function appendEntry(makeEntry, expectedHead) {
    let fd;
    try { fd = openSync(lockPath, 'wx'); }
    catch (e) {
      if (e.code === 'EEXIST') fail('promotion store is locked by another writer; retry after the writer exits');
      fail(`promotion store: cannot acquire lock: ${e.message}`);
    }
    try {
      const state = replay();
      if (state.head !== expectedHead) fail('promotion store changed while the admission was being prepared; retry');
      const entry = makeEntry(state);
      if (!entry) return null;
      entry.seq = state.entries.length + 1;
      entry.prev = state.head;
      entry.digest = recordDigest(entry);
      jsonValue(entry, 'promotion log entry');
      const old = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
      if (old && !old.endsWith('\n')) fail('promotion log does not end with a newline; refusing to append');
      // Unlike an atomic-rename replacement, this is a true append: every
      // prior byte remains in place and the new record is one JSON line.
      appendFileSync(logPath, `${canonicalJson(entry)}\n`);
      return entry;
    } catch (e) {
      if (e instanceof PromotionError) throw e;
      fail(`promotion store: cannot append log: ${e.message}`);
    } finally {
      closeSync(fd);
      rmSync(lockPath, { force: true });
    }
  }

  async function promote(candidate, options = {}) {
    // Refuse a damaged journal before executing a candidate or creating an
    // artifact. The head is checked again under the append lock below.
    const initial = replay();
    const { candidate: c, verification, behaviorVerification } = await validatePromotion(candidate, options);
    const id = candidateDigest(c);
    const before = replay();
    if (before.head !== initial.head) {
      fail('promotion store changed while the admission was being prepared; retry');
    }
    if (before.current === id) return { status: 'already_current', candidate: id, current: id, entry: null };
    writeCandidate(dir, c);
    const entry = appendEntry((state) => {
      if (state.current === id) return null;
      return {
        format: PROMOTION_LOG_FORMAT,
        op: 'promote',
        candidate: id,
        previous: state.current,
        change: c.change,
        origin: c.origin,
        evidence: c.evidence,
        measurements: c.measurements,
        admission: c.admission,
        verification,
        behaviorVerification,
        created: new Date().toISOString(),
      };
    }, before.head);
    if (!entry) return { status: 'already_current', candidate: id, current: id, entry: null };
    return { status: 'promoted', candidate: id, current: id, entry };
  }

  async function rollback(target, options = {}) {
    const id = digestField(target, 'rollback target');
    const candidate = readCandidate(dir, id);
    const admission = options.admission || { decision: 'rollback', by: options.by, reason: options.reason };
    validateAdmission(admission, 'rollback');
    const before = replay();
    if (before.current === id) return { status: 'already_current', candidate: id, current: id, entry: null };
    const prior = [...before.entries].reverse().find((entry) => entry.op === 'promote' && entry.candidate === id);
    if (!prior) fail(`rollback target '${id}' was never promoted and is not a retained realization`);
    const behaviorVerification = candidate.evidence.behavior == null
      ? null
      : await verifyCandidateBehavior(candidate, options);
    const entry = appendEntry((state) => ({
      format: PROMOTION_LOG_FORMAT,
      op: 'rollback',
      candidate: id,
      previous: state.current,
      change: candidate.change,
      origin: candidate.origin,
      evidence: candidate.evidence,
      measurements: candidate.measurements,
      admission,
      verification: prior.verification || null,
      behaviorVerification,
      promotion: prior.digest,
      created: new Date().toISOString(),
    }), before.head);
    return { status: 'rolled_back', candidate: id, current: id, entry };
  }

  return {
    dir, logPath, candidatePath: (id) => candidateFile(dir, id),
    realizationPath: (id) => {
      const candidate = readCandidate(dir, id);
      return candidate.payload ? realizationFile(dir, candidate.payload) : null;
    },
    writeCandidate: (candidate) => writeCandidate(dir, candidate),
    readCandidate: (id) => readCandidate(dir, id),
    readRealization: (id) => readRealization(dir, id),
    replay, entries: () => replay().entries, current: () => replay().current,
    promote, rollback,
  };
}
