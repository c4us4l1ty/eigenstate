#!/usr/bin/env node
// Eigenstate — command-line interface
// Subcommands: run · check · solve · compile · esir · lineage
//   eigenstate run <file.es> [--resolution N] [--json]
//   eigenstate check <file.es>
//   eigenstate solve <file.es> [--resolution N] [--json] [--cache <dir>]
//   eigenstate lineage <file.es> [--json]
//   eigenstate compile <file.es> [--backend rust] [--out <binary>]
//                             [--resolution N] [--emit-rust <path.rs>]
//
// `check`, `run`, `solve`, and `compile` all enforce the static checker
// (src/check.mjs): unbound identifiers, type errors, and dimensional
// mismatches fail before evaluation or code generation.
//
// Note on dialects: the v0.1 orbit-lab files (examples/kepler_period.es)
// use a line-oriented grammar evaluated by the Rust binary in src/main.rs
// (`cargo run`). This CLI speaks the general v0.2 language. Feeding a v0.1
// file here produces a targeted diagnostic instead of a parse error.

import { readFileSync, writeFileSync } from 'node:fs';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative } from '../src/codegen/native.mjs';
import { buildEsir, describeEsir, serializeEsir, ESIR_VERSION } from '../src/esir.mjs';
import { buildLineage, searchKey, describeNode, short } from '../src/lineage.mjs';

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0) {
    usage();
    process.exit(1);
  }
  const cmd = args[0];
  const rest = args.slice(1);

  switch (cmd) {
    case 'run': return runCmd(rest);
    case 'check': return checkCmd(rest);
    case 'solve': return solveCmd(rest);
    case 'compile': return compileCmd(rest);
    case 'esir': return esirCmd(rest);
    case 'lineage': return lineageCmd(rest);
    case '-h':
    case '--help':
      usage();
      process.exit(0);
    default:
      console.error(`Unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }
}

function usage() {
  console.log(`Eigenstate v0.2.0

Usage:
  eigenstate run <file.es> [--resolution N] [--json]
     Check and evaluate a program on the reference interpreter; print the report.
  eigenstate check <file.es>
     Parse and statically check (types, dimensions, names) without running.
  eigenstate solve <file.es> [--resolution N] [--json] [--cache <dir>]
     Check, then run the eigenstate design-space searches. With --cache, a
     search is reused only when the digest of its whole dependency closure is
     unchanged (src/cache.mjs); otherwise the report names what changed.
  eigenstate compile <file.es> [--backend rust] [--out <binary>] [--resolution N] [--emit-rust <path.rs>]
     Compile to a standalone native binary via the Rust backend.
     --support prints what this backend lowers, treats as inert, and refuses
     by name for the given program (the same decision the compiler acts on).
  eigenstate lineage <file.es> [--json]
     Print the dependency graph and content digest of every declaration, and
     the key each search's result is stored under (docs/ESIR-v0.2.md §1.15).
  eigenstate esir <file.es> [--json]
     Check, then print the ESIR semantic graph: transforms, dependencies,
     effects, obligations and declaration statuses (docs/ESIR-v0.2.md).
     Needs a Rust toolchain on PATH or the @rustbin packages (npm install).

The line-oriented v0.1 orbit-lab dialect (examples/kepler_period.es) is
evaluated by the Rust binary instead: cargo run -- examples/kepler_period.es
`);
}

function parseFlags(args) {
  const flags = {};
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--resolution') { flags.resolution = Number(args[++i]); }
    else if (a === '--json') { flags.json = true; }
    else if (a === '--quiet') { flags.quiet = true; }
    else if (a === '--support') { flags.support = true; }
    else if (a === '--backend') { flags.backend = args[++i]; }
    else if (a === '--out') { flags.out = args[++i]; }
    else if (a === '--emit-rust') { flags.emitRust = args[++i]; }
    else if (a === '--cache') { flags.cache = args[++i]; }
    else files.push(a);
  }
  if (flags.resolution !== undefined && (!Number.isFinite(flags.resolution) || flags.resolution < 1)) {
    console.error(`Invalid --resolution value: ${flags.resolution}`);
    process.exit(1);
  }
  return { flags, files };
}

function looksLikeOrbitLabV01(src) {
  const lines = src.split(/\r?\n/);
  let sawDesign = false;
  let sawLaw = false;
  for (const line of lines) {
    const t = line.trim();
    if (t === '' || t.startsWith('#')) continue;
    if (/^design\s+[A-Za-z_][A-Za-z0-9_]*$/.test(t)) sawDesign = true;
    if (/^law\s*:/.test(t)) sawLaw = true;
    if (sawDesign && sawLaw) break;
  }
  return sawDesign && sawLaw;
}

function loadProgram(file) {
  let src;
  try {
    src = readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`Cannot read ${file}: ${e.message}`);
    process.exit(1);
  }
  if (looksLikeOrbitLabV01(src)) {
    console.error(`${file} is in the v0.1 orbit-lab dialect (line-oriented .es).`);
    console.error('Evaluate it with the Rust orbit-lab binary instead:');
    console.error(`  cargo run -- ${file}`);
    console.error('This CLI (run/check/solve/compile) speaks the general v0.2 language.');
    process.exit(1);
  }
  try {
    return parse(src);
  } catch (e) {
    console.error(`PARSE FAILED in ${file}: ${e.message}`);
    process.exit(1);
  }
}

function enforceCheck(ast, file) {
  const { errors, warnings } = checkProgram(ast);
  for (const w of warnings) console.error(`warning: ${w}`);
  if (errors.length > 0) {
    console.error(`CHECK FAILED in ${file} (${errors.length} error(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  return ast;
}

async function runCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('run: missing <file.es>'); process.exit(1); }
  const ast = enforceCheck(loadProgram(files[0]), files[0]);
  let report;
  try {
    report = await evaluateProgram(ast, {
      resolution: flags.resolution ?? 16,
      source: files[0],
      cache: flags.cache || null,
    });
  } catch (e) {
    if (e && e.name === 'CacheError') { console.error(e.message); process.exit(1); }
    throw e;
  }
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!flags.quiet) {
    // `--quiet` prints only what the program itself prints, so the reference
    // interpreter's stdout can be compared byte-for-byte with the compiled
    // binary's (tests/differential.test.mjs).
    printReport(report);
  }
  if (report.errors.length > 0) process.exit(1);
}

