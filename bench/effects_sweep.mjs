#!/usr/bin/env node
// F6 — the observation half of effect totality, run over the whole corpus.
//
// The IR *derives* an effect closure per transform (and, since F6, per scope
// body). A derivation is a claim, and a claim that misses an effect looks
// exactly like a complete one. This sweep turns the claim into a measurement:
//
//   every effect site the interpreter executes is attributed to the innermost
//   region whose body ran (`scope:<name>`, else a transform, else `(top level)`),
//   and that observation must be inside the region's derived closure.
//
// It runs as its own process rather than inside the test runner because the
// corpus executes real searches: under `node --test` the same work costs ~9x
// (the runner's async instrumentation is paid on every await), which is why
// tests/effects.test.mjs spawns this file instead of inlining the loop.
//
// Usage:
//   node bench/effects_sweep.mjs             human table, exit 1 on disagreement
//   node bench/effects_sweep.mjs --json      one JSON object on stdout
//   node bench/effects_sweep.mjs --resolution 4
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';
import { EFFECTS } from '../src/effects.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const json = argv.includes('--json');
const resolutionAt = argv.indexOf('--resolution');
const resolution = resolutionAt >= 0 ? Number(argv[resolutionAt + 1]) : 2;

const corpus = [];
for (const dir of ['examples', join('bench', 'workloads')]) {
  let entries = [];
  try { entries = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.es')).sort(); } catch { continue; }
  for (const entry of entries) corpus.push(join(dir, entry));
}

const disagreements = [];
const observed = new Set();
const compared = [];
const skipped = [];

const note = (file, owner, effect, derived) => disagreements.push({ file, owner, effect, derived });

// The programs print; in --json mode their output would corrupt the one line a
// caller parses, and in either mode it buries the table. Silence the programs,
// not the result.
const realLog = console.log;
if (json) console.log = () => {};

for (const file of corpus) {
  const source = readFileSync(join(ROOT, file), 'utf8');
  let ast;
  try { ast = parse(source); } catch (e) { skipped.push({ file, why: `parse: ${e.message}` }); continue; }
  const { errors } = checkProgram(parse(source));
  if (errors.length > 0) { skipped.push({ file, why: `refused by the checker (${errors[0].code})` }); continue; }
  let report;
  try {
    report = await evaluateProgram(parse(source), { resolution, traceEffects: true });
  } catch (e) {
    skipped.push({ file, why: `run needs the CLI: ${e.message}` }); continue;
  }
  if (report.errors.length > 0) { skipped.push({ file, why: `run reported: ${report.errors[0]}` }); continue; }

  const ir = buildEsir(parse(source), { checked: true });
  const claimed = new Map();
  for (const tr of ir.module.transforms) claimed.set(tr.name, new Set(tr.effectsClosure));
  for (const sc of ir.module.scopes || []) claimed.set(`scope:${sc.name}`, new Set(sc.effectsClosure || []));
  const union = new Set();
  for (const set of claimed.values()) for (const effect of set) union.add(effect);

  for (const [owner, effects] of Object.entries(report.effects.by_transform)) {
    for (const effect of effects) {
      observed.add(effect);
      if (!Object.hasOwn(EFFECTS, effect)) {
        // An effect name the vocabulary does not have is a bug in the tracer, not
        // in the program: nothing derived could ever cover it.
        note(file, owner, effect, '(not in EFFECTS)');
        continue;
      }
      if (owner === '(top level)') {
        if (!union.has(effect)) note(file, owner, effect, '(in no transform or scope closure)');
        continue;
      }
      const closure = claimed.get(owner);
      if (!closure) { note(file, owner, effect, '(owner is not an IR transform or scope)'); continue; }
      if (!closure.has(effect)) note(file, owner, effect, `[${[...closure].sort().join(', ')}]`);
    }
  }
  compared.push(file);
}

console.log = realLog;

const result = {
  resolution,
  programs: compared.length,
  skipped: skipped.length,
  observed: [...observed].sort(),
  unexercised: Object.keys(EFFECTS).filter((name) => !observed.has(name)).sort(),
  disagreements,
  files: compared,
};

if (json) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(disagreements.length === 0 ? 0 : 1);
}

console.log(`effects sweep: ${compared.length} program(s) at resolution ${resolution}, ${skipped.length} skipped`);
console.log(`  observed: ${result.observed.join(', ') || 'none'}`);
if (result.unexercised.length > 0) {
  console.log(`  not exercised by the corpus: ${result.unexercised.join(', ')} (tests/effects.test.mjs covers these)`);
}
if (disagreements.length > 0) {
  console.log(`  DISAGREEMENTS: ${disagreements.length}`);
  for (const d of disagreements) {
    console.log(`    ${d.file}: ${d.owner} performed '${d.effect}', derived ${d.derived}`);
  }
  process.exit(1);
}
console.log('  every performed effect is inside the derived closure');
