// CEGIS spike measurement (ROADMAP step 5, FRONTIER F5 exit test).
//
// One workload: a 2-D real space with a law invariant `x + y <= 12` that
// fails over the top-right corner of the box. Whole-box discharge is
// `open` (true for some configurations, false for others), so the
// checker has nothing to warn about — but a *partitioned* discharge
// refutes the corner sub-boxes outright. This script measures whether
// feeding those refuted boxes back as narrowing constraints makes the
// search evaluate strictly fewer candidates to the same admitted
// result. If not, F5 is demoted to a research note with these numbers.
//
// Counts are deterministic functions of the program and resolution
// (no timing involved): `considered` is configurations evaluated and
// `evaluations` is constraint evaluations under reuse accounting.
//
// Usage: node bench/cegis_spike.mjs
// Exit 0 iff narrowed == un-narrowed on (admissible, winner) AND
// considered and evaluations are strictly fewer at every resolution.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { cegisBoxesForProgram } from '../src/cegis.mjs';

export const SPIKE_SOURCE = `space region {
    x: real in [0.0, 10.0]
    y: real in [0.0, 10.0]
}

law feasible {
    invariant { cfg.x + cfg.y <= 12.0 }
}

eigenstate {
    space region
    subject to [feasible]
    minimize (cfg.x - 2.0) * (cfg.x - 2.0) + (cfg.y - 3.0) * (cfg.y - 3.0)
    mode one
    limit 1
    evidence full
}

fn main { print "cegis spike" }
`;

async function evaluateQuiet(ast, options) {
  const original = console.log;
  console.log = () => {};
  try {
    return await evaluateProgram(ast, options);
  } finally {
    console.log = original;
  }
}

function summarize(report) {
  const e = report.eigenstates[0];
  return {
    total: e.total,
    considered: e.considered,
    evaluations: e.reuse.evaluations,
    admissible: e.admissible,
    winner: e.eigenstates[0] ? { config: e.eigenstates[0].config, objective: e.eigenstates[0].objective } : null,
    narrowing: e.narrowing,
  };
}

export async function runSpike({ verbose = true } = {}) {
  const ast = parse(SPIKE_SOURCE);
  const chk = checkProgram(ast);
  if (chk.errors.length > 0) throw new Error(`spike program must check clean: ${chk.errors.join('; ')}`);
  const { boxesBySpace, details } = cegisBoxesForProgram(ast, { maxBoxes: 256 });
  const boxes = boxesBySpace.get('region') || [];
  if (verbose) {
    for (const d of details) {
      console.log(`partition ${d.law}/${d.space}: proved=${d.counts.proved} refuted=${d.counts.refuted} open=${d.counts.open} leaves=${d.counts.leaves}`);
    }
  }
  const rows = [];
  let pass = boxes.length > 0;
  for (const resolution of [16, 32]) {
    const plain = summarize(await evaluateQuiet(ast, { resolution }));
    const narrowed = summarize(await evaluateQuiet(ast, { resolution, excludeBoxes: boxes }));
    const sameResult = plain.admissible === narrowed.admissible
      && JSON.stringify(plain.winner) === JSON.stringify(narrowed.winner);
    const fewer = narrowed.considered < plain.considered && narrowed.evaluations < plain.evaluations;
    const narrowingShown = narrowed.narrowing !== null
      && narrowed.narrowing.skippedConfigurations === plain.considered - narrowed.considered;
    pass = pass && sameResult && fewer && narrowingShown;
    rows.push({ resolution, plain, narrowed, sameResult, fewer, narrowingShown });
    if (verbose) {
      console.log(`resolution ${resolution}:`);
      console.log(`  un-narrowed  considered=${plain.considered} evaluations=${plain.evaluations} admissible=${plain.admissible} winner=${JSON.stringify(plain.winner)}`);
      console.log(`  narrowed     considered=${narrowed.considered} evaluations=${narrowed.evaluations} admissible=${narrowed.admissible} winner=${JSON.stringify(narrowed.winner)} skipped=${narrowed.narrowing?.skippedConfigurations}`);
      console.log(`  same admitted result: ${sameResult}; strictly fewer evaluations: ${fewer}; evidence shows narrowing: ${narrowingShown}`);
    }
  }
  if (verbose) console.log(`CEGIS spike exit: ${pass ? 'PASS (narrowing falls, result identical)' : 'FAIL'}`);
  return { rows, boxes, details, pass };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { pass } = await runSpike();
  process.exit(pass ? 0 : 1);
}
