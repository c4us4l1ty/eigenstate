#!/usr/bin/env node
// Eigenstate — command-line interface
// Subcommands: run · check · solve · compile · esir · lineage · candidate · promote · rollback · verify
//   eigenstate run <file.es> [--resolution N] [--json] [--cache <dir>] [--store <dir>] [--constraint-reuse|--no-constraint-reuse] [--node-memo|--no-node-memo]
//   eigenstate check <file.es>
//   eigenstate solve <file.es> [--resolution N] [--json] [--cache <dir>] [--store <dir>] [--constraint-reuse|--no-constraint-reuse] [--node-memo|--no-node-memo]
//   eigenstate lineage <file.es> [--json]
//   eigenstate compile <file.es> [--backend rust|c] [--out <binary>]
//                             [--resolution N] [--emit-rust <path.rs>] [--constraint-reuse|--no-constraint-reuse]
//   eigenstate measure <file.es> [--backend rust|c] [--runs N] [--out <dir>]
//                             [--energy [--idle-ms N]]
//                             [--constraint-reuse|--no-constraint-reuse]
//
// `check`, `run`, `solve`, and `compile` all enforce the static checker
// (src/check.mjs): unbound identifiers, type errors, and dimensional
// mismatches fail before evaluation or code generation.
//
// Note on dialects: there is exactly one `.es` grammar (v0.2, this CLI).
// The line-oriented v0.1 orbit-lab dialect was removed in the 2026-12-30
// cleanup (preserved in git history); feeding a v0.1 file here produces a
// targeted diagnostic naming the dialect instead of a bare parse error.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs';
import { backendByName } from '../src/codegen/backend.mjs';
import { buildEsir, describeEsir, serializeEsir, ESIR_VERSION, GRAMMAR_KINDS } from '../src/esir.mjs';
import { effectManifest, effectTable } from '../src/effects.mjs';
import { renderSupportMatrix } from '../src/support-matrix.mjs';
import { buildLineage, searchKey, describeNode, short } from '../src/lineage.mjs';
import { parseDiagnostic, formatDiagnostic } from '../src/diagnostics.mjs';
import { guide, guideIndex } from '../src/guide.mjs';
import { measureCompiled, runMeasured } from '../src/measure.mjs';
import { measureEnergy, probeEnergyCounter, ENERGY_ROOT_ENV } from '../src/energy.mjs';
import { openPromotion, PromotionError, candidateDigest, verifyCandidateBehavior } from '../src/promotion.mjs';
import { witnessVerifierByName } from '../src/representation.mjs';
import { describeOntology, loadOntology, OntologyError } from '../src/ontology.mjs';

const CLI_VERSION = '0.2.0';

/**
 * Where each option is used.
 *
 * The CLI accepted every flag on every command: `check f.es --profile lto`,
 * `run f.es --runs 9` and `esir f.es --energy` all exited 0 having ignored the
 * option, so a caller who misread the manual got a report that silently disproved
 * its own command line. `--profile` is the sharp case — on `measure` it picks the
 * build profile, everywhere else a program declares its own profiles in source,
 * so the flag has nothing to act on. A flag that does nothing is refused by name,
 * with the commands that do read it (§1.71).
 */
const FLAG_SCOPE = {
  resolution: ['run', 'solve', 'measure', 'compile', 'lineage', 'verify'],
  runs: ['measure'],
  energy: ['measure'],
  idleMs: ['measure'],
  profile: ['measure', 'compile'],
  backend: ['measure', 'compile', 'verify'],
  support: ['compile'],
  evidence: ['compile'],
  effects: ['esir'],
  execute: ['verify'],
  out: ['measure', 'compile'],
  emitC: ['compile'],
  emitRust: ['compile'],
  cache: ['run', 'solve'],
  store: ['run', 'solve', 'measure', 'compile', 'candidate', 'promote', 'rollback', 'verify'],
  promotion: ['candidate', 'promote', 'rollback', 'verify'],
  witnessVerifier: ['promote'],
  by: ['promote', 'rollback'],
  reason: ['promote', 'rollback'],
  constraintReuse: ['run', 'solve', 'measure', 'compile'],
  nodeMemo: ['run', 'solve', 'compile'],
  quiet: ['run', 'solve'],
  json: ['run', 'check', 'solve', 'compile', 'measure', 'esir', 'lineage', 'candidate',
    'promote', 'rollback', 'verify', 'doctor', 'guide', 'ontology'],
};

const FLAG_NAMES = {
  resolution: '--resolution', runs: '--runs', energy: '--energy', idleMs: '--idle-ms',
  profile: '--profile', backend: '--backend', support: '--support', evidence: '--evidence',
  effects: '--effects', execute: '--execute', out: '--out', emitC: '--emit-c',
  emitRust: '--emit-rust', cache: '--cache', store: '--store', promotion: '--promotion',
  witnessVerifier: '--witness-verifier', by: '--by', reason: '--reason',
  constraintReuse: '--constraint-reuse/--no-constraint-reuse', nodeMemo: '--node-memo/--no-node-memo',
  quiet: '--quiet', json: '--json',
};

let CURRENT_COMMAND = null;

/**
 * Refuse an option the chosen command does not read. Returns false when every
 * option belongs, so a caller can `if (!checkFlagScope(cmd, flags)) return`.
 */
