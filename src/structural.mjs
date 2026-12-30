// Eigenstate — executable M5 structural gate (ARCHITECTURE-v1 §8 I4).
//
// I4's exit test: "on a declared workload, the search returns a structural
// realization that (a) beats every candidate the author wrote by hand on the
// declared objective, and (b) carries a witness that the differential suite
// validates. Falsifier: if this does not occur on three distinct workloads,
// demote representation evolution to a research note."
//
// This module is the judge for the three declared workloads:
//
//   1. `examples/structural_partition.es` — particle interaction, particle-wise
//      pairs → cell-partitioned traversal with box-distance skipping (2-D
//      geometric structure; the witness is a box-margin safety argument plus a
//      differential against the pair loop);
//   2. `examples/structural_index_lookup.es` — keyed lookup, linear scan →
//      hash-bucket index over a counting-sorted order array (access structure;
//      the witness is answer equality with the scan);
//   3. `examples/structural_truncation.es` — a decaying series, sum everything →
//      sum a prefix and stop (precision structure; the witness is an *analytic*
//      geometric tail bound plus the differential the bound predicts).
//
// Each workload declares its own space, its own two realizations and the two
// or three candidates an author writes by hand. In all three the structural
// *family* is declared by the author — what the search supplies is the member
// no author wrote (the tightest safe cell grid, the bucket count nobody picks,
// the first depth the tolerance permits). That is the honest description of
// what this gate establishes, and it is stated in the report rather than
// implied away.
//
// The judge does not trust any program's numbers. For each workload it
// re-implements the data set and *both* realizations in JavaScript, recomputes
// the whole table the space enumerates, runs the interpreter through the CLI
// (`solve --json`, the ground truth the parity probes use), runs the C backend
// on the same source and requires identical prints, winner and objective, and
// finally proves the witness *discriminates*: a declared textual mutation of
// the realization must make the winner's own evidence reject it, moving the
// search to a different (sound) member or leaving nothing admissible. A
// witness that passes the sound program and the unsound one is decoration.
//
// What this does not claim: integration into the promotion journal (recording a
// structural witness needs a second named verifier — the next slice), any
// wall-time result (every objective is counted work under an uncalibrated
// model), or that the search invents structural families.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const STRUCTURAL_GATE_FORMAT = 'structural-gate-v1';
export const EXIT_WORKLOADS_REQUIRED = 3;

const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
const within = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

/**
 * A dimension value as a number. Enum dimensions appear in the record as their
 * literal (`{"buckets": "b32"}`), int dimensions as numbers; the judge keys its
 * recomputed tables by the number either way.
 */
function dimensionValue(value, prefix) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return Number.NaN;
  const match = new RegExp(`^${prefix}(\\d+)$`).exec(value);
  return match ? Number(match[1]) : Number.NaN;
}

// ===========================================================================
// Workload 1 — particle interaction: particle-wise pairs vs cell partition.
// ===========================================================================

/** The declared particle set, mirrored from the program's `px`/`py`. */
export const PARTICLE_SET = Object.freeze({
  particles: 36,
  lattice: 6,
  extent_km: 6.0,
  jitter_km: 0.25,
  support_km: 2.0,
});

export const PARTICLE_TOLERANCE = 1e-9;

export function particleX(i) {
  return 0.5 + (i % 6) + 0.25 * Math.sin(2.399963 * i);
}

export function particleY(i) {
  return 0.5 + Math.floor(i / 6) + 0.25 * Math.cos(1.618034 * i);
}

/** Compactly supported bump: zero at and beyond `supportKm` (2 by default). */
export function kernelAt(r2, supportKm = 2.0) {
  const support2 = supportKm * supportKm;
  if (r2 >= support2) return 0.0;
  return Math.exp(-r2) - Math.exp(-support2);
}

export function pairEnergy(i, j, supportKm = 2.0) {
  const dx = particleX(i) - particleX(j);
  const dy = particleY(i) - particleY(j);
  return kernelAt(dx * dx + dy * dy, supportKm);
}

/** Realization A (hand-written): every pair, exactly once. */
export function referenceTotal({ supportKm = 2.0 } = {}) {
  let total = 0.0;
  for (let i = 0; i < 36; i += 1) {
    for (let j = i + 1; j < 36; j += 1) total += pairEnergy(i, j, supportKm);
  }
  return total;
}

