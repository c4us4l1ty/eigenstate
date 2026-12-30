// I2 slice 1 regime-A measurement: evaluated expression nodes, not milliseconds.
//
// Run from the repository root:
//   node bench/constraint_reuse.mjs --out /tmp/constraint-reuse.json
//
// Each workload is run twice with the same source and resolution. The baseline
// explicitly disables constraint reuse; the other run enables it. The counter
// is installed only for these runs and counts every evalExpr invocation,
// including nested subexpressions and evidence checks. A projected-cache hit
// performs no evalExpr call and therefore contributes zero new nodes.
//
// The semantic comparison removes only execution-mode metadata: the top-level
// reuse/evaluation/cache blocks and constraint_results[].reused. Configurations,
// objectives, counts, lineage, classifications, check text, check values,
// allSatisfied, program returns, and the thermodynamic report remain part of
// the comparison. report.memo and function_calls are operation observations,
// not search results; they are deliberately not used as the semantic A/B
// equality criterion. Native/interpreter memo parity for a fixed execution
// mode is covered by the Crucible and differential tests.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function args(argv) {
  const out = { out: join(tmpdir(), 'eigenstate-constraint-reuse-report.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--out') out.out = resolve(argv[++i] || out.out);
    else if (flag === '--help' || flag === '-h') out.help = true;
    else throw new Error(`unknown benchmark argument '${flag}'`);
  }
  return out;
}

const SYNTHETIC_5D = `
  space s {
    a: int in [0, 1]
    b: int in [0, 1]
    c: int in [0, 1]
    d: int in [0, 1]
    x: int in [0, 15]
  }
  constraint only_x { cfg.x >= 4 }
  eigenstate { space s subject to [only_x] mode all strategy grid }
`;

function source(path) {
  return readFileSync(join(ROOT, path), 'utf8');
}

const workloads = [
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
    name: 'budgeted-search-control',
    kind: 'unmodified real objective-bearing control',
    realWorkload: true,
    unmodified: true,
    source: source('examples/budgeted_search.es'),
    resolution: 16,
  },
  {
    name: 'orbital-control',
    kind: 'unmodified real orbital control',
    realWorkload: true,
    unmodified: true,
    source: source('examples/orbital_design.es'),
    resolution: 16,
  },
  {
    name: 'pareto-thermal-control',
    kind: 'unmodified real Pareto control',
    realWorkload: true,
    unmodified: true,
    source: source('examples/pareto_thermal.es'),
    resolution: 16,
  },
  {
    name: 'units-conversion-control',
    kind: 'unmodified real units control',
    realWorkload: true,
    unmodified: true,
    source: source('examples/units_and_conversion.es'),
    resolution: 32,
  },
  {
    name: 'synthetic-5d',
    kind: 'synthetic five-dimension locality case from ARCHITECTURE-v1 §8',
    realWorkload: false,
    unmodified: false,
    source: SYNTHETIC_5D,
    resolution: 16,
  },
];

async function run(workload, constraintReuse) {
  const ast = parse(workload.source);
  const checked = checkProgram(ast);
  if (checked.errors.length > 0) {
    throw new Error(`${workload.name}: checker refused the workload: ${checked.errors.join('; ')}`);
  }
  const originalLog = console.log;
  console.log = () => {};
  try {
    const report = await evaluateProgram(ast, {
      resolution: workload.resolution,
      source: workload.name,
      constraintReuse,
      countEvaluatedNodes: true,
      quiet: true,
    });
    if (report.errors.length > 0) throw new Error(`${workload.name}: ${report.errors.join('; ')}`);
    if (report.eigenstates.length !== 1) {
      throw new Error(`${workload.name}: expected one search, got ${report.eigenstates.length}`);
    }
    return report;
  } finally {
    console.log = originalLog;
  }
}