function checkFlagScope(cmd, flags) {
  const used = [];
  for (const [key, commands] of Object.entries(FLAG_SCOPE)) {
    if (flags[key] === undefined) continue;
    if (!commands.includes(cmd)) used.push(key);
  }
  if (used.length === 0) return true;
  const lines = used.map((key) => {
    const name = FLAG_NAMES[key];
    const elsewhere = FLAG_SCOPE[key].length === 0 ? 'no command' : FLAG_SCOPE[key].join(', ');
    return `unknown option for '${cmd}': ${name} (used by: ${elsewhere})`;
  });
  if (flags.json) {
    console.log(JSON.stringify({
      tool: 'eigenstate', version: CLI_VERSION, ok: false, exit: 2,
      error: { category: 'usage', message: lines.join('; ') },
    }, null, 1));
  } else {
    for (const line of lines) console.error(line);
  }
  process.exit(2);
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0) {
    usage();
    process.exit(1);
  }
  const cmd = args[0];
  const rest = args.slice(1);
  CURRENT_COMMAND = cmd;

  switch (cmd) {
    case 'run': return runCmd(rest);
    case 'check': return checkCmd(rest);
    case 'solve': return solveCmd(rest);
    case 'compile': return compileCmd(rest);
    case 'measure': return measureCmd(rest);
    case 'esir': return esirCmd(rest);
    case 'support-matrix': return supportMatrixCmd(rest);
    case 'lineage': return lineageCmd(rest);
    case 'candidate': return candidateCmd(rest);
    case 'promote': return promoteCmd(rest);
    case 'rollback': return rollbackCmd(rest);
    case 'verify': return verifyCmd(rest);
    case 'doctor': return doctorCmd(rest);
    case 'guide': return guideCmd(rest);
    case 'ontology': return ontologyCmd(rest);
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
  (an option the chosen command does not read is refused by name with the
   commands that do read it, exit status 2 — docs/ESIR-v0.2.md §1.71)
  eigenstate run <file.es> [--resolution N] [--json] [--cache <dir>] [--store <dir>] [--constraint-reuse|--no-constraint-reuse] [--node-memo|--no-node-memo]
     Check and evaluate a program on the reference interpreter; print the report.
  eigenstate check <file.es>
     Parse and statically check (types, dimensions, names) without running.
  eigenstate solve <file.es> [--resolution N] [--json] [--cache <dir>] [--store <dir>] [--constraint-reuse|--no-constraint-reuse] [--node-memo|--no-node-memo]
     Check, then run the eigenstate design-space searches. Constraint reuse is
     enabled by default; --constraint-reuse selects it explicitly and
     --no-constraint-reuse disables it in every backend. Node-level memoization
     (src/node-memo.mjs) is also on by default and is interpreter-only: it
     reuses a pure scalar subexpression whose configuration reads are a subset
     of the space's, and reports the reuse in the search's nodeReuse block.
     --no-node-memo disables it; compile refuses the flag rather than imply a
     native mechanism that does not exist. With --cache, a
     search is reused only when the digest of its whole dependency closure is
     unchanged (src/cache.mjs); otherwise the report names what changed.
  eigenstate compile <file.es> [--backend rust|c] [--profile default|strip|lto|abort|small] [--out <binary>] [--resolution N] [--evidence full|none|on-request] [--emit-rust <path.rs>] [--store <dir>] [--constraint-reuse|--no-constraint-reuse]
     Compile to a standalone native binary via the selected backend.
     --support prints what this backend lowers, treats as inert, and refuses
     by name for the given program (the same decision the compiler acts on).
  eigenstate measure <file.es> [--backend rust|c] [--profile default|strip|lto|abort|small] [--runs N] [--out <dir>] [--json] [--energy [--idle-ms N]] [--constraint-reuse|--no-constraint-reuse]
     Compile, run repeatedly, and record median wall time, observed peak RSS,
     and the four footprint definitions. Reuse flags are forwarded to the
     selected backend. No portability claim is made.
     --energy additionally reads a measured energy counter around each run
     (RAPL package energy_uj) and reports joules minus a measured idle
     baseline, with the paths probed when no counter is readable; a delta of
     zero is reported as below the counter's resolution, never as 0 J. Energy
     is measured per run, not per configuration, so it is not a search
     objective (ES0409). No energy claim is made unless --energy is passed.
  eigenstate lineage <file.es> [--json]
     Print the dependency graph and content digest of every declaration, and
     the key each search's result is stored under (docs/ESIR-v0.2.md §1.15).
  eigenstate candidate <file.json> --promotion <dir> [--json]
     Validate and write an immutable candidate artifact. This records a
     hypothesis; it does not promote it (docs/PROMOTION-v0.1.md).
  eigenstate promote <file.json> --promotion <dir> --by <who> --reason <text> [--json]
     Check the recorded I7 admission requirements and append a promotion log entry. Realization
     candidates are supported here. A witness-bearing candidate additionally requires a named
     shipped executable verifier: --witness-verifier orbital-elements (Appendix B state maps,
     src/representation.mjs) or --witness-verifier structural-workload (M5 structural
     realizations, src/structural-witness.mjs); without one it is refused and stays a
     recorded hypothesis.
  eigenstate rollback <candidate-id> --promotion <dir> --by <who> --reason <text> [--json]
     Append an atomic rollback to a retained, previously promoted candidate.
  eigenstate verify <dir> [--execute] [--backend interpreter|rust] [--json]
     Replay and verify a promotion journal, including its candidate artifacts.
     --execute also runs the current retained realization and compares its
     observable behavior with the admitted record.
  eigenstate esir <file.es> [--json]
     Check, then print the ESIR semantic graph: transforms, dependencies,
     effects, obligations and declaration statuses (docs/ESIR-v0.2.md).
  eigenstate esir --effects [--json]
     Print the effect classification itself (F6): the vocabulary with its
     sinks, the statement and expression tables, and the explicit pure lists.
  eigenstate support-matrix
     Print docs/SUPPORT-MATRIX.md — the generated per-backend disposition of
     every grammar construct, from GRAMMAR_KINDS and BACKEND_SUPPORT. CI
     asserts the committed file is current.
  eigenstate doctor [--json]
     Report the environment and the exact capability matrix: interpreter,
     native toolchain, what the backend lowers/refuses, and the fast test loop.
  eigenstate ontology [<file.json>] [--json]
     With no file: print the L4 ontology interface (what it accepts, what it
     refuses, and the capability table — every entry false, because nothing here
     reasons over an ontology: src/ontology.mjs). With a file: validate the
     document against that interface and print its digest, or refuse it by name.
     An ontology is not attached to any search: a candidate or a meta-constraint
     that declares one is refused (docs/ONTOLOGY-v0.1.md).
  eigenstate guide [topic] [--json]
     Offline, curated guide (topics: ${guideIndex().map((t) => t.name).join(', ')}).
     Written for people and for coding agents that cannot read three specs first.

For agents: also see skills/eigenstate/SKILL.md and AGENTS.md. The check
command with --json returns stable diagnostic codes, lines and fixes, plus
whether the native backend lowers the program.

  --store <dir> makes a 'store' durable: its log is <dir>/<name>.log, written
     and verified identically by the interpreter and the compiled binary
     (docs/SYNTAX-v0.2.md §4.10). Without it the log lives for one run.
  --promotion <dir> selects the offline I7 candidate journal. It is separate
     from a program's durable 'store': candidates and promotions.log live there.

The line-oriented v0.1 orbit-lab dialect was removed in the 2026-12-30
cleanup (preserved in git history). This CLI speaks only the general v0.2
grammar and refuses v0.1 files by name, pointing at docs/SYNTAX-v0.2.md.`);
}

// Every flag the CLI knows. An argument that starts with `--` and is not in this
// list is **refused by name** (docs/ESIR-v0.2.md §1.67): it used to fall through
// to the file list, so `run f.es --certify-split bound` ran the program and
// silently ignored the option a user believed they had set. Silently ignoring an
// option is the same failure as silently guessing one.
const KNOWN_FLAGS = Object.freeze([
  '--resolution', '--runs', '--energy', '--idle-ms', '--profile', '--json', '--quiet',
  '--support', '--effects', '--execute', '--backend', '--evidence', '--emit-c', '--out',
  '--emit-rust', '--cache', '--store', '--promotion', '--witness-verifier', '--by',
  '--reason', '--no-constraint-reuse', '--constraint-reuse', '--no-node-memo', '--node-memo',
]);

/** The known flag closest to `flag`, when one is close enough to be a typo. */
function nearestFlag(flag) {
  const distance = (a, b) => {
    const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 0; j <= b.length; j += 1) rows[0][j] = j;
    for (let i = 1; i <= a.length; i += 1) {
      for (let j = 1; j <= b.length; j += 1) {
        rows[i][j] = Math.min(
          rows[i - 1][j] + 1,
          rows[i][j - 1] + 1,
          rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }
    }
    return rows[a.length][b.length];
  };
  let best = null;
  let bestDistance = Infinity;
  for (const known of KNOWN_FLAGS) {
    const d = distance(flag, known);
    if (d < bestDistance) { bestDistance = d; best = known; }
  }
  // Two edits on a flag name is a typo; further away is a different word.
  return bestDistance <= 2 ? best : null;
}

/**
 * Refuse every unknown `--flag` before the command does anything (ESIR §1.67).
 * Returns true when it wrote a refusal, so callers exit without side effects.
 */
function refuseUnknownFlags(flags) {
  if (!flags.unknown || flags.unknown.length === 0) return false;
  for (const flag of flags.unknown) {
    const guess = nearestFlag(flag);
    console.error(`unknown option '${flag}'${guess ? ` — did you mean '${guess}'?` : ''}`);
  }
  console.error(`available: ${KNOWN_FLAGS.join(', ')}`);
  return true;
}

/** The argument after a value-taking flag, refused by name when it is missing. */
function takeValue(args, i, flag) {
  const value = args[i];
  if (value === undefined || value.startsWith('--')) {
    console.error(`option '${flag}' needs a value`);
    process.exit(2);
  }
  return value;
}

function parseFlags(args) {
  const flags = {};
  const files = [];
  const unknownFlags = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // Every value-taking flag records the text it was given as well as the
    // number: `--resolution abc` used to print "Invalid --resolution value: NaN",
    // which names neither the argument nor the fault (§1.70).
    if (a === '--resolution') { flags.resolutionRaw = takeValue(args, ++i, a); flags.resolution = Number(flags.resolutionRaw); }
    else if (a === '--runs') { flags.runsRaw = takeValue(args, ++i, a); flags.runs = Number(flags.runsRaw); }
    else if (a === '--energy') { flags.energy = true; }
    else if (a === '--idle-ms') { flags.idleMsRaw = takeValue(args, ++i, a); flags.idleMs = Number(flags.idleMsRaw); }
    else if (a === '--profile') { flags.profile = takeValue(args, ++i, '--profile'); }
    else if (a === '--json') { flags.json = true; }
    else if (a === '--quiet') { flags.quiet = true; }
    else if (a === '--support') { flags.support = true; }
    else if (a === '--effects') { flags.effects = true; }
    else if (a === '--execute') { flags.execute = true; }
    else if (a === '--backend') { flags.backend = takeValue(args, ++i, '--backend'); }
    else if (a === '--evidence') { flags.evidence = takeValue(args, ++i, '--evidence'); }
    else if (a === '--emit-c') { flags.emitC = takeValue(args, ++i, '--emit-c'); }
    else if (a === '--out') { flags.out = takeValue(args, ++i, '--out'); }
    else if (a === '--emit-rust') { flags.emitRust = takeValue(args, ++i, '--emit-rust'); }
    else if (a === '--cache') { flags.cache = takeValue(args, ++i, '--cache'); }
    else if (a === '--store') { flags.store = takeValue(args, ++i, '--store'); }
    else if (a === '--promotion') { flags.promotion = takeValue(args, ++i, '--promotion'); }
    else if (a === '--witness-verifier') { flags.witnessVerifier = takeValue(args, ++i, '--witness-verifier'); }
    else if (a === '--by') { flags.by = takeValue(args, ++i, '--by'); }
    else if (a === '--reason') { flags.reason = takeValue(args, ++i, '--reason'); }
    else if (a === '--no-constraint-reuse') { flags.constraintReuse = false; }
    else if (a === '--constraint-reuse') { flags.constraintReuse = true; }
    else if (a === '--no-node-memo') { flags.nodeMemo = false; }
    else if (a === '--node-memo') { flags.nodeMemo = true; }
    else if (a.startsWith('--')) unknownFlags.push(a);
    else files.push(a);
  }
  // `--resolution 1.5` used to be accepted and silently behaved as 1: a grid
  // sample count is an integer, and a fractional one was truncated in the loop
  // that consumed it while the report still said what the user typed. Refused
  // now, by name, with the text that was actually given.
  if (flags.resolution !== undefined && (!Number.isInteger(flags.resolution) || flags.resolution < 1)) {
    refuse(flags, 'usage', `Invalid --resolution value: '${flags.resolutionRaw ?? flags.resolution}' — expected an integer >= 1`, 2);
  }
  if (flags.runs !== undefined && (!Number.isInteger(flags.runs) || flags.runs < 1)) {
    refuse(flags, 'usage', `Invalid --runs value: '${flags.runsRaw ?? flags.runs}' — expected an integer >= 1`, 2);
  }
  if (flags.idleMs !== undefined && (!Number.isFinite(flags.idleMs) || flags.idleMs < 0)) {
    refuse(flags, 'usage', `Invalid --idle-ms value: '${flags.idleMsRaw ?? flags.idleMs}' — expected a number >= 0`, 2);
  }
  flags.unknown = unknownFlags;
  if (CURRENT_COMMAND) checkFlagScope(CURRENT_COMMAND, flags);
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

/**
 * Read and parse, returning the failure as data instead of exiting.
 * `check --json` has to be able to report a parse error as a record; printing
 * prose and calling process.exit() from the loader made that impossible.
 */
function readProgram(file) {
  let src;
  try {
    src = readFileSync(file, 'utf8');
  } catch (e) {
    return {
      error: {
        severity: 'error', code: 'ES0100', category: 'parse',
        message: `cannot read ${file}: ${e.message}`, fix: null, line: null, file,
      },
    };
  }
  if (looksLikeOrbitLabV01(src)) {
    return {
      error: {
        severity: 'error', code: 'ES0100', category: 'parse',
        message: `${file} is in the v0.1 orbit-lab dialect (line-oriented .es); `
          + 'this CLI (run/check/solve/compile) speaks the general v0.2 language',
        fix: 'rewrite the file in the general v0.2 grammar (docs/SYNTAX-v0.2.md); the v0.1 dialect was removed in the 2026-12-30 cleanup (git history)', line: null, file,
      },
    };
  }
  try {
    return { ast: parse(src) };
  } catch (e) {
    return { error: parseDiagnostic(e, file) };
  }
}


/**
 * A refusal, in the shape the caller asked for.
 *
 * `--json` used to be a promise kept only on the happy path: `run --json` on a
 * file that failed to parse, `measure --json` when the backend was missing, and
 * `compile --json` on a refused program all printed a human sentence to stderr
 * and exited non-zero, so an agent automating the CLI had to parse English to
 * learn what went wrong — while `check --json` answered the same file with a
 * document. Every refusal now carries `ok: false`, an `exit`, and one error with
 * a `category` and a `message`; stderr is unchanged when `--json` is absent.
 */
function refuse(flags, category, message, exit = 1, extra = {}) {
  if (flags && flags.json) {
    console.log(JSON.stringify({
      tool: 'eigenstate',
      version: CLI_VERSION,
      ok: false,
      exit,
      error: { category, message },
      ...extra,
    }, null, 1));
  } else {
    console.error(message);
  }
  process.exit(exit);
}

/**
 * A program that cannot be read or parsed, reported in the shape the caller
 * asked for.
 *
 * `--json` is a contract, not a hint: before this, `run --json` on a program that
 * failed to parse printed a human sentence to stderr and exited 1, so a machine
 * caller had to parse English to find out what went wrong while `check --json`
 * on the same file returned a document. A surface that answers in two shapes
 * depending on which command you picked is a surface you cannot automate against.
 */
function failRead(file, error, flags) {
  if (flags.json) {
    console.log(JSON.stringify(checkPayload(file, null, null, [error], [], 1), null, 1));
  } else {
    console.error(formatDiagnostic(error, file));
  }
  process.exit(1);
}

function loadProgram(file, flags = {}) {
  const read = readProgram(file);
  if (read.error) failRead(file, read.error, flags);
  return read.ast;
}

/** Human-readable diagnostic block, one record per error, fix on its own line. */
function printDiagnostics(file, diagnostics) {
  for (const d of diagnostics) {
    const where = Number.isInteger(d.line) ? `${file}:${d.line}` : file;
    console.error(`  ${where}  ${d.code}  ${d.message}`);
    if (d.fix) console.error(`      fix: ${d.fix}`);
  }
}

function enforceCheck(ast, file, flags = {}) {
  const { errors, warnings, diagnostics } = checkProgram(ast);
  if (errors.length > 0) {
    // Same contract as `check --json` (see failRead): a refusal is a record.
    if (flags.json) {
      console.log(JSON.stringify(checkPayload(file, ast, null, diagnostics, warnings, 1), null, 1));
    } else {
      for (const w of warnings) console.error(`warning: ${w}`);
      console.error(`CHECK FAILED in ${file} (${errors.length} error(s)):`);
      printDiagnostics(file, diagnostics);
    }
    process.exit(1);
  }
  if (!flags.json) for (const w of warnings) console.error(`warning: ${w}`);
  return ast;
}

async function runCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'run: missing <file.es>');
  const ast = enforceCheck(loadProgram(files[0], flags), files[0], flags);
  let report;
  try {
    report = await evaluateProgram(ast, {
      resolution: flags.resolution ?? 16,
      source: files[0],
      storeDir: flags.store || null,
      cache: flags.cache || null,
      constraintReuse: flags.constraintReuse,
      nodeMemo: flags.nodeMemo,
    });
  } catch (e) {
    if (e && e.name === 'CacheError') refuse(flags, 'cache', e.message);
    throw e;
  }
  if (flags.json) {
    // The report, and — when the run failed — the verdict next to it. The
    // *success* shape is deliberately untouched (retained realizations compare
    // stdout digests, so an added field would invalidate admitted records), but a
    // failed run printed `errors` only, so a caller reading the document alone
    // could not tell it from a successful one except by the exit code (§1.74).
    const doc = report.errors.length > 0
      ? { tool: 'eigenstate', version: CLI_VERSION, file: files[0], ok: false, exit: 1, ...report }
      : report;
    console.log(JSON.stringify(doc, null, 2));
  } else if (!flags.quiet) {
    // `--quiet` prints only what the program itself prints, so the reference
    // interpreter's stdout can be compared byte-for-byte with the compiled
    // binary's (tests/differential.test.mjs).
    printReport(report);
  }
  if (report.errors.length > 0) {
    // A failure must be visible even in `--quiet`: exiting 1 with nothing on
    // stderr is the least debuggable outcome there is. The report still prints
    // the same errors once when it is not quiet.
    if (flags.quiet) for (const e of report.errors) console.error(e);
    process.exit(1);
  }
}

async function checkCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'check: missing <file.es>');
  const file = files[0];
  const read = readProgram(file);

  // A parse failure is still a check result, and agents need it in the same
  // shape as every other failure rather than as prose on stderr.
  if (read.error) {
    if (flags.json) {
      console.log(JSON.stringify(checkPayload(file, null, null, [read.error], [], 1), null, 1));
    } else {
      console.error(`CHECK FAILED in ${file}:`);
      printDiagnostics(file, [read.error]);
    }
    process.exit(1);
  }

  const ast = read.ast;
  const { errors, warnings, diagnostics } = checkProgram(ast);
  let ir = null;
  try {
    // Built for a failed check too: what the native backend would refuse is
    // still useful information next to the error that stopped the check.
    ir = buildEsir(ast, { source: file, checked: errors.length === 0 });
  } catch {
    ir = null; // IR construction is total for parsed programs; keep going if not.
  }

  if (flags.json) {
    console.log(JSON.stringify(
      checkPayload(file, ast, ir, diagnostics, warnings, errors.length === 0 ? 0 : 1), null, 1));
    if (errors.length > 0) process.exit(1);
    return;
  }

  for (const w of warnings) console.log(`warning: ${w}`);
  if (errors.length > 0) {
    console.error(`CHECK FAILED in ${file} (${errors.length} error(s)):`);
    printDiagnostics(file, diagnostics);
    process.exit(1);
  }
  console.log(`OK: checked ${file} (${ast.decls.length} declaration(s), no errors)`);
  // Declaration status comes from ESIR (docs/ESIR-v0.2.md): a reader can see
  // which declarations are checked and which are merely registered
  // (`contract`, `store`, `capability`).
  if (!ir) {
    // IR construction is supposed to be total for a parsed program; if it is
    // not, saying so is better than the TypeError this used to throw (which
    // buried the real construct). The program is still checked: the errors
    // above are the answer, and this is a note about the report.
    console.error('  ESIR: construction failed for this program — declaration status is unavailable (this is a bug; rerun with --json for details)');
  }
  for (const d of ir ? statusRows(ir, ast) : []) {
    console.log(`  ${d.kind.padEnd(14)} ${(d.name || '').padEnd(28)} ${d.status}`);
  }
  if (!ir) return;
  const byStatus = countBy(ir.obligations.map((o) => o.status));
  console.log(`  ESIR v${ir.esir}: ${ir.summary.transforms} transform(s), ` +
    `${ir.dependencies.length} dependency edge(s), obligations: ` +
    Object.entries(byStatus).map(([k, v]) => `${v} ${k}`).join(', '));
  // What the static analysis settled, and what it refused to claim. Printed
  // next to the obligation counts because it is the answer to the question the
  // counts raise: "how many of these proofs are open?"
  const proofs = ir.module.proofs;
  if (proofs && proofs.total > 0) {
    const parts = [];
    if (proofs.proved) parts.push(`${proofs.proved} proved`);
    if (proofs.refuted) parts.push(`${proofs.refuted} refuted`);
    if (proofs.open) parts.push(`${proofs.open} open`);
    console.log(`  proofs: ${parts.join(', ')} (interval arithmetic; the runtime check stays)`);
    for (const c of ir.module.contracts) {
      if (c.proof && c.proof.status !== 'open') {
        console.log(`    contract '${c.name}': '${c.proof.subject}' ${c.proof.status} — ${c.proof.domain}`);
      }
    }
    for (const l of ir.module.laws) {
      if (l.proof && l.proof.status !== 'open') {
        console.log(`    law '${l.name}': '${l.proof.subject}' ${l.proof.status} — ${l.proof.domain}`);
      }
    }
  }
  if (ir.module.inert.length) {
    console.log(`  registered but unenforced: ` +
      ir.module.inert.map((i) => `${i.kind}${i.name ? ' ' + i.name : ''}`).join(', '));
  }
  // The native backend decides from the IR, so this answer costs nothing and
  // saves the turn an agent would otherwise spend discovering it at `compile`.
  const native = ir.support.native;
  console.log(native.refused.length
    ? `  native: refuses ${native.refused.join(', ')} — see 'compile --support'`
    : '  native: lowers this program entirely');
}

function countBy(values) {
  const out = {};
  for (const v of values) out[v] = (out[v] || 0) + 1;
  return out;
}

/** Declaration kind/name/status/line rows, shared by `check` text and JSON. */
function statusRows(ir, ast) {
  if (!ir || !ast) return [];
  return ast.decls.map((d) => ({
    kind: d.kind,
    name: d.name || null,
    status: statusForDecl(ir, d),
    line: d.line ?? null,
  }));
}

/** The `check --json` document. One shape for success, failure and parse error. */
function checkPayload(file, ast, ir, diagnostics, warnings, exit) {
  const native = ir ? ir.support.native : null;
  return {
    tool: 'eigenstate',
    version: CLI_VERSION,
    esir: ir ? ir.esir : null,
    file,
    ok: exit === 0,
    exit,
    diagnostics,
    warnings,
    declarations: statusRows(ir, ast),
    obligations: ir ? countBy(ir.obligations.map((o) => o.status)) : {},
    // The discharge records themselves, not only the count: an agent asking
    // "was anything proved, and what stopped the rest" needs the reasons.
    proofs: ir
      ? {
        summary: ir.module.proofs,
        records: [
          ...ir.module.contracts.map((c) => ({ kind: 'contract', name: c.name, function: c.function, ...c.proof })),
          ...ir.module.laws.map((l) => ({ kind: 'law', name: l.name, ...l.proof })),
        ],
      }
      : null,
    native: native
      ? {
        backend: 'native',
        lowers: native.refused.length === 0,
        refused: native.refused,
        lowered: native.lowered,
        inert: native.inert,
      }
      : null,
    summary: {
      declarations: ast ? ast.decls.length : 0,
      transforms: ir ? ir.summary.transforms : 0,
      dependencies: ir ? ir.dependencies.length : 0,
    },
  };
}

function statusForDecl(ir, d) {
  const key = {
    Record: `record:${d.name}`, Space: `space:${d.name}`, Profile: `profile:${d.name}`,
    Fn: `transform:${d.name}`, Task: `transform:${d.name}`,
    Constraint: `constraint:${d.name}`, Cost: `cost:${d.name}`,
  }[d.kind] || (d.kind === 'Eigenstate' ? `search:${d.space}:${d.mode}` : `${d.kind.toLowerCase()}:${d.name}`);
  // No silent default. `|| 'registered'` was here, which meant a declaration
  // whose status the IR did not carry was printed as *registered* — the one
  // status that reads as "parsed and ignored". A missing record is reported as
  // missing; 'unknown' is not a status the lattice has, which is the point.
  return ir.status[key] || 'unknown';
}

async function esirCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  // F6: the classification is data (src/effects.mjs), so the table is a thing
  // you can read without a program — which is what makes "every construct has a
  // disposition" inspectable rather than a claim in a comment.
  if (flags.effects) {
    const table = effectTable();
    // The counts, not only the tables (docs/ESIR-v0.2.md §1.60): `unclassified`
    // is the list that must be empty, and it is recomputed from the grammar on
    // every call rather than written down. `Esir` is the only module that knows
    // the grammar, so it is imported here, not in src/effects.mjs.
    const manifest = effectManifest(GRAMMAR_KINDS);
    if (flags.json) {
      console.log(JSON.stringify({ ...table, manifest }, null, 2));
      return;
    }
    console.log('effect vocabulary (src/effects.mjs; F6 totality checked against the grammar)');
    for (const [name, meta] of Object.entries(table.effects)) {
      const kinds = [
        ...Object.entries(table.statementEffects).filter(([, e]) => e === name).map(([k]) => k),
        ...Object.entries(table.expressionEffects).filter(([, e]) => e === name).map(([k]) => `${k} (expression)`),
      ];
      console.log(`  ${name.padEnd(8)} -> ${meta.sink.padEnd(12)} ${kinds.join(', ') || '(no kind)'}`);
      console.log(`  ${' '.repeat(8)}    ${meta.describe}`);
    }
    console.log(`  pure statements: ${table.pureStatements.join(', ')}`);
    console.log(`  pure expressions: ${table.pureExpressions.join(', ')}`);
    const { grammar, classified, unclassified, sinks } = manifest;
    console.log(`  manifest: ${classified.statements} of ${grammar.statements} statement kind(s) and ` +
      `${classified.expressions} of ${grammar.expressions} expression kind(s) classified, ` +
      `${classified.effects} effect(s) over ${sinks.length} sink(s), ` +
      `${unclassified.length} unclassified (F6: fail-closed, so a non-zero count is an error, not a line)`);
    return;
  }
  if (!files[0]) refuse(flags, 'usage', 'esir: missing <file.es> (or pass --effects for the classification table)');
  const ast = enforceCheck(loadProgram(files[0], flags), files[0], flags);
  const ir = buildEsir(ast, { source: files[0], checked: true });
  if (flags.json) {
    console.log(serializeEsir(ir));
  } else {
    console.log(describeEsir(ir));
  }
}

// M0 slice c: the support matrix is generated, committed, and CI-checked.
// `node bin/eigenstate.mjs support-matrix > docs/SUPPORT-MATRIX.md` refreshes
// it; tests/support_matrix.test.mjs fails when the committed file is stale.
function supportMatrixCmd(args) {
  // It takes no options. It used to ignore every argument it was given, so
  // `support-matrix --json` printed Markdown and exited 0.
  parseFlags(args);
  console.log(renderSupportMatrix());
}

async function lineageCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'lineage: missing <file.es>');
  const ast = enforceCheck(loadProgram(files[0], flags), files[0], flags);
  const lineage = buildLineage(ast);
  if (flags.json) {
    const resolution = flags.resolution ?? 16;
    console.log(JSON.stringify({
      tool: lineage.tool,
      nodes: lineage.nodes.map((n) => ({
        id: n.id, kind: n.kind, name: n.name, self: n.self, closure: n.closure, deps: n.deps,
      })),
      // The key each result is stored under, and the per-declaration digests it
      // folds in (§1.73). The text report printed both; this record printed
      // neither — `digests` was a Map, which JSON.stringify writes as `{}`, and
      // `key` was never added. A caller asking the machine-readable question
      // "under what key is this search cached, and what is in the key" got an
      // empty object and no answer.
      searches: lineage.searches.map((s) => ({
        id: s.id,
        space: s.space,
        key: searchKey(s, { resolution }),
        closure: s.closure,
        digests: Object.fromEntries(s.digests),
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

// ---------------------------------------------------------------------------
// Offline I7 candidate journal. These commands compose the promotion module;
// they do not add a new .es construct or change interpreter/native semantics.
// ---------------------------------------------------------------------------

function promotionDirectory(flags) {
  const dir = flags.promotion || flags.store;
  if (!dir) refuse(flags, 'usage', 'promotion: missing --promotion <dir>');
  return dir;
}

function readCandidateJson(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new PromotionError(`candidate: cannot read a valid JSON artifact '${file}': ${e.message}`);
  }
  // `promote` read `candidate.admission` before anything validated the shape, so
  // a file containing `null` — or a number, or a string — died with
  // `TypeError: Cannot read properties of null` and a stack trace instead of a
  // refusal (§1.76). A candidate is a JSON object; say so, by name.
  const shape = parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PromotionError(`candidate: '${file}' is ${shape}, not a JSON object; a candidate artifact is an object with at least 'kind' and 'payload'`);
  }
  return parsed;
}

function promotionFailure(e, flags) {
  if (e && e.name === 'PromotionError') refuse(flags, 'promotion', e.message);
  throw e;
}

function printPromotionResult(result, flags) {
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${result.status}: ${result.candidate}`);
  if (result.current !== undefined) console.log(`  current: ${result.current ?? '(none)'}`);
  if (result.path) console.log(`  artifact: ${result.path}`);
  if (result.realizationPath) console.log(`  realization: ${result.realizationPath}`);
  if (result.entry) {
    console.log(`  log: record ${result.entry.seq}, ${result.entry.op}, head ${result.entry.digest}`);
    console.log(`  admission: ${result.entry.admission.by}: ${result.entry.admission.reason}`);
  }
}

