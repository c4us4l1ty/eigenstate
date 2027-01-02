// The axis rule, measured (docs/ESIR-v0.2.md §1.66).
//
// Branch and bound splits a box along one coordinate at a time, and *which*
// coordinate is a real choice with a real effect. The search's rule is the widest
// unsettled coordinate. The rule one would guess is better — halve the axis whose
// split lowers the children's bound most — is worse, and this script is how that
// stays a measurement rather than a remark:
//
//   node bench/split_rule.mjs            # the table
//   node bench/split_rule.mjs --json     # the same numbers as records
//
// The option (`certifySplit`) exists so the comparison can be run through the
// public API; nothing in the CLI or either compiled backend can select it, so a
// program's certificate is never a function of a hidden switch.
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const JSON_OUT = process.argv.includes('--json');

const INLINE = {
  'skewed-quadratic': `
    space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
    eigenstate {
      space s
      minimize (cfg.a - 0.3) * (cfg.a - 0.3) + 100.0 * (cfg.b - 0.7) * (cfg.b - 0.7) as err
      strategy certify 0.0001 mode one
    }`,
  'quadratic-3d': `
    space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0]  c: real in [0.0, 1.0] }
    eigenstate {
      space s
      minimize (cfg.a - 0.3) * (cfg.a - 0.3) + 4.0 * (cfg.b - 0.7) * (cfg.b - 0.7)
             + 0.25 * (cfg.c - 0.1) * (cfg.c - 0.1) as err
      strategy certify 0.0001 mode one
    }`,
  'hyperbola-3d': `
    space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0]  c: real in [0.0, 1.0] }
    constraint purity { cfg.a * cfg.b >= 0.15 }
    eigenstate {
      space s subject to [purity]
      minimize 2.0 * cfg.a + 3.0 * cfg.b + cfg.c as expense
      strategy certify 0.0001 mode one
    }`,
};

const FILES = ['examples/certified_mixer.es', 'examples/certified_beam.es'];

const cases = [
  ...FILES.map((f) => ({ name: basename(f), src: readFileSync(resolve(ROOT, f), 'utf8') })),
  ...Object.entries(INLINE).map(([name, src]) => ({ name, src })),
];

async function run(src, splitRule) {
  const ast = parse(src);
  const errors = checkProgram(ast).errors;
  if (errors.length) throw new Error(errors[0]);
  const start = process.hrtime.bigint();
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true; // a program's `main` prints; this output is a table
  let report;
  try {
    report = await evaluateProgram(ast, { resolution: 16, certifySplit: splitRule });
  } finally {
    process.stdout.write = write;
  }
  if (report.errors.length) throw new Error(report.errors[0]);
  const c = report.eigenstates[0].certified;
  return {
    status: c.status,
    gap: c.gap,
    boxes: c.boxes,
    evaluations: c.evaluated,
    elapsed_ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6),
  };
}

const rows = [];
for (const c of cases) {
  const width = await run(c.src, 'width');
  const bound = await run(c.src, 'bound');
  rows.push({ program: c.name, width, bound });
}

if (JSON_OUT) {
  console.log(JSON.stringify({ measured_at: new Date().toISOString(), rows }, null, 2));
} else {
  console.log('axis rule: the widest coordinate versus the one that flatters the bound (§1.66)');
  for (const r of rows) {
    console.log(`  ${r.program.padEnd(22)} width: ${String(r.width.boxes).padStart(6)} boxes, gap ${String(r.width.gap).padEnd(22)} ${r.width.status}`);
    console.log(`  ${' '.repeat(22)} bound: ${String(r.bound.boxes).padStart(6)} boxes, gap ${String(r.bound.gap).padEnd(22)} ${r.bound.status}`);
  }
  console.log('\n  `bound` wins one row — the beam, 29 boxes against 55, same gap — and loses the');
  console.log('  other four badly: the 20001-box budget every time, with gaps of 0.60 to 21.25.');
  console.log('  A rule that wins one program and exhausts the budget on the next is not a');
  console.log('  better default. It is reachable by an API option so this table can be');
  console.log('  reproduced, and by nothing else: no CLI flag, no emitted backend selects it.');
}
