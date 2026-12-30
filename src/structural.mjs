// Eigenstate — executable M5 structural gate (ARCHITECTURE-v1 §8 I4).
//
// I4's exit test has three parts, and only the third was missing an
// executable judge: "on a declared workload, the search returns a structural
// realization that (a) beats every candidate the author wrote by hand on the
// declared objective, and (b) carries a witness that the differential suite
// validates."
//
// This module is that judge for the first structural workload
// (`examples/structural_partition.es`): particle-wise interaction summation
// versus a cell-partitioned traversal of the same particle set. It does not
// trust the program's own numbers. It
//
//   1. re-implements the particle set, the compactly supported kernel and
//      both realizations in JavaScript (below) and recomputes the work table,
//      so every number the program prints — work per cell grid, the
//      reference sum, the partitioned sum, the exercised margin — is checked
//      against an implementation that is not the one being judged;
//   2. runs the interpreter through the CLI (`solve --json`, the ground truth
//      the other parity probes use) and reads the returned configuration and
//      objective from the search record, then checks the record against the
//      recomputation;
//   3. repeats the run through the C backend and requires identical prints,
//      identical winner and identical objective (the two-lowering claim);
//   4. checks the witness *discriminates*: the same program with the box
//      threshold moved inside the kernel's support — one textual
//      substitution — must lose its partitioned realizations to the `exact`
//      constraint. A witness that passes the sound program and also passes
//      the unsound one is not a witness;
//   5. reports whether the winner beats every hand-written candidate on the
//      declared objective and is not itself one of them.
//
// What this does not claim: that the M5 exit gate is met (it asks for three
// workloads; this is one, and the remaining two are named in docs/ROADMAP.md),
// or that any of this is integrated into the promotion journal — recording a
// structural candidate there needs a second named witness verifier, which is
// the next slice. The hidden assumption this gate *does* expose: the skip
// rule is sound because the box distance lower-bounds every particle distance
// across two cells, so a conservative threshold makes the traversal exact.
// The differential check is what would catch a mistake in that reasoning.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const STRUCTURAL_GATE_FORMAT = 'structural-gate-v1';

/** The declared particle set, mirrored from the program's `px`/`py`. */
export const PARTICLE_SET = Object.freeze({
  particles: 36,
  lattice: 6,
  extent_km: 6.0,
  jitter_km: 0.25,
  support_km: 2.0,
});

export const DECLARED_TOLERANCE = 1e-9;

/**
 * The realizations an author writes by hand for this workload: the reference
 * loop (every pair) and the obvious blocking of a 6×6 lattice into a 2×2 grid
 * of cells. The third candidate — the one the search returns — is neither.
 */
export const HANDWRITTEN_CANDIDATES = Object.freeze([
  { name: 'particle_wise', cells: 1, note: 'the reference loop: evaluate every pair' },
  { name: 'block_2x2', cells: 2, note: 'block a 6x6 lattice into a 2x2 grid of cells' },
]);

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
 * `thresholdKm` is the box-test threshold; at the kernel's support the
 * traversal is exact, below it the skip discards contributing pairs.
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
      }
    }
  }
  return { cells, work, total, margin, skipped };
}

/** The work table the declared space enumerates (`cells: int in [1, 6]`). */
export function workTable(options = {}) {
  const rows = [];
  for (let cells = 1; cells <= 6; cells += 1) rows.push(traverseJs(cells, options));
  return rows;
}

