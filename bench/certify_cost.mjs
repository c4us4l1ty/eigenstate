// What a certificate costs (docs/ESIR-v0.2.md §1.62).
//
// A certified search trades work for certainty: the tolerance is how much
// certainty, and the boxes are what it costs. §1.55 made that trade honest — a
// correct pruning rule searches more — so the numbers moved, and the only way to
// keep quoting them is to measure them.
//
//   node bench/certify_cost.mjs                 # the table
//   node bench/certify_cost.mjs --json          # the same numbers as records
//   node bench/certify_cost.mjs --programs examples/certified_mixer.es
//
// What this is: a wall-clock and counter observation on this machine, per
// program, at each tolerance. What it is not: a claim about another machine, or a
// claim that one tolerance is "better" than another — the tolerance is a promise
// the program's author makes, and the cost is what the promise buys.
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const progIdx = argv.indexOf('--programs');
const TOLERANCES = [1e-2, 1e-3, 1e-4, 1e-5, 1e-6];

const PROGRAMS = progIdx >= 0
  ? argv.slice(progIdx + 1).filter((a) => !a.startsWith('--'))
  : ['examples/certified_mixer.es', 'examples/certified_beam.es'];

/**
 * The tolerance lives in the source (`strategy certify <tol>`), because it is the
 * author's promise and not a harness setting: rewriting it here is how the same
 * program is asked for a tighter proof, and the rewrite is visible.
 */
function withTolerance(src, tolerance) {
  if (!/strategy\s+certify\s+[0-9.eE+-]+/.test(src)) {
    throw new Error('program has no `strategy certify <tol>` to rewrite');
  }
  // The rewrite is a no-op when the source already asks for this tolerance; that
  // is a row of the table, not an error.
  return src.replace(/(strategy\s+certify\s+)[0-9.eE+-]+/g, `$1${tolerance}`);
}

const rows = [];
for (const file of PROGRAMS) {
  const path = resolve(ROOT, file);
  const src = readFileSync(path, 'utf8');
  for (const tolerance of TOLERANCES) {
    const ast = parse(withTolerance(src, tolerance));
    const errors = checkProgram(ast).errors;
    if (errors.length) throw new Error(`${file}: ${errors[0]}`);
    const start = process.hrtime.bigint();
    // A program's `main` prints, and this harness's output has to be parseable:
    // the program's stdout is swallowed here, not merged into the table.
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true;
    let report;
    try {
      report = await evaluateProgram(ast, { resolution: 16 });
    } finally {
      process.stdout.write = write;
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (report.errors.length) throw new Error(`${file}: ${report.errors[0]}`);
    const es = report.eigenstates[0];
    const c = es.certified;
    if (!c) throw new Error(`${file}: no certificate at tolerance ${tolerance}`);
    rows.push({
      program: basename(file),
      tolerance,
      status: c.status,
      gap: c.gap,
      boxes: c.boxes,
      evaluations: c.evaluated,
      remaining: c.remaining,
      revised: c.revised,
      narrowed: c.narrowed,
      elapsed_ms: Math.round(elapsedMs),
      objective: es.eigenstates[0]?.objective ?? null,
    });
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify({ measured_at: new Date().toISOString(), rows }, null, 2));
} else {
  console.log('certify cost: what a tolerance buys, and what it costs (this machine, this run)');
  console.log('  program  tolerance  status  gap  boxes  evaluations  revised  remaining  wall');
  for (const r of rows) {
    console.log(`  ${r.program.padEnd(22)} ${String(r.tolerance).padEnd(9)} ${r.status.padEnd(18)} `
      + `gap ${String(r.gap).padEnd(12)} ${String(r.boxes).padStart(6)} boxes ${String(r.evaluations).padStart(7)} ev `
      + `${String(r.revised).padStart(4)} rev ${String(r.remaining).padStart(5)} open ${String(r.elapsed_ms).padStart(5)} ms`);
  }
  console.log('\n  The gap is a bound on the whole space (§1.55), so a tighter tolerance always');
  console.log('  means more boxes: there is no row here where asking for more certainty was free.');
}