async function checkCmd(args) {
  const { files } = parseFlags(args);
  if (!files[0]) { console.error('check: missing <file.es>'); process.exit(1); }
  const ast = loadProgram(files[0]);
  const { errors, warnings } = checkProgram(ast);
  for (const w of warnings) console.log(`warning: ${w}`);
  if (errors.length > 0) {
    console.error(`CHECK FAILED in ${files[0]} (${errors.length} error(s)):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`OK: checked ${files[0]} (${ast.decls.length} declaration(s), no errors)`);
  // Declaration status comes from ESIR (docs/ESIR-v0.2.md): the point is that
  // a reader can see `law`/`contract` are merely registered, not checked.
  const ir = buildEsir(ast, { source: files[0], checked: true });
  for (const d of ast.decls) {
    const status = statusForDecl(ir, d);
    console.log(`  ${d.kind.padEnd(14)} ${(d.name || '').padEnd(28)} ${status}`);
  }
  const byStatus = new Map();
  for (const o of ir.obligations) byStatus.set(o.status, (byStatus.get(o.status) || 0) + 1);
  console.log(`  ESIR v${ir.esir}: ${ir.summary.transforms} transform(s), ` +
    `${ir.dependencies.length} dependency edge(s), obligations: ` +
    [...byStatus.entries()].map(([k, v]) => `${v} ${k}`).join(', '));
  if (ir.module.inert.length) {
    console.log(`  registered but unenforced: ` +
      ir.module.inert.map((i) => `${i.kind}${i.name ? ' ' + i.name : ''}`).join(', '));
  }
}

function statusForDecl(ir, d) {
  const key = {
    Record: `record:${d.name}`, Space: `space:${d.name}`, Profile: `profile:${d.name}`,
    Fn: `transform:${d.name}`, Task: `transform:${d.name}`,
    Constraint: `constraint:${d.name}`, Cost: `cost:${d.name}`,
  }[d.kind] || (d.kind === 'Eigenstate' ? `search:${d.space}:${d.mode}` : `${d.kind.toLowerCase()}:${d.name}`);
  return ir.status[key] || 'registered';
}

async function esirCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('esir: missing <file.es>'); process.exit(1); }
  const ast = enforceCheck(loadProgram(files[0]), files[0]);
  const ir = buildEsir(ast, { source: files[0], checked: true });
  if (flags.json) {
    console.log(serializeEsir(ir));
  } else {
    console.log(describeEsir(ir));
  }
}

async function lineageCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('lineage: missing <file.es>'); process.exit(1); }
  const ast = enforceCheck(loadProgram(files[0]), files[0]);
  const lineage = buildLineage(ast);
  if (flags.json) {
    console.log(JSON.stringify({
      tool: lineage.tool,
      nodes: lineage.nodes.map((n) => ({
        id: n.id, kind: n.kind, name: n.name, self: n.self, closure: n.closure, deps: n.deps,
      })),
      searches: lineage.searches.map((s) => ({
        id: s.id, space: s.space, closure: s.closure, digests: s.digests,
      })),
    }, null, 1));
    return;
  }
  console.log(`${files[0]}: ${lineage.nodes.length} declaration(s), ${lineage.edges.length} dependency edge(s)`);
  for (const node of lineage.nodes) console.log(`  ${describeNode(node)}`);
  for (const s of lineage.searches) {
    console.log(`\nsearch ${s.id}: key ${short(searchKey(s, { resolution: flags.resolution ?? 16 }))}`);
    console.log(`  closure: ${[...s.digests.keys()].map((id) => short(s.digests.get(id)) + ' ' + id).join('\n           ')}`);
  }
}

async function solveCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('solve: missing <file.es>'); process.exit(1); }
  const ast = enforceCheck(loadProgram(files[0]), files[0]);
  let report;
  try {
    report = await evaluateProgram(ast, {
      resolution: flags.resolution ?? 16,
      source: files[0],
      cache: flags.cache || null,
    });
  } catch (e) {
    if (e && e.name === 'CacheError') { console.error(e.message); process.exit(1); }
    throw e;
  }
  if (flags.json) {
    console.log(JSON.stringify(report.eigenstates, null, 2));
  } else {
    for (const es of report.eigenstates) {
      console.log(`\neigenstate search: ${es.space} (${es.mode})`);
      console.log(es.total === null
        ? `  space: continuous or uncounted (strategy ${es.strategy}), evaluated: ${es.considered}, feasible: ${es.admissible}, returned: ${es.returned}`
        : `  space: ${es.total} configs, admissible: ${es.admissible}, returned: ${es.returned}`);
      if (es.guarantee) console.log(`  guarantee: ${es.guarantee}`);
      if (es.cache) {
        console.log(es.cache.status === 'reused'
          ? `  cache: reused ${short(es.cache.key)} (stored ${es.cache.stored})`
          : `  cache: computed ${short(es.cache.key)} — ${es.cache.reason}`);
      }
      if (es.certified) {
        const c = es.certified;
        console.log(`  certified: ${c.status}, proven gap ${c.gap} (tolerance ${c.tolerance}), ` +
          `${c.boxes} box(es), ${c.splits} split(s), ${c.evaluated} exact evaluation(s)`);
        console.log(`  claim: ${c.claim}`);
      }
      for (const e of es.eigenstates) {
        const cfg = JSON.stringify(e.config);
        const obj = e.objective !== undefined ? ` objective=${e.objective}` : '';
        console.log(`  [${e.index}] ${cfg}${obj}`);
        console.log(`      evidence: ${e.evidence.strategy}, rank ${e.evidence.rank}, constraint results: ${e.evidence.constraint_results.length}`);
      }
    }
    if (report.cache) {
      const c = report.cache;
      console.log(`\ncache: ${c.reused} reused, ${c.computed} computed (${c.dir})`);
      for (const inv of c.invalidated) console.log(`  ${inv.search}: ${inv.reason}`);
    }
    if (report.eigenstates.length === 0) console.log('(no eigenstate directives found)');
  }
  if (report.errors.length > 0) process.exit(1);
}

async function compileCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('compile: missing <file.es>'); process.exit(1); }
  const backend = flags.backend || 'rust';
  if (backend !== 'rust') {
    console.error(`compile: backend '${backend}' not yet implemented (only 'rust')`);
    process.exit(1);
  }
  const ast = loadProgram(files[0]);
  if (flags.support) {
    // ESIR-v0.1 §10.3: a backend's supported subset is data, printed by
    // `eigenstate compile`, not a prose promise. This prints exactly the
    // decision the compiler will act on.
    const checked = enforceCheck(ast, files[0]);
    const ir = buildEsir(checked, { source: files[0], checked: true });
    const native = ir.support.native;
    console.log(`native backend (rust) on ${files[0]}:`);
    console.log(`  lowers:          ${native.lowered.join(', ')}`);
    console.log(`  inert:           ${native.inert.join(', ')}`);
    console.log(native.refused.length
      ? `  refuses by name: ${native.refused.join(', ')}`
      : `  refuses by name: (nothing: this program is fully lowered)`);
    return;
  }
  const resolution = flags.resolution ?? 16;
  let rustSrc;
  try {
    rustSrc = compileRust(ast, { resolution, source: files[0] });
  } catch (e) {
    console.error(`COMPILE FAILED: ${e.message}`);
    process.exit(1);
  }
  if (flags.emitRust) {
    writeFileSync(flags.emitRust, rustSrc);
    console.log(`Generated Rust source: ${flags.emitRust}`);
  }
  const out = flags.out || 'eigenstate-bin';
  try {
    const result = compileNative(rustSrc, { out });
    console.log(`Compiled ${files[0]} -> ${result.binary} (${result.bytes} bytes, resolution ${resolution})`);
    console.log(`  rustc: ${result.rustcVersion} (via ${result.toolchainVia})`);
    console.log(`  generated source: ${result.source}`);
  } catch (e) {
    console.error(`COMPILE FAILED: ${e.message}`);
    process.exit(1);
  }
}

function printReport(report) {
  console.log(`Eigenstate report (v${report.version})`);
  if (report.returns.length) {
    console.log('Returns:');
    for (const r of report.returns) console.log(`  ${r.function}: ${JSON.stringify(r.value)}`);
  }
  if (report.eigenstates.length) {
    console.log(`\nEigenstates: ${report.eigenstates.length} search(es)`);
    for (const es of report.eigenstates) {
      // A certified search has no configuration count to report: the space may
      // be continuous. What it does have is a proof, so print that instead.
      const size = es.total === null
        ? `${es.admissible} feasible, ${es.returned} returned, ${es.considered} evaluated`
        : `${es.admissible}/${es.total} admissible, ${es.returned} returned`;
      console.log(`  ${es.space} [${es.mode}]: ${size}`);
      if (es.guarantee) console.log(`    guarantee: ${es.guarantee} (${es.strategy})`);
      if (es.certified) console.log(`    proof: ${es.certified.claim}`);
    }
  }
  if (report.memo && report.memo.entries > 0) {
    console.log(`\nMemo (@derive Memo): ${report.memo.hits} hits, ${report.memo.misses} misses, ${report.memo.entries} entries`);
    for (const [name, s] of Object.entries(report.memo.functions)) {
      console.log(`  ${name}: ${s.hits} hits / ${s.misses} misses`);
    }
  }
  if (report.thermo) {
    const t = report.thermo;
    console.log(`\nThermo: ${t.operations} ops, ${t.bits_erased} bits erased, ` +
      `min heat ${t.minimum_heat_J.toExponential(3)} J @ ${t.temperature_K}K`);
    if (t.efficiency !== null) {
      console.log(`  efficiency vs Landauer floor: ${(t.efficiency * 100).toFixed(4)}%`);
    }
  }
  if (report.errors.length) {
    console.log('\nErrors:');
    for (const e of report.errors) console.log(`  ${e}`);
  }
}

await main(process.argv);