const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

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
    const tail = lines.slice(start).join('\n');
    if (head === '[') {
      try {
        return { prints: printsOf(start), records: JSON.parse(tail), text: stdout };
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

function solveRecord(run, label) {
  const { prints, records } = splitSolveOutput(run.stdout);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`structural gate: ${label} produced no search record (${run.text.split('\n')[0]})`);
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

/** Compile with the C backend and run the binary; returns its prints + record. */
function runC(sourcePath, cwd, workDir) {
  const binary = join(workDir, 'workload.bin');
  const compile = runCli(['compile', '--backend', 'c', sourcePath, '--out', binary], cwd);
  if (compile.status !== 0) {
    return { ok: false, reason: compile.text.trim().split('\n').slice(-1)[0] };
  }
  const result = spawnSync(binary, [], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return { ok: false, reason: `binary exited ${result.status}` };
  const parsed = solveRecord({ stdout: result.stdout ?? '', text: result.stdout ?? '' }, 'C binary');
  return { ok: true, ...parsed };
}

const within = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

function constraintSatisfied(winner, name) {
  const found = (winner.constraintResults || []).find((entry) => entry.constraint === name);
  return Boolean(found && found.allSatisfied);
}

/**
 * Judge one workload. Returns a `structural-gate-v1` record; `passed` is true
 * only when every check holds. Fails closed: a workload the judge cannot run
 * (or cannot parse) comes back as a failing record, never as an exception and
 * never as a pass.
 */
export function runStructuralGate(options = {}) {
  try {
    return judgeWorkload(options);
  } catch (error) {
    return {
      format: STRUCTURAL_GATE_FORMAT,
      workload: options.workload ?? 'examples/structural_partition.es',
      measured_at: new Date().toISOString().slice(0, 10),
      particle_set: PARTICLE_SET,
      tolerance: DECLARED_TOLERANCE,
      reference_total: null,
      work_table: [],
      handwritten_candidates: HANDWRITTEN_CANDIDATES,
      checks: [{ name: 'gate_ran', ok: false, detail: error.message }],
      passed: false,
    };
  }
}

function judgeWorkload(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const workload = resolve(cwd, options.workload ?? 'examples/structural_partition.es');
  const source = readFileSync(workload, 'utf8');
  const workDir = mkdtempSync(join(tmpdir(), 'es-structural-'));
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  const table = workTable();
  const byCells = new Map(table.map((row) => [row.cells, row]));
  const reference = referenceTotal();

  try {
    // --- interpreter (ground truth) ---
    const interpRun = runCli(['solve', '--json', workload], cwd);
    const interp = solveRecord(interpRun, 'interpreter');
    const winnerCells = interp.winner?.config?.cells;
    const winnerObjective = interp.winner?.objective;

    check('record_names_a_partitioned_realization', Number.isInteger(winnerCells) && winnerCells >= 2,
      `winner is {cells: ${winnerCells}} — a cell grid, not the pair loop`);
    check('record_objective_matches_recomputation',
      winnerObjective === byCells.get(winnerCells)?.work,
      `record objective ${winnerObjective} == recomputed work ${byCells.get(winnerCells)?.work}`);

    // program prints: work for cells 1..6, reference sum, cells-3 total, margin
    const route = table.map((row) => row.work);
    check('program_work_counts_match_recomputation',
      route.every((value, index) => interp.prints[index] === value),
      `prints ${JSON.stringify(interp.prints.slice(0, 6))} vs ${JSON.stringify(route)}`);
    check('program_reference_sum_matches_recomputation',
      within(interp.prints[6], reference, 1e-9),
      `program ${interp.prints[6]} vs independent ${reference}`);
    check('program_partitioned_sum_matches_recomputation',
      within(interp.prints[7], byCells.get(3).total, 1e-9),
      `program ${interp.prints[7]} vs independent ${byCells.get(3).total}`);

    // --- witness: exactness and the exercised margin ---
    const winnerRow = byCells.get(winnerCells);
    const measuredError = Math.abs(winnerRow.total - reference);
    check('witness_differential_within_tolerance', measuredError <= DECLARED_TOLERANCE,
      `|partitioned − reference| = ${measuredError.toExponential(3)} <= ${DECLARED_TOLERANCE}`);
    check('witness_exact_constraint_holds', constraintSatisfied(interp.winner, 'exact'),
      'the program’s `exact` constraint is satisfied at the winner');
    check('witness_margin_at_least_one', winnerRow.margin >= 1.0 && constraintSatisfied(interp.winner, 'safe'),
      `tightest skipped box pair sits at ${winnerRow.margin}× the support (>= 1 required)`);

    // --- beats every hand-written candidate, and is not one of them ---
    const bestHandwritten = Math.min(...HANDWRITTEN_CANDIDATES.map((c) => byCells.get(c.cells).work));
    const reduction = 1 - winnerObjective / bestHandwritten;
    check('beats_every_handwritten_candidate', winnerObjective < bestHandwritten,
      `${winnerObjective} < ${bestHandwritten} (${(reduction * 100).toFixed(1)}% less work)`);
    check('winner_is_not_a_handwritten_candidate',
      !HANDWRITTEN_CANDIDATES.some((c) => c.cells === winnerCells),
      `{cells: ${winnerCells}} is outside ${JSON.stringify(HANDWRITTEN_CANDIDATES.map((c) => c.cells))}`);

    // --- the same program through the C backend ---
    const c = runC(workload, cwd, workDir);
    if (!c.ok) {
      check('c_parity', false, `C backend: ${c.reason}`);
    } else {
      const sameObjective = c.winner?.objective === winnerObjective;
      const sameConfig = JSON.stringify(c.winner?.config) === JSON.stringify(interp.winner?.config);
      const samePrints = c.prints.length === interp.prints.length
        && c.prints.every((value, index) => within(value, interp.prints[index], 1e-12));
      check('c_parity', sameObjective && sameConfig && samePrints,
        `C {cells: ${c.winner?.config?.cells}} objective ${c.winner?.objective} vs interpreter `
        + `{cells: ${winnerCells}} objective ${winnerObjective}; prints ${samePrints ? 'identical' : 'differ'}`);
    }

    // --- the witness must discriminate: widen the kernel, lose the partition ---
    // The winning 3x3 realization skips every cell pair exactly one cell apart,
    // so its soundness rests on nothing contributing beyond r = 2. Widening the
    // kernel's support to 3 — two textual substitutions, nothing else — must
    // make every skipping realization fail `exact`. A witness that passed both
    // the sound and the unsound program would be decoration.
    const widened = [
      ['if r2 >= 4.0 {', 'if r2 >= 9.0 {'],
      ['return exp(0.0 - r2) - exp(0.0 - 4.0)', 'return exp(0.0 - r2) - exp(0.0 - 9.0)'],
    ];
    const missing = widened.filter(([from]) => !source.includes(from));
    if (missing.length > 0) {
      check('witness_discriminates', false,
        `workload lost the kernel anchor(s) ${JSON.stringify(missing.map((m) => m[0]))}`);
    } else {
      let mutatedSource = source;
      for (const [from, to] of widened) mutatedSource = mutatedSource.replace(from, to);
      const mutated = join(workDir, 'widened_kernel.es');
      writeFileSync(mutated, mutatedSource);
      const aggressive = solveRecord(runCli(['solve', '--json', mutated], cwd), 'widened kernel');
      const aggressiveWinner = aggressive.winner?.config?.cells;
      const aggressiveObjective = aggressive.winner?.objective;
      const widenedRef = referenceTotal({ supportKm: 3.0 });
      const widenedError = Math.abs(traverseJs(winnerCells, { supportKm: 3.0 }).total - widenedRef);
      check('witness_discriminates',
        widenedError > DECLARED_TOLERANCE
          && aggressiveWinner !== winnerCells
          && aggressive.record.admissible < interp.record.admissible,
        `support widened to r = 3 with the box cutoff untouched: the winning `
        + `{cells: ${winnerCells}} realization's differential error grows to `
        + `${widenedError.toExponential(3)} (from ${measuredError.toExponential(3)}), so \`exact\` refuses it; `
        + `the record's winner moves to {cells: ${aggressiveWinner}} work ${aggressiveObjective} and `
        + `admissible falls ${interp.record.admissible} -> ${aggressive.record.admissible}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const passed = checks.every((entry) => entry.ok);
  return {
    format: STRUCTURAL_GATE_FORMAT,
    workload: 'examples/structural_partition.es',
    measured_at: new Date().toISOString().slice(0, 10),
    particle_set: PARTICLE_SET,
    tolerance: DECLARED_TOLERANCE,
    reference_total: reference,
    work_table: table.map((row) => ({
      cells: row.cells, work: row.work, total: row.total, margin: row.margin,
    })),
    handwritten_candidates: HANDWRITTEN_CANDIDATES,
    checks,
    passed,
    // The exit test I4 states (three workloads) is not claimed here.
    claims: {
      structural_candidate: 'first workload; two more required for the I4 exit test',
      promotion_journal: 'not integrated: a structural witness needs a second named verifier',
    },
  };
}

/** Human-readable verdict. */
export function formatStructuralGate(report) {
  const lines = [];
  lines.push(`structural gate (M5/I4) — ${report.workload} — ${report.passed ? 'PASS' : 'FAIL'}`);
  lines.push(`  reference sum (particle-wise, independent): ${report.reference_total}`);
  for (const row of report.work_table) {
    lines.push(`  cells=${row.cells}: work=${row.work} total=${row.total} margin=${row.margin}`);
  }
  for (const entry of report.checks) {
    lines.push(`  [${entry.ok ? 'ok' : 'FAIL'}] ${entry.name}: ${entry.detail}`);
  }
  return lines.join('\n');
}