async function candidateCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'candidate: missing <file.json>');
  const dir = promotionDirectory(flags);
  try {
    const store = openPromotion(dir);
    const record = store.writeCandidate(readCandidateJson(files[0]));
    const result = { status: 'recorded', candidate: record.id, path: store.candidatePath(record.id) };
    if (record.payload) result.realizationPath = store.realizationPath(record.id);
    printPromotionResult(result, flags);
  } catch (e) { promotionFailure(e, flags); }
}

async function promoteCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'promote: missing <file.json>');
  const dir = promotionDirectory(flags);
  try {
    const candidate = readCandidateJson(files[0]);
    const admission = flags.by !== undefined || flags.reason !== undefined
      ? { decision: 'promote', by: flags.by, reason: flags.reason }
      : candidate.admission;
    const store = openPromotion(dir);
    // A representation candidate promotes only with a named, shipped
    // executable verifier (src/representation.mjs); without one it stays a
    // hypothesis and validatePromotion refuses it by name.
    let verifyWitness;
    if (flags.witnessVerifier !== undefined) {
      try { verifyWitness = witnessVerifierByName(flags.witnessVerifier); }
      catch (e) { refuse(flags, 'usage', `promote: ${e.message}`); }
    }
    const result = await store.promote({ ...candidate, admission }, verifyWitness ? { verifyWitness } : {});
    printPromotionResult(result, flags);
  } catch (e) { promotionFailure(e, flags); }
}

