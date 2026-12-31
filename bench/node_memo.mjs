// I2 slice 2 measurement: evaluated expression nodes with and without the
// node-level memo (`src/node-memo.mjs`), not milliseconds.
//
// Run from the repository root:
//   node bench/node_memo.mjs --out /tmp/node-memo.json
//
// Each workload is run twice from the same checked AST and the same resolution.
// The baseline disables the memo (`nodeMemo: false`, which is the only way to
// get the old traversal — the memo is on by default); the other run enables it.
// The counter counts every `evalExpr` invocation, including nested
// subexpressions, so a cache hit contributes zero new nodes and the difference
// between the two runs is exactly the work the memo removed.
//
// The semantic comparison removes only execution-mode metadata: the search's
// `nodeReuse`/`evaluation`/`cache` blocks, `reuse`, and
// `constraint_results[].reused`. Configurations, objectives, counts, lineage,
// classifications, check text, check values, `allSatisfied`, program returns and
// the thermodynamic report stay in the comparison. A memo that changed a result
// would therefore fail the harness rather than look like a win.
//
// The corpus is `bench/corpus.json` — the same twelve workloads the Crucible
// corpus gate runs, including the orbital propagation search that falsified
// slice 1's framing — plus the derived feasibility workload and a synthetic
// case with an explicitly shared subterm.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function args(argv) {
  const out = { out: join(tmpdir(), 'eigenstate-node-memo-report.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--out') out.out = resolve(argv[++i] || out.out);
    else if (flag === '--only') {
      out.only = (argv[++i] || '').split(',').map((name) => name.trim()).filter(Boolean);
    }
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error(`unknown benchmark argument '${flag}'`);
  }
  return out;
}

function source(path) {
  return readFileSync(join(ROOT, path), 'utf8');
}

// A workload whose objective and constraint both name the same product over a
// subset of the dimensions. This is the shape the memo is built for: the
// product depends on (t, w) only, so it has one value per (t, w) pair and is
// reused across every h.
const SYNTHETIC_SHARED_SUBTERM = `
  space s {
    t: real in [0.0, 1.0]
    w: real in [0.0, 1.0]
    h: real in [0.0, 1.0]
  }
  constraint thin { cfg.t * cfg.t * cfg.t * cfg.w >= 0.001 }
  eigenstate {
    space s
    subject to [thin]
    minimize cfg.t * cfg.t * cfg.t * cfg.w + cfg.h * cfg.h as work
    strategy grid mode one
  }
`;

const corpus = JSON.parse(source('bench/corpus.json'));

const workloads = [
  ...corpus.workloads.map((entry) => ({
    name: entry.id,
    kind: 'crucible corpus workload (bench/corpus.json)',
    realWorkload: true,
    unmodified: true,
    source: source(entry.source),
    resolution: entry.resolution,
  })),
  // The same canonical controls slice 1 measured, at the same resolutions, so
  // the two tables can be read against each other.
  {
    name: 'budgeted-search-control',
    kind: 'unmodified real objective-bearing control (examples/budgeted_search.es)',
    realWorkload: true,
    unmodified: true,
    source: source('examples/budgeted_search.es'),
    resolution: 16,
  },
  {
    name: 'pareto-thermal-control',
    kind: 'unmodified real Pareto control (examples/pareto_thermal.es)',
    realWorkload: true,
    unmodified: true,
    source: source('examples/pareto_thermal.es'),
    resolution: 16,
  },
  {
    name: 'units-conversion-control',
    kind: 'unmodified real units control (examples/units_and_conversion.es)',
    realWorkload: true,
    unmodified: true,
    source: source('examples/units_and_conversion.es'),
    resolution: 32,
  },
  {
    name: 'damping-feasibility',
    kind: 'real feasibility workload derived from examples/budgeted_search.es',
    realWorkload: true,
    unmodified: false,
    derivation: 'same space and stable predicate; full grid; objective-free mode all; no budget',
    source: source('bench/workloads/damping_feasibility.es'),
    resolution: 16,
  },
  {
    name: 'synthetic-shared-subterm',
    kind: 'synthetic shared-subterm case (objective and constraint name the same product)',
    realWorkload: false,
    unmodified: false,
    source: SYNTHETIC_SHARED_SUBTERM,
    resolution: 8,
  },
];

async function run(workload, nodeMemo) {
  const ast = parse(workload.source);
  const checked = checkProgram(ast);
  if (checked.errors.length > 0) {
    throw new Error(`${workload.name}: checker refused the workload: ${checked.errors.join('; ')}`);
  }
  const originalLog = console.log;
  console.log = () => {};
  const started = process.hrtime.bigint();
  try {
    const report = await evaluateProgram(ast, {
      resolution: workload.resolution,
      source: workload.name,
      nodeMemo,
      countEvaluatedNodes: true,
      quiet: true,
    });
    if (report.errors.length > 0) throw new Error(`${workload.name}: ${report.errors.join('; ')}`);
    return { report, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6 };
  } finally {
    console.log = originalLog;
  }
}

