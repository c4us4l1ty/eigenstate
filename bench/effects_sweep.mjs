#!/usr/bin/env node
// F6 — effect totality, both halves, run over the corpus.
//
// The IR *derives* an effect closure per transform (and, since F6, per scope
// body). A derivation is a claim, and a claim that misses an effect looks
// exactly like a complete one. This sweep turns the claim into two measurements:
//
//   1. **Soundness** — every effect site the interpreter executes is attributed
//      to the innermost region whose body ran (`scope:<name>`, else a transform,
//      else `(top level)`), and that observation must be inside the region's
//      derived closure. observed ⊆ derived.
//   2. **Coverage** — every name in the vocabulary (`src/effects.mjs`'s
//      EFFECTS) must be performed by at least one program the sweep ran. This is
//      the converse direction, and it is not implied by (1): a vocabulary entry
//      no program uses is a derivation tested by nothing, and a tracer that
//      never fires for an effect looks exactly like a tracer with nothing to do.
//      The gate was added because both happened at once — see
//      docs/ESIR-v0.2.md §1.37: eight of ten effects were unexercised by the
//      corpus, and `print replay log` performed a `replay` the trace did not
//      record, which (1) could not see because it only asks about effects that
//      were recorded.
//
// With the default corpus (examples/ + bench/workloads/) both halves are gated.
// A caller who names its own corpus with --corpus is asking a question about
// those programs, so coverage there is reported but not gated unless
// --require-coverage says so.
//
// It runs as its own process rather than inside the test runner because the
// corpus executes real searches: under `node --test` the same work costs ~9x
// (the runner's async instrumentation is paid on every await), which is why
// tests/effects.test.mjs spawns this file instead of inlining the loop.
//
// Usage:
//   node bench/effects_sweep.mjs             human table, exit 1 on disagreement
//                                            or unexercised effect
//   node bench/effects_sweep.mjs --json      one JSON object on stdout
//   node bench/effects_sweep.mjs --resolution 4
//   node bench/effects_sweep.mjs --corpus DIR [--corpus DIR2 ...]
//                                            sweep DIR(s) instead of the defaults
//                                            (add --require-coverage to gate)
//   node bench/effects_sweep.mjs --allow-gaps
//                                            report coverage without gating it
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
const named = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--corpus' && argv[i + 1]) named.push(argv[i + 1]);
}
const dirs = named.length > 0 ? named : ['examples', join('bench', 'workloads')];
const gateCoverage = !argv.includes('--allow-gaps') && (named.length === 0 || argv.includes('--require-coverage'));

const corpus = [];
for (const dir of dirs) {
  // `resolve`, not `join`: a --corpus caller may name an absolute directory, and
  // `join(ROOT, '/tmp/x')` would look for `<repo>/tmp/x`.
  const base = resolve(ROOT, dir);
  let entries = [];
  try { entries = readdirSync(base).filter((f) => f.endsWith('.es')).sort(); } catch { continue; }
  for (const entry of entries) corpus.push(join(base, entry));
}

const disagreements = [];
const observed = new Set();
// effect name -> the files that performed it (coverage is claimed per program,
// so the table can name the program that justifies each vocabulary entry)
const performers = new Map();
const compared = [];
const skipped = [];

const note = (file, owner, effect, derived) => disagreements.push({ file, owner, effect, derived });

// The programs print; in --json mode their output would corrupt the one line a
// caller parses, and in either mode it buries the table. Silence the programs,
// not the result.
const realLog = console.log;
if (json) console.log = () => {};

for (const file of corpus) {
  const source = readFileSync(resolve(ROOT, file), 'utf8');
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
      if (!performers.has(effect)) performers.set(effect, new Set());
      performers.get(effect).add(file);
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

const coverage = {};
for (const name of Object.keys(EFFECTS).sort()) {
  coverage[name] = [...(performers.get(name) || [])].sort();
}
const result = {
  resolution,
  corpus: dirs,
  programs: compared.length,
  skipped: skipped.length,
  skipped_files: skipped,
  observed: [...observed].sort(),
  unexercised: Object.keys(EFFECTS).filter((name) => !observed.has(name)).sort(),
  coverage,
  coverage_gated: gateCoverage,
  record_only: Object.keys(EFFECTS).filter((name) => EFFECTS[name].recordOnly === true).sort(),
  disagreements,
  files: compared,
};
const failed = disagreements.length > 0 || (gateCoverage && result.unexercised.length > 0);

if (json) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(failed ? 1 : 0);
}

console.log(`effects sweep: ${compared.length} program(s) at resolution ${resolution}, ${skipped.length} skipped`);
for (const s of skipped) console.log(`  skipped ${s.file}: ${s.why}`);
console.log(`  observed: ${result.observed.join(', ') || 'none'}`);
if (result.unexercised.length > 0) {
  const gate = gateCoverage ? 'GAP' : 'not exercised';
  console.log(`  ${gate}: ${result.unexercised.join(', ')}`);
  if (gateCoverage) {
    console.log('    every effect in the vocabulary needs a program in the corpus that performs it,');
    console.log('    or the derivation for that effect is tested by nothing.');
  }
}
if (disagreements.length > 0) {
  console.log(`  DISAGREEMENTS: ${disagreements.length}`);
  for (const d of disagreements) {
    console.log(`    ${d.file}: ${d.owner} performed '${d.effect}', derived ${d.derived}`);
  }
}
if (!failed) console.log('  every performed effect is inside the derived closure');
if (failed) process.exit(1);