async function rollbackCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'rollback: missing <candidate-id>');
  const dir = promotionDirectory(flags);
  try {
    let id = files[0];
    // A JSON path is accepted as a convenience; the journal still uses only
    // the content-derived id, never a filename supplied by the caller.
    if (!/^[0-9a-f]{64}$/.test(id) && existsSync(id)) id = candidateDigest(readCandidateJson(id));
    const store = openPromotion(dir);
    const result = await store.rollback(id, {
      admission: { decision: 'rollback', by: flags.by, reason: flags.reason },
    });
    printPromotionResult(result, flags);
  } catch (e) { promotionFailure(e, flags); }
}

async function verifyCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  const dir = flags.promotion || files[0] || flags.store;
  if (!dir) refuse(flags, 'usage', 'verify: missing <promotion-dir>');
  try {
    const store = openPromotion(dir);
    const state = store.replay();
    const result = {
      ok: true,
      format: 'eigenstate-promotion-replay-v1',
      dir: store.dir,
      records: state.records,
      head: state.head,
      current: state.current,
      entries: state.entries,
    };
    if (flags.execute) {
      if (!state.current) throw new PromotionError('verify --execute: the journal has no current candidate');
      const candidate = store.readCandidate(state.current);
      const behavior = await verifyCandidateBehavior(candidate, {
        backend: flags.backend,
        resolution: flags.resolution,
      });
      if (!behavior) throw new PromotionError('verify --execute: the current candidate has no behavior evidence');
      result.behavior = behavior;
    }
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`promotion journal: ${state.records} record(s), head ${state.head}`);
    console.log(`  current: ${state.current ?? '(none)'}`);
    for (const entry of state.entries) {
      console.log(`  ${entry.seq}. ${entry.op} ${entry.candidate} ← ${entry.previous ?? '(none)'}`);
      console.log(`     ${entry.admission.by}: ${entry.admission.reason}`);
    }
    if (result.behavior) console.log(`  behavior: pass (${result.behavior.backend}, resolution ${result.behavior.resolution})`);
  } catch (e) { promotionFailure(e, flags); }
}

