#!/usr/bin/env node
// Eigenstate — command-line interface
// Subcommands: run · check · solve · compile
//   eigenstate run <file.es> [--resolution N] [--json]
//   eigenstate check <file.es>
//   eigenstate solve <file.es> [--resolution N]
//   eigenstate compile <file.es> [--backend rust] [--out <binary>]

import { readFileSync } from 'node:fs';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0) {
    usage();
    process.exit(1);
  }
  const cmd = args[0];
  const rest = args.slice(1);

  switch (cmd) {
    case 'run':
      return runCmd(rest);
    case 'check':
      return checkCmd(rest);
    case 'solve':
      return solveCmd(rest);
    case 'compile':
      return compileCmd(rest);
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
     Parse and evaluate a program; print the report.
  eigenstate check <file.es>
     Parse and type/dimension-check without running.
  eigenstate solve <file.es> [--resolution N]
     Run only the eigenstate design-space searches.
  eigenstate compile <file.es> [--backend rust] [--out <binary>]
     Compile to a native binary via the Rust backend (needs @rustbin).
`);
}

function parseFlags(args) {
  const flags = {};
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--resolution') { flags.resolution = Number(args[++i]); }
    else if (a === '--json') { flags.json = true; }
    else if (a === '--backend') { flags.backend = args[++i]; }
    else if (a === '--out') { flags.out = args[++i]; }
    else files.push(a);
  }
  return { flags, files };
}

async function runCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('run: missing <file.es>'); process.exit(1); }
  const src = readFileSync(files[0], 'utf8');
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: flags.resolution ?? 16 });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  if (report.errors.length > 0) process.exit(1);
}

async function checkCmd(args) {
  const { files } = parseFlags(args);
  if (!files[0]) { console.error('check: missing <file.es>'); process.exit(1); }
  const src = readFileSync(files[0], 'utf8');
  try {
    const ast = parse(src);
    const declCount = ast.decls.length;
    console.log(`OK: parsed ${declCount} declaration(s) from ${files[0]}`);
    // List declaration kinds for a quick structural check.
    for (const d of ast.decls) {
      console.log(`  ${d.kind.padEnd(14)} ${d.name || ''}`);
    }
  } catch (e) {
    console.error(`CHECK FAILED: ${e.message}`);
    process.exit(1);
  }
}

async function solveCmd(args) {
  const { flags, files } = parseFlags(args);
  if (!files[0]) { console.error('solve: missing <file.es>'); process.exit(1); }
  const src = readFileSync(files[0], 'utf8');
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: flags.resolution ?? 16 });
  if (flags.json) {
    console.log(JSON.stringify(report.eigenstates, null, 2));
  } else {
    for (const es of report.eigenstates) {
      console.log(`\neigenstate search: ${es.space} (${es.mode})`);
      console.log(`  space: ${es.total} configs, admissible: ${es.admissible}, returned: ${es.returned}`);
      for (const e of es.eigenstates) {
        const cfg = JSON.stringify(e.config);
        const obj = e.objective !== undefined ? ` objective=${e.objective}` : '';
        console.log(`  [${e.index}] ${cfg}${obj}`);
        console.log(`      evidence: ${e.evidence.strategy}, rank ${e.evidence.rank}, proofs: ${e.evidence.proofs.length}`);
      }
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
  const src = readFileSync(files[0], 'utf8');
  const ast = parse(src);
  const out = flags.out || 'eigenstate-bin';
  try {
    const { compileRust } = await import('../src/codegen/rust.mjs');
    const rustSrc = compileRust(ast, { name: out });
    if (flags.out === undefined || flags.json) {
      // print the generated Rust (or write it)
    }
    const { compileNative } = await import('../src/codegen/native.mjs');
    const result = await compileNative(rustSrc, { out, name: out });
    console.log(`Compiled ${files[0]} -> ${result.binary} (${result.bytes} bytes)`);
    console.log(`  rustc: ${result.rustcVersion}`);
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
      console.log(`  ${es.space} [${es.mode}]: ${es.admissible}/${es.total} admissible, ${es.returned} returned`);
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

main(process.argv);
