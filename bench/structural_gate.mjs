// Eigenstate — M5 structural gate driver (ARCHITECTURE-v1 §8 I4).
//
// Judges the declared structural workloads and the I4 exit test itself: does
// the search return, on each of three distinct workloads, a realization that
// beats every hand-written candidate on the declared objective, carrying a
// witness the differential suite validates? The judgement lives in
// `src/structural.mjs` (independent reimplementations of each workload's data
// and both realizations, interpreter and C runs through the CLI, plus a
// mutation per workload that the witness must reject); this file is the
// command-line driver and the JSON writer.
//
//   node bench/structural_gate.mjs [--only <workload-id>] [--out <file.json>] [--quiet]
//
// Exit code 1 when any check fails or the exit test is not met, so it can gate
// CI the way a test does.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { formatStructuralGate, runStructuralGate } from '../src/structural.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};
const quiet = argv.includes('--quiet');

const report = runStructuralGate({
  cwd: process.cwd(),
  only: flag('--only', null),
});

if (!quiet) console.log(formatStructuralGate(report));

const out = flag('--out');
if (out) {
  const target = resolve(process.cwd(), out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  if (!quiet) console.log(`\nwitness record: ${out}`);
} else if (quiet) {
  console.log(JSON.stringify(report, null, 2));
}

if (!report.exit_test.exit_test_met) process.exitCode = 1;