async function solveCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'solve: missing <file.es>');
  const ast = enforceCheck(loadProgram(files[0], flags), files[0], flags);
  let report;
  try {
    report = await evaluateProgram(ast, {
      resolution: flags.resolution ?? 16,
      source: files[0],
      storeDir: flags.store || null,
      cache: flags.cache || null,
      constraintReuse: flags.constraintReuse,
      nodeMemo: flags.nodeMemo,
    });
  } catch (e) {
    if (e && e.name === 'CacheError') refuse(flags, 'cache', e.message);
    throw e;
  }
  if (flags.json && report.errors.length > 0) {
    // A failed search under `solve --json` printed `[]` on stdout and the reason
    // in English on stderr: a machine caller saw an empty list where `run --json`
    // saw a report carrying `errors`. One document, with the reason inside it
    // (§1.74). The success shape stays the array it has always been.
    refuse(flags, 'runtime', report.errors[0], 1, {
      file: files[0], errors: report.errors, eigenstates: report.eigenstates,
    });
  }
  if (flags.json) {
    console.log(JSON.stringify(report.eigenstates, null, 2));
  } else if (!flags.quiet) {
    // `--quiet` prints only what the program itself printed. It used to be
    // ignored entirely here, so `solve --quiet` printed the whole report.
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
        // `c.gap` is `null` when the search has no incumbent (docs/ESIR-v0.2.md
        // §1.52): a record says "no gap was proven", not "the gap is Infinity".
        console.log(`  certified: ${c.status}, proven gap ${c.gap === null ? 'none' : c.gap} (tolerance ${c.tolerance}), ` +
          `${c.boxes} box(es), ${c.splits} split(s), ${c.evaluated} exact evaluation(s)`);
        // What the gap is *for*: a bound on the space in the objective's own
        // units (docs/ESIR-v0.2.md §1.59). A gap is the distance from the answer
        // to the best the search can rule out, so a reader can see the claim as a
        // number — `min >= 1.8972…` — instead of subtracting it themselves. It is
        // printed only when there is an answer to bound.
        if (es.eigenstates.length > 0 && Number.isFinite(c.gap)) {
          const value = es.eigenstates[0].objective;
          const bound = c.direction === 'maximize' ? value + c.gap : value - c.gap;
          const word = c.direction === 'maximize' ? 'above' : 'below';
          console.log(`  bound: no configuration is ${word} ${bound} ` +
            `(${c.remaining} box(es) still open)`);
        }
        console.log(`  claim: ${c.claim}`);
        // Which pass each constraint got, so a bisection-only constraint is
        // visible in the report and not only in the record (ESIR §1.48).
        if (c.narrowing && c.narrowing.length > 0) {
          console.log(`  narrowing: ${c.narrowing.map((n) => `${n.constraint}(${n.method})`).join(', ')}, ` +
            `${c.narrowed} halving(s), ${c.revised} revision(s)`);
        }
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
    // Only when the program really declares none: a search that *failed* (a
    // crossed budget, an infeasible space) also leaves `eigenstates` empty, and
    // telling the author there is no search in their file is the wrong sentence
    // in the one case they are already debugging. The error follows on stderr.
    if (report.eigenstates.length === 0 && report.errors.length === 0) {
      console.log('(no eigenstate directives found)');
    }
  }
  if (report.errors.length > 0) {
    // A runtime error under `solve` was invisible: the loop above prints
    // searches, not errors, and this then exited 1 with nothing on stderr. A
    // crossed budget, a false contract clause and an infeasible search all
    // arrived as a bare exit code. The reason goes to stderr in every mode,
    // including --quiet; under --json the refusal record above already carries
    // it, so nothing is written twice.
    for (const e of report.errors) console.error(e);
    process.exit(1);
  }
}

