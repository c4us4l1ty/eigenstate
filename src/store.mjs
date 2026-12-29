// Eigenstate — the store chain, in one place.
//
// Why this module exists: `store` has had interpreter semantics since the
// beginning (records are appended to a chained log and `replay` re-derives the
// chain), but the chain rule lived inside `src/program.mjs` — in JavaScript,
// expressed over JSON — so the emitted binary could not reproduce it and the
// backend refused `store` by name. That refusal was honest and it is also why
// `store` was still `registered`: one engine enforced something the other
// refused, which is not enforcement.
//
// The rule now lives here, in a form both engines implement identically:
//
//   * **A record is encoded as bytes, never as a formatted float.** A real
//     number has no text form that JavaScript and Rust agree on (`1e21`, `1e-7`,
//     `0.1` all differ), so the encoding carries *tags* and *exact payloads*:
//     an int is its decimal digits, a bool is `true`/`false`, a string is the
//     hex of its UTF-8 bytes. A record holds int, bool or string values; a real
//     value is refused by the checker with a reason (`ES0408`) rather than
//     encoded by a rule that would drift between engines.
//   * **The chain is FNV-1a over ASCII.** `digest = fnv1a32(prev | name | type |
//     payload)` in lowercase hex, where `prev` is the previous digest or `--------`
//     for the first record. Both languages multiply a `u32` and format eight
//     hex digits, which is about the least ambiguous arithmetic there is.
//   * **The log is a text file, one record per line.** `digest prev name type
//     payload`. A record edited in place no longer hashes to its own digest; a
//     deleted record breaks the `prev` link. Either is refused on replay with
//     one sentence.
//
// The digest is not cryptographic. It detects an edit or a deletion — the two
// things a log gets wrong — and it says so; it does not claim to detect a
// rewrite, because anyone who can rewrite the file can rewrite the chain.

export const STORE_ENCODING = 'fnv1a32-chained-v1';

/** The `prev` of the first record. Eight dashes: never a valid digest. */
export const GENESIS = '--------';

/** Thrown for a value the store cannot encode, or a log that does not verify. */
export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

/**
 * The one sentence a broken chain produces, in both engines.
 *
 * It names the store, the record, and the two things that break a chain — the
 * same shape as `src/budget.mjs` and `src/contract.mjs`, for the same reason:
 * one owner, so the engines cannot disagree about *which* record is wrong.
 */
export function brokenChainMessage(store, index, detail) {
  return `store '${store}': ${detail} at record ${index}`;
}

// ---------------------------------------------------------------------------
// Value encoding
// ---------------------------------------------------------------------------

/** The tag for a value, or a `StoreError` naming what is allowed. */
export function typeTag(value) {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'str';
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new StoreError('a store record holds int, bool or string values; '
        + `'${value}' is a real, whose text form JavaScript and Rust do not agree on — record an int, or a string`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new StoreError(`a store record holds an int that fits in 53 bits; '${value}' does not`);
    }
    return 'int';
  }
  throw new StoreError(`a store record holds int, bool or string values; got ${value === null ? 'null' : typeof value}`);
}

/** The exact payload text for a tagged value. */
export function payloadOf(value, tag = typeTag(value)) {
  switch (tag) {
    case 'int': return String(value);
    case 'bool': return value ? 'true' : 'false';
    case 'str': return Buffer.from(value, 'utf8').toString('hex');
    default: throw new StoreError(`unknown record tag '${tag}'`);
  }
}

/** The name, hex-encoded, so a name with spaces or punctuation cannot break the line. */
const nameHex = (name) => Buffer.from(String(name), 'utf8').toString('hex');

// ---------------------------------------------------------------------------
// The chain
// ---------------------------------------------------------------------------

/**
 * FNV-1a, 32 bits, over the ASCII text of a record.
 *
 * The text is `prev|name|type|payload` with the name hex-encoded, so the
 * separators cannot appear inside a field. Every character is ASCII in every
 * branch, which is what makes the byte sequence identical in both languages.
 */
export function digestOf(prev, name, type, payload) {
  const text = `${prev}|${nameHex(name)}|${type}|${payload}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Build the log line for one record, and its digest. */
export function encodeRecord(record, prev = GENESIS) {
  const tag = typeTag(record.value);
  const payload = payloadOf(record.value, tag);
  const digest = digestOf(prev, record.name, tag, payload);
  return {
    digest, prev, name: record.name, type: tag, payload,
    line: `${digest} ${prev} ${nameHex(record.name)} ${tag} ${payload}`,
  };
}

/** Parse one line back into fields, or explain why it is not a record. */
export function parseLine(line) {
  const parts = line.trim().split(' ');
  if (parts.length !== 5) return null;
  const [digest, prev, name, type, payload] = parts;
  if (!/^[0-9a-f]{8}$/.test(digest)) return null;
  if (prev !== GENESIS && !/^[0-9a-f]{8}$/.test(prev)) return null;
  if (!['int', 'bool', 'str'].includes(type)) return null;
  let decoded;
  try {
    decoded = Buffer.from(name, 'hex').toString('utf8');
  } catch {
    return null;
  }
  return { digest, prev, name: decoded, type, payload };
}

/**
 * Verify a whole log.
 *
 * Two failures, two sentences: a record that does not hash to its own digest is
 * an edit; a record whose `prev` is not the previous digest is a deletion or a
 * reordering. Both are `StoreError`s carrying `code`, so the CLI can report an
 * exit code rather than a stack trace.
 */
export function verifyLines(lines, store) {
  const records = lines.filter((l) => l.trim() !== '');
  let prev = GENESIS;
  let head = GENESIS;
  for (let i = 0; i < records.length; i += 1) {
    const parsed = parseLine(records[i]);
    if (!parsed) {
      throw new StoreError(brokenChainMessage(store, i + 1, 'unreadable record'));
    }
    if (parsed.prev !== prev) {
      throw new StoreError(brokenChainMessage(store, i + 1,
        `the chain does not link (record ${i + 1} follows '${prev}', not '${parsed.prev}')`));
    }
    const expected = digestOf(parsed.prev, parsed.name, parsed.type, parsed.payload);
    if (expected !== parsed.digest) {
      throw new StoreError(brokenChainMessage(store, i + 1, 'an edit was detected'));
    }
    prev = parsed.digest;
    head = parsed.digest;
  }
  return { records: records.length, head };
}

/** The head digest as the int `replay` yields: 0 for an empty log. */
export const headAsInt = (head) => (head === GENESIS || !head ? 0 : parseInt(head, 16));

/** The seed records a store declaration writes, in order. */
export function seedOf(decl, values) {
  const records = [];
  let prev = GENESIS;
  for (let i = 0; i < (decl.records || []).length; i += 1) {
    const rec = decl.records[i];
    const encoded = encodeRecord({ name: rec.name, value: values[i] }, prev);
    records.push(encoded);
    prev = encoded.digest;
  }
  return { records, head: prev };
}