// Keep semantic evidence while removing only metadata that is supposed to
// change when reuse is enabled. In particular, do not discard check values or
// configurations: those are the results the A/B comparison must protect.
function semanticReport(report) {
  return {
    errors: report.errors,
    returns: report.returns,
    thermo: report.thermo,
    eigenstates: report.eigenstates.map((search) => {
      const cleanSearch = { ...search };
      delete cleanSearch.reuse;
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

async function measure(workload) {
  const ordinary = await run(workload, false);
  const reused = await run(workload, true);
  const before = ordinary.eigenstates[0];
  const after = reused.eigenstates[0];
  const identicalResults = JSON.stringify(semanticReport(ordinary))
    === JSON.stringify(semanticReport(reused));
  return {
    name: workload.name,
    kind: workload.kind,
    realWorkload: workload.realWorkload,
    unmodified: workload.unmodified,
    derivation: workload.derivation || null,
    resolution: workload.resolution,
    identicalResults,
    baseline: before.evaluation,
    reuseEnabled: after.evaluation,
    reduction: ratio(before.evaluation.evaluatedNodes, after.evaluation.evaluatedNodes),
    constraintReduction: ratio(before.evaluation.constraintNodes, after.evaluation.constraintNodes),
    objectiveReduction: ratio(before.evaluation.objectiveNodes, after.evaluation.objectiveNodes),
    evidenceReduction: ratio(before.evaluation.evidenceNodes, after.evaluation.evidenceNodes),
    reuse: after.reuse,
    // These are operation observations, not semantic search results. In
    // particular, skipping an evidence re-evaluation can change memo hits and
    // function calls; keep that visible rather than hiding it in an A/B diff.
    operationObservations: {
      baseline: { memo: ordinary.memo, function_calls: ordinary.function_calls },
      reuseEnabled: { memo: reused.memo, function_calls: reused.function_calls },
    },
    admissible: { baseline: before.admissible, reuseEnabled: after.admissible },
    returned: { baseline: before.returned, reuseEnabled: after.returned },
  };
}

const options = args(process.argv.slice(2));
if (options.help) {
  console.log('Usage: node bench/constraint_reuse.mjs [--out PATH]');
  process.exit(0);
}

const results = [];
for (const workload of workloads) results.push(await measure(workload));
const qualifyingReal = results.filter((result) => result.realWorkload
  && result.identicalResults && result.reduction !== null && result.reduction >= 10);
const qualifyingUnmodifiedReal = results.filter((result) => result.realWorkload
  && result.unmodified && result.identicalResults
  && result.reduction !== null && result.reduction >= 10);
const belowTwo = results.filter((result) => result.realWorkload
  && result.identicalResults && result.reduction !== null && result.reduction < 2);
const report = {
  metric: 'evaluated expression nodes (constraint, objective, evidence, and nested subexpressions)',
  comparison: 'same source and resolution; semantic search evidence identical after removing reuse metadata; memo and function-call observations are reported separately',
  requiredReduction: 10,
  workloads: results,
  exitCriterion: {
    metOnDerivedOrRealWorkload: qualifyingReal.length > 0,
    qualifyingWorkloads: qualifyingReal.map((result) => result.name),
    metOnUnmodifiedRealWorkload: qualifyingUnmodifiedReal.length > 0,
    qualifyingUnmodifiedWorkloads: qualifyingUnmodifiedReal.map((result) => result.name),
    falsifierTriggered: belowTwo.length >= 2,
    falsifierWorkloadsBelow2x: belowTwo.map((result) => result.name),
    note: 'The damping-feasibility entry is an explicitly derived objective-free workload. The canonical unmodified-example threshold is separate. Under ARCHITECTURE-v1 §16, two or more distinct real workloads below 2x trigger the pre-registered demotion rule; this report does not claim a general architectural win or a wall-clock speedup.',
  },
};

mkdirSync(dirname(options.out), { recursive: true });
writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
for (const result of results) {
  const reduction = result.reduction === null ? 'undefined' : `${result.reduction.toFixed(2)}x`;
  console.log(`${result.name}: ${result.baseline.evaluatedNodes} -> ${result.reuseEnabled.evaluatedNodes} nodes; ${reduction}; identical=${result.identicalResults}`);
}
console.log(`derived-or-real feasibility criterion: ${report.exitCriterion.metOnDerivedOrRealWorkload ? 'MET' : 'NOT MET'}`);
console.log(`canonical unmodified-example criterion: ${report.exitCriterion.metOnUnmodifiedRealWorkload ? 'MET' : 'NOT MET'}`);
console.log(`pre-registered two-workload demotion rule: ${report.exitCriterion.falsifierTriggered ? 'TRIGGERED' : 'not triggered'}`);
console.log(`report: ${options.out}`);
// This is a measurement driver, not a test gate: a completed A/B report is
// useful even when the registered exit criterion is not met. Semantic parity
// failure, on the other hand, is always a failure of the harness.
if (results.some((result) => !result.identicalResults)) process.exitCode = 1;