async function measureCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'measure: missing <file.es>');
  let descriptor;
  try { descriptor = backendByName(flags.backend); }
  catch (e) { refuse(flags, 'usage', `measure: ${e.message}`); }
  const backend = descriptor.name;
  const profile = flags.profile || 'default';
  const runs = flags.runs ?? 5;
  const resolution = flags.resolution ?? 16;
  const workDir = flags.out || mkdtempSync(join(tmpdir(), 'es-measure-'));
  mkdirSync(workDir, { recursive: true });
  const ast = enforceCheck(loadProgram(files[0], flags), files[0], flags);
  try {
    const emitted = descriptor.emit(ast, {
      resolution, source: files[0], constraintReuse: flags.constraintReuse,
      ...(backend === 'rust' ? { storeDir: flags.store || null } : {}),
    });
    const rustSrc = backend === 'rust' ? emitted : null;
    const cSrc = backend === 'c' ? emitted : null;
    const result = await measureCompiled({
      rustSrc, cSrc, backend, profile, workDir, runs, resolution,
      captureOutput: true,
    });
    // ---- energy: a counter or a refusal, never an estimate ----------------
    // `--energy` is a separate pass over the same binary because the counter
    // has to be read immediately around each execution; `measureCompiled` has
    // already run and reported the timing pass. An unreadable counter is a
    // refusal with the paths that were probed (exit 1) rather than a record
    // with `null` joules that a reader could mistake for "zero energy".
    if (flags.energy) {
      const probe = probeEnergyCounter();
      result.energy = await measureEnergy({
        probe,
        runs,
        idleWindowMs: flags.idleMs ?? 1000,
        runOne: async () => {
          const run = await runMeasured(result.binary, {});
          if (run.status !== 0) {
            throw new Error(`energy measurement run failed with status ${run.status}: ${run.stderr || run.stdout}`);
          }
          return { durationMs: run.durationMs };
        },
      });
      if (!result.energy.available) {
        const reasons = probe.probed.map((entry) => `${entry.path}: ${entry.status}${entry.reason ? ` (${entry.reason})` : ''}`);
        // One document under `--json`: the probe travels inside the refusal
        // record. Printing the measurement document and then the refusal gave a
        // caller two JSON documents back to back, and only the second one was
        // the verdict.
        refuse(flags, 'energy', 'ENERGY UNMEASURABLE: no readable energy counter on this host, so no joules are reported. '
          + 'Probed: ' + reasons.join('; ')
          + `. Point ${ENERGY_ROOT_ENV} at a counter tree to read a different root (the record then says provenance "injected-root").`,
        1, { probed: probe.probed });
      }
    }
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`measurement: ${files[0]} (${backend}, ${profile}, ${runs} run(s))`);
      console.log(`  time: median ${result.time.median.toFixed(2)} ms; samples ${result.time.samples.map((n) => n.toFixed(2)).join(', ')} ms`);
      console.log(`  peak RSS: ${result.memory.peak_rss_bytes === null ? 'unavailable' : `${result.memory.peak_rss_bytes} bytes`}`);
      for (const def of result.footprint.definitions) {
        console.log(`  ${def.definition}: ${def.bytes === null ? 'unavailable' : `${def.bytes} bytes`} (${def.status})`);
      }
      if (result.energy) {
        const e = result.energy;
        console.log(e.status === 'measured' || e.status === 'partially_measured'
          ? `  energy: median ${e.joules_median.toExponential(3)} J +/- ${e.joules_uncertainty.toExponential(2)} J (${e.measured_runs}/${e.runs} runs above the counter and idle noise; sensor ${e.sensor.kind} ${e.sensor.name || e.sensor.zone} at ${e.sensor.path})`
          : `  energy: ${e.status} — the counter did not move beyond its resolution/idle noise, so no joules are reported (${e.runs} run(s), sensor ${e.sensor.kind} at ${e.sensor.path})`);
        console.log(`  energy provenance: ${e.provenance}${e.root ? ` (root ${e.root})` : ''}; ${e.non_claim}`);
      }
      console.log(`  workspace: ${workDir}`);
    }
  } catch (e) {
    refuse(flags, 'measure', `MEASURE FAILED: ${e.message}`);
  }
}

