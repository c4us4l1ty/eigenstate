// Eigenstate — result cache and invalidation
//
// One rule, and everything else follows from it: **reuse happens only on exact
// lineage-digest equality.** A stored search result is returned if, and only if,
// the digest of its whole dependency closure — every declaration it reaches, the
// resolution, and the tool identity — is the same digest it was stored under.
// Anything else recomputes. There is no time-based staleness, no filename
// heuristic and no "probably unchanged" path, because every one of those is a
// way to return a number that was true of a different program.
//
// The interesting half is therefore not the hit; it is the miss. When a stored
// entry for the same search exists under a different key, the cache can say
// *which declaration changed* — `profile workstation changed`, `constraint
// energy_fidelity changed`, `resolution 16 → 8` — because the entry keeps the
// per-declaration digests it was computed from.
//
// A cache entry that cannot be parsed, or whose contents disagree with its own
// filename, is an error, not a silent recompute: a corrupted cache is exactly
// the situation where "just compute it again" hides a bug in the cache itself.

import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL, short } from './lineage.mjs';

export class CacheError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CacheError';
  }
}

const FORMAT = 1;

/** Open (creating if needed) a cache directory. */
export function openCache(dir) {
  mkdirSync(dir, { recursive: true });
  const pathFor = (key) => join(dir, `${key}.json`);

  function readEntry(file) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      throw new CacheError(`cache: cannot read ${file}: ${e.message}`);
    }
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch (e) {
      throw new CacheError(
        `cache: ${file} is not valid JSON (${e.message}). ` +
        'A corrupt entry is an error rather than a silent recompute — delete the file to rebuild it.');
    }
    if (entry.format !== FORMAT) {
      throw new CacheError(`cache: ${file} has format ${entry.format}, this build writes ${FORMAT}`);
    }
    if (typeof entry.key !== 'string' || !file.endsWith(`${entry.key}.json`)) {
      throw new CacheError(`cache: ${file} claims key ${entry.key} — the file and its contents disagree`);
    }
    if (!entry.parts || !entry.result) {
      throw new CacheError(`cache: ${file} is missing its lineage or its result`);
    }
    return entry;
  }

  /** Every entry in the directory, for diffing a miss against what was stored. */
  function entries() {
    const out = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = join(dir, name);
      if (!statSync(file).isFile()) continue;
      out.push(readEntry(file));
    }
    return out;
  }

  /**
   * Look up a search result.
   *
   * @returns {{hit: true, result: object, entry: object}
   *          |{hit: false, reason: string, previous: object|null}}
   */
  function lookup({ key, search, parts }) {
    const file = pathFor(key);
    let entry = null;
    try {
      entry = readEntry(file);
    } catch (e) {
      if (e instanceof CacheError && /cannot read/.test(e.message)) entry = null;
      else throw e;
    }
    if (entry) {
      // The key is a digest of exactly these parts, so a mismatch here means the
      // file was edited (or two builds disagree about what a key means).
      const same = entry.parts.decl === parts.decl
        && entry.parts.resolution === parts.resolution
        && entry.parts.tool?.lineage === parts.tool?.lineage
        && entry.parts.tool?.version === parts.tool?.version;
      if (!same) {
        throw new CacheError(
          `cache: ${file} was stored for a different program (its key matches but its lineage does not); ` +
          'delete it to recompute');
      }
      return { hit: true, result: entry.result, entry };
    }
    // Miss: explain it by comparing with whatever was stored for this search.
    const previous = entries().filter((e) => e.search === search)
      .sort((a, b) => (a.created < b.created ? 1 : -1))[0] || null;
    return { hit: false, reason: explainMiss(previous, parts), previous };
  }

  function store({ key, search, parts, result }) {
    const entry = {
      format: FORMAT,
      key,
      search,
      tool: TOOL,
      created: new Date().toISOString(),
      parts,
      result,
    };
    const file = pathFor(key);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(entry, null, 1)}\n`);
    renameSync(tmp, file); // atomic: a half-written entry is never visible as a hit
    return entry;
  }

  function clear() {
    for (const name of readdirSync(dir)) if (name.endsWith('.json')) rmSync(join(dir, name));
  }

  return { dir, lookup, store, entries, clear, pathFor };
}

/** Why this search cannot reuse what was stored, in the author's vocabulary. */
function explainMiss(previous, parts) {
  if (!previous) return 'no stored result for this search';
  const prev = previous.parts;
  if (prev.tool?.version !== parts.tool?.version || prev.tool?.lineage !== parts.tool?.lineage) {
    return `tool changed (eigenstate ${prev.tool?.version} lineage ${prev.tool?.lineage} → ` +
      `${parts.tool?.version} lineage ${parts.tool?.lineage})`;
  }
  if (prev.resolution !== parts.resolution) {
    return `resolution changed (${prev.resolution} → ${parts.resolution})`;
  }
  // The search's own declaration is reported separately: its closure includes
  // everything it reaches, so it always changes when something else does, and
  // saying both would bury the cause.
  const self = parts.self;
  const changes = [];
  for (const [id, d] of Object.entries(parts.digests || {})) {
    if (id === self) continue;
    if (!(id in (prev.digests || {}))) changes.push(`${label(id)} added`);
    else if (prev.digests[id] !== d) changes.push(`${label(id)} changed`);
  }
  for (const id of Object.keys(prev.digests || {})) {
    if (id === self) continue;
    if (!(id in (parts.digests || {}))) changes.push(`${label(id)} removed`);
  }
  if (changes.length > 0) return changes.sort().join('; ');
  // Same declarations, same resolution, same tool — so the difference is in the
  // search's own declaration (strategy, mode, limit, objective).
  return 'the eigenstate declaration changed (strategy, mode, limit or objective)';
}

/** `Constraint:energy_fidelity` → `constraint energy_fidelity`. */
function label(id) {
  const [kind, name] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  return `${kind.toLowerCase()} ${name}`;
}

export { short };