export function boxDistance(ci, cj, cells, s) {
  const ax = (ci % cells) * s;
  const ay = Math.floor(ci / cells) * s;
  const bx = (cj % cells) * s;
  const by = Math.floor(cj / cells) * s;
  const dx = Math.max(0, Math.max(ax - (bx + s), bx - (ax + s)));
  const dy = Math.max(0, Math.max(ay - (by + s), by - (ay + s)));
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Realization B (the structural candidate): bin the particles into a
 * `cells × cells` grid with a counting sort, then walk the upper triangle of
 * cell pairs, testing each pair's boxes and either evaluating the cross pairs
 * or skipping the pair entirely. Work is counted the way the program counts
 * it: one unit per binning, one per kernel evaluation, one per cell-pair test.
 */
export function traverseJs(cells, { thresholdKm = 2.0, supportKm = 2.0 } = {}) {
  const s = 6.0 / cells;
  const nc = cells * cells;
  const cellOf = new Array(36).fill(0);
  const count = new Array(nc).fill(0);
  let work = 0;
  for (let i = 0; i < 36; i += 1) {
    const gx = Math.floor(particleX(i) / s);
    const gy = Math.floor(particleY(i) / s);
    cellOf[i] = gy * cells + gx;
    count[cellOf[i]] += 1;
    work += 1;
  }
  const start = new Array(nc + 1).fill(0);
  for (let c = 0; c < nc; c += 1) start[c + 1] = start[c] + count[c];
  const cursor = start.slice(0, nc);
  const order = new Array(36).fill(-1);
  for (let i = 0; i < 36; i += 1) {
    order[cursor[cellOf[i]]] = i;
    cursor[cellOf[i]] += 1;
  }
  let total = 0.0;
  let margin = 99.0;
  let skipped = 0;
  const skippedPairs = [];
  for (let ci = 0; ci < nc; ci += 1) {
    for (let a = start[ci]; a < start[ci + 1]; a += 1) {
      for (let b = a + 1; b < start[ci + 1]; b += 1) {
        total += pairEnergy(order[a], order[b], supportKm);
        work += 1;
      }
    }
    for (let cj = ci + 1; cj < nc; cj += 1) {
      work += 1;
      const d = boxDistance(ci, cj, cells, s);
      if (d < thresholdKm) {
        for (let a2 = start[ci]; a2 < start[ci + 1]; a2 += 1) {
          for (let b2 = start[cj]; b2 < start[cj + 1]; b2 += 1) {
            total += pairEnergy(order[a2], order[b2], supportKm);
            work += 1;
          }
        }
      } else {
        skipped += 1;
        margin = Math.min(margin, d / supportKm);
        // What this skip would have contributed had it been evaluated: the
        // witness's per-probe error, not a claim about it.
        let contribution = 0.0;
        for (let a3 = start[ci]; a3 < start[ci + 1]; a3 += 1) {
          for (let b3 = start[cj]; b3 < start[cj + 1]; b3 += 1) {
            contribution += pairEnergy(order[a3], order[b3], supportKm);
          }
        }
        skippedPairs.push({ ci, cj, distance_km: d, contribution });
      }
    }
  }
  return { cells, work, total, margin, skipped, skippedPairs };
}

/** The work table the declared space enumerates (`cells: int in [1, 6]`). */
export function workTable(options = {}) {
  const rows = [];
  for (let cells = 1; cells <= 6; cells += 1) rows.push(traverseJs(cells, options));
  return rows;
}

// ===========================================================================
// Workload 2 — keyed lookup: linear scan vs hash-bucket index.
// ===========================================================================

export const INDEX_ENTRIES = 64;
export const INDEX_QUERIES = 64;
/** The bucket counts the declared space offers (`buckets: enum { … }`). */
export const INDEX_BUCKETS = Object.freeze([8, 12, 16, 24, 32, 48, 64]);

const indexKey = (i) => (i * 37) % 64;
const indexValue = (i) => (i * 11) % 64;
const indexQuery = (k) => (k * 29) % 64;

/** Realization A: scan the table from the front, stop at the first match. */
export function scanLookupJs() {
  let work = 0;
  let found = 0;
  let checksum = 0;
  const perQuery = [];
  for (let k = 0; k < INDEX_QUERIES; k += 1) {
    const q = indexQuery(k);
    let done = false;
    let hit = 0;
    for (let i = 0; i < INDEX_ENTRIES && !done; i += 1) {
      work += 1;
      if (indexKey(i) === q) {
        checksum += indexValue(i);
        hit = indexValue(i);
        found += 1;
        done = true;
      }
    }
    perQuery.push({ query: q, hit });
  }
  return { work, found, checksum, perQuery };
}

/** Realization B: counting-sort index by `key % buckets`, then scan one bucket. */
export function indexedLookupJs(buckets) {
  const count = new Array(64).fill(0);
  let work = 0;
  for (let b = 0; b < buckets; b += 1) {
    count[b] = 0;
    work += 1;
  }
  for (let i = 0; i < INDEX_ENTRIES; i += 1) {
    count[indexKey(i) % buckets] += 1;
    work += 1;
  }
  const start = new Array(65).fill(0);
  const cursor = new Array(64).fill(0);
  let acc = 0;
  for (let b = 0; b < buckets; b += 1) {
    start[b] = acc;
    cursor[b] = acc;
    acc += count[b];
    work += 1;
  }
  start[buckets] = acc;
  const order = new Array(64).fill(0);
  for (let i = 0; i < INDEX_ENTRIES; i += 1) {
    order[cursor[indexKey(i) % buckets]] = i;
    cursor[indexKey(i) % buckets] += 1;
    work += 1;
  }
  let found = 0;
  let checksum = 0;
  const perQuery = [];
  for (let k = 0; k < INDEX_QUERIES; k += 1) {
    const q = indexQuery(k);
    const bq = q % buckets;
    work += 1;
    let done = false;
    let hit = 0;
    for (let j = start[bq]; j < start[bq + 1] && !done; j += 1) {
      work += 1;
      if (indexKey(order[j]) === q) {
        checksum += indexValue(order[j]);
        hit = indexValue(order[j]);
        found += 1;
        done = true;
      }
    }
    perQuery.push({ query: q, hit });
  }
  return { buckets, work, found, checksum, perQuery };
}

/** Work table for the declared bucket counts, plus the scan's own row. */
export function indexWorkTable() {
  const scan = scanLookupJs();
  return { scan, rows: INDEX_BUCKETS.map((buckets) => indexedLookupJs(buckets)) };
}

// ===========================================================================
// Workload 3 — decaying series: sum everything vs sum a prefix.
// ===========================================================================

export const SERIES_TERMS = 64;
/** The depths the declared space offers (`depth: enum { … }`). */
export const SERIES_DEPTHS = Object.freeze([4, 8, 12, 16, 18, 20, 24, 32, 64]);
export const SERIES_TOLERANCE = 1e-5;

const seriesTerm = (i) => 2 ** -i;

export function fullSumJs() {
  let sum = 0.0;
  let work = 0;
  for (let i = 0; i < SERIES_TERMS; i += 1) {
    sum += seriesTerm(i);
    work += 1;
  }
  return { work, sum, tail_bound: 0.0 };
}

export function prefixSumJs(depth) {
  let sum = 0.0;
  let work = 0;
  for (let i = 0; i < depth; i += 1) {
    sum += seriesTerm(i);
    work += 1;
  }
  const tail_bound = 2.0 * seriesTerm(depth); // sum_{i>=depth} 2^-i = 2^(1-depth)
  work += 1; // evaluating the bound is work the realization really does
  return { depth, work, sum, tail_bound };
}

export function seriesWorkTable() {
  return { full: fullSumJs(), rows: SERIES_DEPTHS.map((depth) => prefixSumJs(depth)) };
}

// ===========================================================================
// Shared plumbing: run a program, split its output, run it through C.
// ===========================================================================

/**
 * Split a program's stdout into its printed numbers and its search record.
 * The interpreter (`solve --json`) writes the prints, then a pretty-printed
 * JSON *array* of records; an emitted binary writes the prints, then one
 * compact JSON record, then the `{"memo":...}` line. Both shapes are read
 * here, so the gate compares like with like.
 */
export function splitSolveOutput(stdout) {
  const lines = stdout.split('\n');
  const printsOf = (start) => lines.slice(0, start)
    .map((line) => line.trim())
    .filter((line) => NUMBER.test(line))
    .map(Number);
  for (let start = 0; start < lines.length; start += 1) {
    const head = lines[start].trimStart()[0];
    if (head !== '[' && head !== '{') continue;
    if (head === '[') {
      try {
        return { prints: printsOf(start), records: JSON.parse(lines.slice(start).join('\n')), text: stdout };
      } catch {
        continue;
      }
    }
    for (const line of lines.slice(start)) {
      if (line.trimStart()[0] !== '{') continue;
      try {
        const value = JSON.parse(line);
        if (!value || typeof value !== 'object' || 'memo' in value) continue;
        return { prints: printsOf(lines.indexOf(line)), records: [value], text: stdout };
      } catch {
        break;
      }
    }
  }
  return { prints: [], records: null, text: stdout };
}

function runCli(args, cwd) {
  const result = spawnSync(process.execPath, [join(cwd, 'bin', 'eigenstate.mjs'), ...args], {
    cwd, encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    text: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function solveRecord(stdout, label) {
  const { prints, records } = splitSolveOutput(stdout);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`structural gate: ${label} produced no search record (${stdout.split('\n')[0]})`);
  }
  const record = records[0];
  const winner = (record.eigenstates || [])[0];
  return {
    prints,
    record,
    winner: winner
      ? {
        config: winner.config,
        objective: typeof winner.objective === 'number'
          ? winner.objective
          : (winner.objectives ? Object.values(winner.objectives)[0] : undefined),
        constraintResults: winner.constraint_results ?? winner.evidence?.constraint_results ?? [],
      }
      : null,
  };
}

const constraintSatisfied = (winner, name) => Boolean(
  (winner?.constraintResults || []).find((entry) => entry.constraint === name)?.allSatisfied);

/** Compile with the C backend, run the binary, and parse its output. */
function runThroughC(sourcePath, cwd, workDir, label) {
  const binary = join(workDir, `${label}.bin`);
  const compile = runCli(['compile', '--backend', 'c', sourcePath, '--out', binary], cwd);
  if (compile.status !== 0) {
    return { ok: false, reason: compile.text.trim().split('\n').slice(-1)[0] };
  }
  const result = spawnSync(binary, [], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return { ok: false, reason: `binary exited ${result.status}` };
  return { ok: true, ...solveRecord(result.stdout ?? '', `C ${label}`) };
}

// ===========================================================================
// The three declared workloads.
// ===========================================================================

const particleWorkload = {
  id: 'particle-partition',
  file: 'examples/structural_partition.es',
  structure: 'particle-wise pairs → cell-partitioned traversal (2-D box-distance skipping)',
  watchword: 'the tightest safe cell grid',
  handwritten: Object.freeze([
    { name: 'particle_wise', cells: 1, note: 'the reference loop: evaluate every pair' },
    { name: 'block_2x2', cells: 2, note: 'block a 6x6 lattice into a 2x2 grid of cells' },
  ]),

  judge({ prints, winner }) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    const table = workTable();
    const byCells = new Map(table.map((row) => [row.cells, row]));
    const reference = referenceTotal();
    const winnerCells = winner?.config?.cells;
    const winnerRow = byCells.get(winnerCells);

    add('record_names_a_partitioned_realization', Number.isInteger(winnerCells) && winnerCells >= 2,
      `winner is {cells: ${winnerCells}} — a cell grid, not the pair loop`);
    add('record_objective_matches_recomputation', winner?.objective === winnerRow?.work,
      `record objective ${winner?.objective} == recomputed work ${winnerRow?.work}`);
    add('program_work_counts_match_recomputation',
      table.every((row, index) => prints[index] === row.work),
      `prints ${JSON.stringify(prints.slice(0, 6))} vs ${JSON.stringify(table.map((r) => r.work))}`);
    add('program_reference_sum_matches_recomputation', within(prints[6], reference, 1e-9),
      `program ${prints[6]} vs independent ${reference}`);
    add('program_partitioned_sum_matches_recomputation',
      within(prints[7], byCells.get(3).total, 1e-9),
      `program ${prints[7]} vs independent ${byCells.get(3).total}`);

    const measuredError = Math.abs(winnerRow.total - reference);
    add('witness_differential_within_tolerance', measuredError <= PARTICLE_TOLERANCE,
      `|partitioned − reference| = ${measuredError.toExponential(3)} <= ${PARTICLE_TOLERANCE}`);
    add('witness_exact_constraint_holds', constraintSatisfied(winner, 'exact'),
      'the program’s `exact` constraint is satisfied at the winner');
    add('witness_margin_at_least_one', winnerRow.margin >= 1.0 && constraintSatisfied(winner, 'safe'),
      `tightest skipped box pair sits at ${winnerRow.margin}× the support (>= 1 required)`);

    const bestHandwritten = Math.min(...particleWorkload.handwritten.map((c) => byCells.get(c.cells).work));
    add('beats_every_handwritten_candidate', winnerRow.work < bestHandwritten,
      `${winnerRow.work} < ${bestHandwritten} (${((1 - winnerRow.work / bestHandwritten) * 100).toFixed(1)}% less work)`);
    add('winner_is_not_a_handwritten_candidate',
      !particleWorkload.handwritten.some((c) => c.cells === winnerCells),
      `{cells: ${winnerCells}} is outside ${JSON.stringify(particleWorkload.handwritten.map((c) => c.cells))}`);

    return { checks, metrics: { reference_total: reference, measured_error: measuredError, winner_cells: winnerCells } };
  },

  // Widen the kernel's support past the box cutoff: the 3x3 realization's skip
  // rule stops being sound, so `exact` must refuse it and the search must move.
  mutation: {
    label: 'kernel support widened from r = 2 to r = 3 with the box cutoff untouched',
    edits: [
      ['if r2 >= 4.0 {', 'if r2 >= 9.0 {'],
      ['return exp(0.0 - r2) - exp(0.0 - 4.0)', 'return exp(0.0 - r2) - exp(0.0 - 9.0)'],
    ],
    expect({ before, after }) {
      const beforeCells = before.winner?.config?.cells;
      const afterCells = after.winner?.config?.cells;
      const widenedError = Math.abs(traverseJs(beforeCells, { supportKm: 3.0 }).total
        - referenceTotal({ supportKm: 3.0 }));
      return {
        ok: widenedError > PARTICLE_TOLERANCE && afterCells !== beforeCells
          && after.record.admissible < before.record.admissible,
        detail: `the winning {cells: ${beforeCells}} realization's differential grows to `
          + `${widenedError.toExponential(3)}, so \`exact\` refuses it; the winner moves to `
          + `{cells: ${afterCells}} and admissible falls ${before.record.admissible} → ${after.record.admissible}`,
      };
    },
  },
};

const indexWorkload = {
  id: 'index-lookup',
  file: 'examples/structural_index_lookup.es',
  structure: 'linear scan → hash-bucket index (counting sort by key % buckets)',
  watchword: 'the bucket count nobody picks',
  handwritten: Object.freeze([
    { name: 'linear_scan', buckets: null, note: 'the reference: scan the table for every query' },
    { name: 'byte_table', buckets: 8, note: 'a byte-sized bucket table — the obvious first guess' },
    { name: 'perfect_hash', buckets: 64, note: 'one bucket per entry — the obvious last guess' },
  ]),

  judge({ prints, winner }) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    const { scan, rows } = indexWorkTable();
    const byBuckets = new Map(rows.map((row) => [row.buckets, row]));
    const winnerBuckets = dimensionValue(winner?.config?.buckets, 'b');
    const winnerRow = byBuckets.get(winnerBuckets);

    add('record_names_a_partitioned_realization', Number.isInteger(winnerBuckets) && winnerBuckets > 1,
      `winner is {buckets: b${winnerBuckets}} — an index, not the scan`);
    add('record_objective_matches_recomputation', winner?.objective === winnerRow?.work,
      `record objective ${winner?.objective} == recomputed work ${winnerRow?.work}`);

    const printedTable = [scan.work, ...INDEX_BUCKETS.map((b) => byBuckets.get(b).work)];
    add('program_work_counts_match_recomputation',
      printedTable.every((value, index) => prints[index] === value),
      `prints ${JSON.stringify(prints.slice(0, 8))} vs ${JSON.stringify(printedTable)}`);

    const sameAnswers = winnerRow.found === scan.found && winnerRow.checksum === scan.checksum;
    add('witness_answers_match_the_reference', sameAnswers && constraintSatisfied(winner, 'exact')
      && constraintSatisfied(winner, 'complete'),
      `index returns found=${winnerRow.found} checksum=${winnerRow.checksum}; the scan returns `
      + `found=${scan.found} checksum=${scan.checksum} — for all ${INDEX_QUERIES} queries`);
    add('program_reference_answers_match_recomputation',
      prints[8] === scan.checksum && prints[9] === scan.found,
      `program prints checksum/found ${prints[8]}/${prints[9]} vs independent ${scan.checksum}/${scan.found}`);

    const handwrittenWork = indexWorkload.handwritten
      .map((c) => (c.buckets === null ? scan.work : byBuckets.get(c.buckets).work));
    const bestHandwritten = Math.min(...handwrittenWork);
    add('beats_every_handwritten_candidate', winnerRow.work < bestHandwritten,
      `${winnerRow.work} < ${bestHandwritten} (${((1 - winnerRow.work / bestHandwritten) * 100).toFixed(1)}% less work)`);
    add('winner_is_not_a_handwritten_candidate',
      !indexWorkload.handwritten.some((c) => c.buckets === winnerBuckets),
      `{buckets: b${winnerBuckets}} is outside the author's candidates `
      + JSON.stringify(indexWorkload.handwritten.map((c) => c.name)));
    add('structural_win_over_the_scan', winnerRow.work * 3 < scan.work,
      `${winnerRow.work} work vs the scan's ${scan.work} (${(scan.work / winnerRow.work).toFixed(1)}× less)`);

    return {
      checks,
      metrics: { scan_work: scan.work, winner_buckets: winnerBuckets, winner_work: winnerRow.work },
    };
  },

  // Examine only the first entry of each bucket: coarse buckets start missing
  // keys, and only the perfect hash survives — the search must retreat to it.
  mutation: {
    label: 'bucket scan truncated to its first entry',
    edits: [['while j < start[bq + 1] {', 'while j < start[bq] + 1 {']],
    expect({ before, after }) {
      const beforeBuckets = dimensionValue(before.winner?.config?.buckets, 'b');
      const afterBuckets = dimensionValue(after.winner?.config?.buckets, 'b');
      return {
        ok: afterBuckets !== beforeBuckets && afterBuckets === 64
          && after.record.admissible < before.record.admissible,
        detail: `with one entry examined per bucket, admissible falls `
          + `${before.record.admissible} → ${after.record.admissible} and the winner moves `
          + `b${beforeBuckets} → b${afterBuckets} (only singleton buckets stay exact)`,
      };
    },
  },
};

const truncationWorkload = {
  id: 'series-truncation',
  file: 'examples/structural_truncation.es',
  structure: 'sum every term → sum a prefix and stop (precision-driven truncation)',
  watchword: 'the first depth the tolerance permits',
  handwritten: Object.freeze([
    { name: 'round_sixteen', depth: 16, note: 'a round prefix — one term short of what the tolerance needs' },
    { name: 'sum_everything', depth: 64, note: 'the full series: always sound, always wasteful' },
  ]),

  judge({ prints, winner }) {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    const { full, rows } = seriesWorkTable();
    const byDepth = new Map(rows.map((row) => [row.depth, row]));
    const winnerDepth = dimensionValue(winner?.config?.depth, 'd');
    const winnerRow = byDepth.get(winnerDepth);
    const d16 = byDepth.get(16);
    const d64 = byDepth.get(64);

    add('record_names_a_truncated_realization',
      Number.isInteger(winnerDepth) && winnerDepth < SERIES_TERMS,
      `winner is {depth: d${winnerDepth}} — a prefix, not the full series`);
    add('record_objective_matches_recomputation', winner?.objective === winnerRow?.work,
      `record objective ${winner?.objective} == recomputed work ${winnerRow?.work}`);

    const expected = [full.work, d16.work, d16.tail_bound, d64.work, d64.tail_bound,
      full.sum, d16.sum, SERIES_TOLERANCE];
    add('program_numbers_match_recomputation',
      expected.every((value, index) => within(prints[index], value, 1e-12)),
      `prints ${JSON.stringify(prints.slice(0, 8))} vs ${JSON.stringify(expected)}`);

    const measuredError = Math.abs(winnerRow.sum - full.sum);
    add('witness_tail_bound_within_tolerance',
      winnerRow.tail_bound <= SERIES_TOLERANCE && constraintSatisfied(winner, 'bounded'),
      `analytic tail bound ${winnerRow.tail_bound.toExponential(3)} <= ${SERIES_TOLERANCE}`);
    add('witness_bound_covers_the_differential',
      measuredError <= winnerRow.tail_bound && measuredError <= SERIES_TOLERANCE
      && constraintSatisfied(winner, 'exact'),
      `|prefix − full| = ${measuredError.toExponential(3)} <= the analytic bound `
      + `${winnerRow.tail_bound.toExponential(3)} (the argument is not looser than the truth, and it holds)`);

    const authorSound = truncationWorkload.handwritten
      .filter((c) => byDepth.get(c.depth).tail_bound <= SERIES_TOLERANCE);
    add('author_round_prefix_is_refused', d16.tail_bound > SERIES_TOLERANCE,
      `d16's tail bound ${d16.tail_bound.toExponential(3)} exceeds the tolerance, so the search refuses it `
      + 'instead of quietly summing too little');
    add('beats_every_admissible_handwritten_candidate',
      authorSound.every((c) => winnerRow.work < byDepth.get(c.depth).work),
      `winner work ${winnerRow.work} < ${JSON.stringify(authorSound.map((c) => byDepth.get(c.depth).work))}`);
    add('winner_is_not_a_handwritten_candidate',
      !truncationWorkload.handwritten.some((c) => c.depth === winnerDepth),
      `{depth: d${winnerDepth}} is outside ${JSON.stringify(truncationWorkload.handwritten.map((c) => c.depth))}`);

    return {
      checks,
      metrics: { full_work: full.work, winner_depth: winnerDepth, measured_error: measuredError },
    };
  },

  // Tighten the declared tolerance by four orders of magnitude: the witness must
  // move the winner to the next depth the argument permits.
  mutation: {
    label: 'declared tolerance tightened from 1e-5 to 1e-9',
    edits: [['return 0.00001', 'return 0.000000001']],
    expect({ before, after }) {
      const beforeDepth = dimensionValue(before.winner?.config?.depth, 'd');
      const afterDepth = dimensionValue(after.winner?.config?.depth, 'd');
      return {
        ok: afterDepth !== beforeDepth && afterDepth > beforeDepth
          && after.record.admissible < before.record.admissible,
        detail: `the tolerance now admits fewer prefixes (admissible `
          + `${before.record.admissible} → ${after.record.admissible}) and the winner moves `
          + `d${beforeDepth} → d${afterDepth} — the witness tracks the standard it is held to`,
      };
    },
  },
};

export const WORKLOADS = Object.freeze([particleWorkload, indexWorkload, truncationWorkload]);

// ===========================================================================
// The gate.
// ===========================================================================

function judgeWorkload(workload, { cwd, workDir }) {
  const path = resolve(cwd, workload.file);
  const source = readFileSync(path, 'utf8');
  const before = solveRecord(runCli(['solve', '--json', path], cwd).stdout, workload.id);
  const judged = workload.judge({ prints: before.prints, winner: before.winner, record: before.record });
  const checks = [...judged.checks];

  // The C backend must return the same realization, objective and prints.
  const c = runThroughC(path, cwd, workDir, workload.id);
  if (!c.ok) {
    checks.push({ name: 'c_parity', ok: false, detail: `C backend: ${c.reason}` });
  } else {
    const sameObjective = c.winner?.objective === before.winner?.objective;
    const sameConfig = JSON.stringify(c.winner?.config) === JSON.stringify(before.winner?.config);
    const samePrints = c.prints.length === before.prints.length
      && c.prints.every((value, index) => within(value, before.prints[index], 1e-12));
    checks.push({
      name: 'c_parity',
      ok: sameObjective && sameConfig && samePrints,
      detail: `C ${JSON.stringify(c.winner?.config)} objective ${c.winner?.objective} vs interpreter `
        + `${JSON.stringify(before.winner?.config)} objective ${before.winner?.objective}; `
        + `prints ${samePrints ? 'identical' : 'differ'}`,
    });
  }

  // And the witness must discriminate: the declared mutation has to make the
  // winner's own evidence reject it.
  const missing = workload.mutation.edits.filter(([from]) => !source.includes(from));
  if (missing.length > 0) {
    checks.push({
      name: 'witness_discriminates', ok: false,
      detail: `workload lost the mutation anchor(s) ${JSON.stringify(missing.map((m) => m[0]))}`,
    });
  } else {
    let mutated = source;
    for (const [from, to] of workload.mutation.edits) mutated = mutated.replace(from, to);
    const mutatedPath = join(workDir, `${workload.id}_mutated.es`);
    writeFileSync(mutatedPath, mutated);
    const after = solveRecord(runCli(['solve', '--json', mutatedPath], cwd).stdout, `${workload.id} mutated`);
    const verdict = workload.mutation.expect({ before, after });
    checks.push({
      name: 'witness_discriminates',
      ok: verdict.ok,
      detail: `${workload.mutation.label}: ${verdict.detail}`,
    });
  }

  return {
    id: workload.id,
    file: workload.file,
    structure: workload.structure,
    watchword: workload.watchword,
    handwritten: workload.handwritten,
    winner: before.winner
      ? { config: before.winner.config, objective: before.winner.objective }
      : null,
    admissible: before.record.admissible,
    total: before.record.total,
    metrics: judged.metrics,
    checks,
    passed: checks.every((entry) => entry.ok),
  };
}

/**
 * Judge the declared structural workloads (all three by default). Fails
 * closed: a workload the judge cannot run comes back as a failing record,
 * never as an exception and never as a pass.
 */
export function runStructuralGate(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const selected = options.only
    ? WORKLOADS.filter((w) => [options.only].flat().includes(w.id))
    : WORKLOADS;
  const workDir = mkdtempSync(join(tmpdir(), 'es-structural-'));
  const reports = [];
  try {
    for (const workload of selected) {
      try {
        reports.push(judgeWorkload(workload, { cwd, workDir }));
      } catch (error) {
        reports.push({
          id: workload.id, file: workload.file, structure: workload.structure,
          checks: [{ name: 'gate_ran', ok: false, detail: error.message }], passed: false,
        });
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const passed = reports.filter((report) => report.passed).length;
  return {
    format: STRUCTURAL_GATE_FORMAT,
    measured_at: new Date().toISOString().slice(0, 10),
    workloads: reports,
    exit_test: {
      required: EXIT_WORKLOADS_REQUIRED,
      declared: WORKLOADS.length,
      judged: reports.length,
      passed,
      structural_realizations_found: reports.filter((report) => report.winner).length,
      exit_test_met: reports.length >= EXIT_WORKLOADS_REQUIRED && passed === reports.length,
    },
    claims: {
      what_this_establishes:
        'on each declared workload the search returns a member of an author-declared structural '
        + 'family that beats every hand-written member on counted work, carrying a witness that '
        + 'rejects an unsound mutation of the same realization',
      what_this_does_not_establish:
        'that the search invents structural families; any wall-time result (objectives are counted '
        + 'work under uncalibrated models); promotion-journal integration for a structural witness '
        + '(needs a second named verifier)',
    },
  };
}

/** Human-readable verdict, one block per workload plus the exit-test line. */
export function formatStructuralGate(report) {
  const lines = [];
  for (const workload of report.workloads) {
    lines.push(`${workload.id} — ${workload.file} — ${workload.passed ? 'PASS' : 'FAIL'}`);
    lines.push(`  structure: ${workload.structure}`);
    if (workload.winner) {
      lines.push(`  winner: ${JSON.stringify(workload.winner.config)} objective ${workload.winner.objective}`
        + ` (admissible ${workload.admissible} of ${workload.total})`);
    }
    for (const entry of workload.checks) {
      lines.push(`  [${entry.ok ? 'ok' : 'FAIL'}] ${entry.name}: ${entry.detail}`);
    }
  }
  const exit = report.exit_test;
  lines.push(`exit test (I4): ${exit.passed} of ${exit.required} required workloads pass`
    + ` (${exit.judged} judged) — ${exit.exit_test_met ? 'MET' : 'NOT MET'}`);
  if (!exit.exit_test_met && exit.judged < exit.required) {
    lines.push(`  judged ${exit.judged} of ${exit.required} required workloads; the gate stays shut`);
  }
  return lines.join('\n');
}