// Keep semantic evidence while removing only metadata that is supposed to
// change when the memo is enabled.
function semanticReport(report) {
  return {
    errors: report.errors,
    returns: report.returns,
    thermo: report.thermo,
    eigenstates: report.eigenstates.map((search) => {
      const cleanSearch = { ...search };
      delete cleanSearch.reuse;
      delete cleanSearch.nodeReuse;
      delete cleanSearch.evaluation;
      delete cleanSearch.cache;
      cleanSearch.eigenstates = search.eigenstates.map((entry) => {
        const evidence = { ...entry.evidence };
        delete evidence.reuse;
        evidence.constraint_results = (evidence.constraint_results || []).map((result) => {
          const cleanResult = { ...result };
          delete cleanResult.reused;
          return cleanResult;
        });
        return { ...entry, evidence };
      });
      return cleanSearch;
    }),
  };
}

function ratio(before, after) {
  if (after === 0) return before === 0 ? 1 : null;
  return before / after;
}

// `evaluation` is reported per search (program.mjs snapshots the counter when
// the search finishes), so a workload with several searches is the sum.
function total(report) {
  return report.eigenstates.reduce(
    (sum, search) => sum + (search.evaluation ? search.evaluation.evaluatedNodes : 0), 0);
}

async function measure(workload) {
  const baseline = await run(workload, false);
  const memo = await run(workload, true);
  const before = baseline.report;
  const after = memo.report;
  const searches = after.eigenstates;
  const identicalResults = JSON.stringify(semanticReport(before))
    === JSON.stringify(semanticReport(after));
  const nodeReuse = searches.reduce((acc, search) => {
    const record = search.nodeReuse || {};
    return {
      eligible: acc.eligible + (record.eligible || 0),
      hits: acc.hits + (record.hits || 0),
      misses: acc.misses + (record.misses || 0),
    };
  }, { eligible: 0, hits: 0, misses: 0 });
  return {
    name: workload.name,
    kind: workload.kind,
    realWorkload: workload.realWorkload,
    unmodified: workload.unmodified,
    derivation: workload.derivation || null,
    resolution: workload.resolution,
    identicalResults,
    searches: searches.length,
    baselineNodes: total(before),
    memoNodes: total(after),
    reduction: ratio(total(before), total(after)),
    nodeReuse,
    // Wall clock is reported because a cache has a cost, and a node count that
    // fell while the clock rose would be an optimisation on paper only. It is
    // not a benchmark claim: one run each, no warmup, no statistics.
    elapsedMs: { baseline: baseline.elapsedMs, memo: memo.elapsedMs },
    admissible: {
      baseline: before.eigenstates.map((s) => s.admissible),
      memo: after.eigenstates.map((s) => s.admissible),
    },
  };
}

const options = args(process.argv.slice(2));
if (options.help) {
  console.log('Usage: node bench/node_memo.mjs [--out PATH] [--only name,name]');
  process.exit(0);
}

const selected = options.only
  ? workloads.filter((workload) => options.only.includes(workload.name))
  : workloads;
if (options.only && selected.length !== options.only.length) {
  const known = workloads.map((w) => w.name).join(', ');
  throw new Error(`unknown workload in --only; known: ${known}`);
}
const results = [];
for (const workload of selected) results.push(await measure(workload));

const measured = results.filter((r) => r.identicalResults && r.reduction !== null);
const aboveTwo = measured.filter((r) => r.reduction >= 2);
const belowTwo = measured.filter((r) => r.realWorkload && r.reduction < 2);
const realAboveTwo = aboveTwo.filter((r) => r.realWorkload);

const report = {
  metric: 'evaluated expression nodes (all evalExpr invocations: constraint, objective, evidence, nested subexpressions)',
  comparison: 'same checked AST and resolution; memo on vs off; semantic search evidence identical after removing execution-mode metadata',
  workloads: results,
  summary: {
    workloads: results.length,
    semanticMismatches: results.filter((r) => !r.identicalResults).map((r) => r.name),
    atLeast2x: aboveTwo.map((r) => ({ name: r.name, reduction: r.reduction })),
    atLeast2xReal: realAboveTwo.map((r) => ({ name: r.name, reduction: r.reduction })),
    realBelow2x: belowTwo.map((r) => ({ name: r.name, reduction: r.reduction })),
    medianReduction: (() => {
      const values = measured.map((r) => r.reduction).sort((a, b) => a - b);
      if (values.length === 0) return null;
      const mid = Math.floor(values.length / 2);
      return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
    })(),
  },
  note: 'A node-level memo removes repeated evaluation of a pure scalar subexpression whose configuration dependencies are a proper subset of the space. It cannot remove work that each configuration does once and only once, so a workload whose objectives and constraints share no subterm is expected to sit near 1.0x. This report claims neither wall-clock speedup nor a general architectural win.',
};

mkdirSync(dirname(options.out), { recursive: true });
writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
for (const result of results) {
  const reduction = result.reduction === null ? 'undefined' : `${result.reduction.toFixed(2)}x`;
  console.log(`${result.name}: ${result.baselineNodes} -> ${result.memoNodes} nodes; ${reduction}; identical=${result.identicalResults}; hits=${result.nodeReuse.hits}`);
}
console.log(`median reduction: ${report.summary.medianReduction?.toFixed(2) ?? 'n/a'}x`);
console.log(`workloads at or above 2x: ${aboveTwo.length} (${realAboveTwo.length} real)`);
console.log(`report: ${options.out}`);
// This is a measurement driver, not a test gate: a completed A/B report is
// useful even when the registered exit criterion is not met. Semantic parity
// failure, on the other hand, is always a failure of the harness.
if (report.summary.semanticMismatches.length > 0) process.exitCode = 1;