async function compileCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) refuse(flags, 'usage', 'compile: missing <file.es>');
  // The node-level memo (src/node-memo.mjs) is an interpreter mechanism: a
  // compiled search evaluates each expression node once because the code is
  // straight-line. Accepting the flag here would imply native parity that does
  // not exist, so it is refused rather than ignored.
  if (flags.nodeMemo === false) {
    refuse(flags, 'usage', 'compile: --no-node-memo applies to the interpreter; the compiled backends evaluate each node once by construction');
  }
  let descriptor;
  try { descriptor = backendByName(flags.backend); }
  catch (e) { refuse(flags, 'usage', `compile: ${e.message}`); }
  const backend = descriptor.name;
  const ast = loadProgram(files[0], flags);
  if (flags.support) {
    // ESIR v0.2: a backend's supported subset is data, printed by
    // `eigenstate compile`, not a prose promise. This prints exactly the
    // decision the compiler will act on.
    const checked = enforceCheck(ast, files[0], flags);
    const ir = buildEsir(checked, { source: files[0], checked: true });
    // The subset is per backend, and so is the answer: asking about C must not
    // print the Rust table (nor the other way round).
    const support = ir.support[descriptor.supportKey];
    const native = support;
    if (flags.json) {
      console.log(JSON.stringify({
        tool: 'eigenstate', version: CLI_VERSION, esir: ir.esir, file: files[0],
        backend: descriptor.name,
        lowers: native.refused.length === 0,
        lowered: native.lowered,
        inert: native.inert,
        refused: native.refused,
      }, null, 1));
      return;
    }
    console.log(`native backend (${backend}) on ${files[0]}:`);
    console.log(`  lowers:          ${native.lowered.join(', ')}`);
    console.log(`  inert:           ${native.inert.join(', ')}`);
    console.log(native.refused.length
      ? `  refuses by name: ${native.refused.join(', ')}`
      : `  refuses by name: (nothing: this program is fully lowered)`);
    return;
  }
  const resolution = flags.resolution ?? 16;
  if (backend === 'c') {
    if (flags.emitRust) {
      refuse(flags, 'usage', 'compile: --emit-rust writes Rust; use --emit-c with --backend c');
    }
    let cSrc;
    try {
      cSrc = descriptor.emit(ast, {
        resolution, source: files[0], constraintReuse: flags.constraintReuse, evidence: flags.evidence,
        // A store's log directory is baked into the binary exactly as it is for
        // the Rust backend, so `--store` means the same thing on both.
        storeDir: flags.store || null,
      });
    } catch (e) {
      refuse(flags, 'compile', `COMPILE FAILED: ${e.message}`);
    }
    if (flags.emitC) {
      writeFileSync(flags.emitC, cSrc);
      console.log(`Generated C source: ${flags.emitC}`);
    }
    const outC = flags.out || 'eigenstate-cbin';
    try {
      const result = descriptor.build(cSrc, { out: outC, profile: flags.profile || 'default' });
      console.log(`Compiled ${files[0]} -> ${result.binary} (${result.bytes} bytes, resolution ${resolution})`);
      console.log(`  cc: ${result.ccVersion}`);
      console.log(`  generated source: ${result.source}`);
    } catch (e) {
      refuse(flags, 'compile', `COMPILE FAILED: ${e.message}`);
    }
    return;
  }
  let rustSrc;
  try {
    rustSrc = descriptor.emit(ast, { resolution, source: files[0], storeDir: flags.store || null, constraintReuse: flags.constraintReuse, evidence: flags.evidence });
  } catch (e) {
    refuse(flags, 'compile', `COMPILE FAILED: ${e.message}`);
  }
  if (flags.emitRust) {
    writeFileSync(flags.emitRust, rustSrc);
    console.log(`Generated Rust source: ${flags.emitRust}`);
  }
  const out = flags.out || 'eigenstate-bin';
  try {
    const result = descriptor.build(rustSrc, { out, profile: flags.profile || 'default' });
    console.log(`Compiled ${files[0]} -> ${result.binary} (${result.bytes} bytes, resolution ${resolution})`);
    console.log(`  rustc: ${result.rustcVersion} (via ${result.toolchainVia})`);
    console.log(`  generated source: ${result.source}`);
  } catch (e) {
    refuse(flags, 'compile', `COMPILE FAILED: ${e.message}`);
  }
}

/**
 * `eigenstate ontology` — validate a document against the L4 interface, or print
 * the interface itself.
 *
 * The verb exists so the interface is inspectable and its refusals are reachable
 * from the command line; it deliberately does nothing else. There is no engine
 * that consumes a validated ontology, which is why the report ends with the
 * capability table (all false) rather than with a result.
 */
function ontologyCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  if (!files[0]) {
    const described = describeOntology();
    if (flags.json) {
      console.log(JSON.stringify({ tool: 'eigenstate', version: CLI_VERSION, ontology: described }, null, 1));
      return;
    }
    console.log(`ontology interface ${described.format} v${described.version} — ${described.status}`);
    console.log('  kinds:');
    for (const [kind, sentence] of Object.entries(described.kinds)) console.log(`    ${kind.padEnd(10)} ${sentence}`);
    console.log(`  attribute types: ${described.attributeTypes.join(', ')}`);
    console.log('  capabilities:');
    for (const [name, value] of Object.entries(described.capabilities)) {
      console.log(`    ${name.padEnd(22)} ${value ? 'yes' : 'no'}`);
    }
    console.log(`  consumes:    ${described.consumes}`);
    console.log('  refuses:');
    for (const sentence of Object.values(described.refuses)) console.log(`    ${sentence}`);
    console.log(`  exit criterion: ${described.exitCriterion}`);
    return;
  }
  const file = files[0];
  let document;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    refuse(flags, 'ontology', `ONTOLOGY REFUSED: ${file}: ${e.message}`);
  }
  try {
    const loaded = loadOntology(document);
    if (flags.json) {
      console.log(JSON.stringify({
        tool: 'eigenstate', version: CLI_VERSION, file,
        format: loaded.format, version: loaded.version, name: loaded.name,
        digest: loaded.digest, status: loaded.status, capabilities: loaded.capabilities,
        counts: {
          entities: loaded.entities.length,
          attributes: loaded.attributes.length,
          relations: loaded.relations.length,
          processes: loaded.processes.length,
        },
      }, null, 1));
      return;
    }
    console.log(`ontology ${loaded.name} — ${loaded.format} v${loaded.version} (${loaded.status})`);
    console.log(`  digest:     ${loaded.digest}`);
    console.log(`  declares:   ${loaded.entities.length} entit(ies), ${loaded.attributes.length} attribute(s), ${loaded.relations.length} relation(s), ${loaded.processes.length} process(es)`);
    console.log(`  consumes:   ${describeOntology().consumes}`);
    console.log('  capabilities: none (no reasoning, no inference, no effect on any search)');
  } catch (e) {
    if (!(e instanceof OntologyError)) throw e;
    refuse(flags, 'ontology', `ONTOLOGY REFUSED: ${e.code}: ${e.message}`);
  }
}

async function doctorCmd(args) {
  const { flags } = parseFlags(args);
  const toolchain = backendByName('rust').detect();
  const cc = backendByName('c').detect();
  const { BACKEND_SUPPORT } = await import('../src/esir.mjs');
  const native = BACKEND_SUPPORT.native;
  const cBackend = BACKEND_SUPPORT.c;
  const examples = existsSync(new URL('../examples', import.meta.url))
    ? readdirSync(new URL('../examples', import.meta.url)).filter((f) => f.endsWith('.es')).sort()
    : [];
  const payload = {
    tool: 'eigenstate',
    version: CLI_VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    interpreter: 'ready',
    esir: ESIR_VERSION,
    toolchain: toolchain
      ? { rustc: toolchain.rustc, version: toolchain.version, via: toolchain.via }
      : null,
    native: {
      available: Boolean(toolchain),
      backend: 'rust',
      // The record's field is `loweredSummary`; reading `lowered` (which never
      // existed) meant this answer silently fell back to a hardcoded list and
      // reported seven kinds however many the backend had gained — `service`
      // was the one that made the staleness visible (docs/ESIR-v0.2.md §1.39).
      lowers: native.loweredSummary,
      inert: native.inert,
      refuses: [...Object.values(native.refusedKinds), ...Object.values(native.refusedBuiltins),
        ...Object.values(native.refusedStrategies)].sort(),
    },
    c: {
      available: Boolean(cc),
      backend: 'c',
      cc: cc ? cc.cc : null,
      version: cc ? cc.version : null,
      lowers: cBackend.loweredSummary,
      refuses: [...Object.values(cBackend.refusedKinds), ...Object.values(cBackend.refusedBuiltins),
        ...Object.values(cBackend.refusedStrategies)].sort(),
    },
    // Energy is reported here for the same reason the toolchains are: whether a
    // measurement is possible on this host is a property of the host, and a user
    // asking for joules deserves to know before running anything.
    energy: (() => {
      const probe = probeEnergyCounter();
      return {
        available: probe.available,
        sensor: probe.sensor
          ? { kind: probe.sensor.kind, zone: probe.sensor.zone ?? null, name: probe.sensor.name ?? null, path: probe.sensor.path }
          : null,
        probed: probe.probed,
        command: 'node bin/eigenstate.mjs measure <file.es> --energy',
      };
    })(),
    loops: {
      check: 'node bin/eigenstate.mjs check <file.es> --json',
      solve: 'node bin/eigenstate.mjs solve <file.es>',
      compile: 'node bin/eigenstate.mjs compile <file.es> --out /tmp/app',
      fast: 'npm run test:fast',
      full: 'npm test',
    },
    examples,
  };
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 1));
    return;
  }
  console.log(`eigenstate ${CLI_VERSION} · node ${process.version} · ${payload.platform}`);
  console.log(`  interpreter:     ready (reference semantics)`);
  console.log(`  ESIR:            v${ESIR_VERSION}`);
  console.log(toolchain
    ? `  rustc:           ${toolchain.version} (via ${toolchain.via})`
    : `  rustc:           not found — native compile unavailable (npm ci, or install Rust)`);
  console.log(`  native backend:  ${toolchain ? 'ready' : 'unavailable'} (rust)`);
  console.log(`  c backend:       ${cc ? `ready (${cc.cc})` : 'unavailable — install cc, gcc or clang'}`);
  console.log(payload.energy.available
    ? `  energy:          counter readable (${payload.energy.sensor.kind} ${payload.energy.sensor.name || payload.energy.sensor.zone} at ${payload.energy.sensor.path})`
    : '  energy:          unmeasurable here — no readable energy counter (measure --energy prints the paths it probes)');
  console.log(`  lowers:          ${payload.native.lowers.join(', ')}`);
  console.log(`  refuses by name: ${payload.native.refuses.join(', ')}`);
  console.log(`  fast loop:       npm run test:fast`);
  console.log(`  full suite:      npm test`);
  console.log(`  examples:        ${examples.length} file(s) in examples/`);
  console.log(`  next:            node bin/eigenstate.mjs guide start`);
}

function guideCmd(args) {
  const { flags, files } = parseFlags(args);
  if (refuseUnknownFlags(flags)) process.exit(2);
  const name = files[0];
  if (!name) {
    if (flags.json) {
      console.log(JSON.stringify({ tool: 'eigenstate', topics: guideIndex() }, null, 1));
      return;
    }
    console.log('eigenstate guide — one topic at a time:');
    for (const t of guideIndex()) console.log(`  ${t.name.padEnd(12)} ${t.title}`);
    console.log('\nUsage: node bin/eigenstate.mjs guide <topic>   (--json for records)');
    return;
  }
  const topic = guide(name);
  if (!topic) {
    refuse(flags, 'usage', `guide: unknown topic '${name}'; available: ${guideIndex().map((t) => t.name).join(', ')}`);
    process.exit(1);
  }
  if (flags.json) {
    console.log(JSON.stringify({ tool: 'eigenstate', ...topic }, null, 1));
    return;
  }
  console.log(topic.body);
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
      if (es.certified) {
        const c = es.certified;
        // The gap as a number the reader can hold (docs/ESIR-v0.2.md §1.59):
        // `gap 9.93e-5` is a distance, and the claim is a bound. Printing the
        // bound it implies costs one line and stops the subtraction from being
        // the reader's job. Only when there is a returned point to bound.
        if (es.eigenstates.length > 0 && Number.isFinite(c.gap)) {
          const bound = c.direction === 'maximize'
            ? es.eigenstates[0].objective + c.gap
            : es.eigenstates[0].objective - c.gap;
          console.log(`    bound: no configuration is ${c.direction === 'maximize' ? 'above' : 'below'} ${bound} ` +
            `(${c.remaining} box(es) still open)`);
        }
        console.log(`    proof: ${c.claim}`);
      }
      if (es.certified && es.certified.narrowing && es.certified.narrowing.length > 0) {
        console.log(`    narrowing: ${es.certified.narrowing.map((n) => `${n.constraint}(${n.method})`).join(', ')}`);
      }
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
