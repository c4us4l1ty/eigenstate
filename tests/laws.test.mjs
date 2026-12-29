// Laws (invariant I1, third kind): a named predicate both engines evaluate.
//
// Before this slice `law conservation { energy = mu tolerance 1e-9 }` was
// parsed, printed as `registered` and ignored — the status table said so and the
// declaration did nothing. It now has one enforceable form,
//
//     law L { invariant { <predicate over cfg> } }
//
// which is a *named predicate*: any search that lists `L` in `subject to [...]`
// only returns configurations where it holds, evaluated in the interpreter and
// in the emitted binary. Nothing proves it, and the IR says so twice: a
// `law_invariant` obligation discharged by both engines, and a `proof`
// obligation that stays `registered` with no discharger.
//
// The tests are the exit evidence for the kind: acceptance, every refusal, both
// engines agreeing on the returned configuration and on the evidence record, and
// the IR status that makes the acceptance provable without reading the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, describeEsir } from '../src/esir.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-law-'));
const toolchain = detectRustc();

// 17 sampled points per real dimension, so these spaces have small exact counts
// and the admissible number can be asserted rather than bounded.
const SPACE = 'space s { x: real in [0.0, 1.0] }\n';
const SEARCH = 'eigenstate { space s subject to [half] minimize cfg.x mode one }\n';
const HALF = 'law half { invariant { cfg.x <= 0.5 } }\n';

function check(src) {
  const ast = parse(src);
  const report = checkProgram(ast);
  return { ast, report, codes: report.diagnostics.map((d) => d.code) };
}

function accepted(src) {
  const { ast, report } = check(src);
  assert.deepEqual(report.diagnostics, [], `expected acceptance, got ${JSON.stringify(report.diagnostics)}`);
  return ast;
}

function refused(src, code, pattern) {
  const { report } = check(src);
  const hit = report.diagnostics.find((d) => d.code === code && (!pattern || pattern.test(d.message)));
  assert.ok(hit, `expected ${code}${pattern ? ` matching ${pattern}` : ''}, got ${JSON.stringify(report.diagnostics)}`);
}

function write(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

function runInterp(file) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--json'], { encoding: 'utf8' });
}

function interpJson(file) {
  const out = runInterp(file);
  const at = out.stdout.indexOf('{');
  assert.ok(at >= 0, `no JSON from the interpreter:\n${out.stdout}\n${out.stderr}`);
  return JSON.parse(out.stdout.slice(at));
}

function buildNative(name, src) {
  const rust = compileRust(parse(src), { source: name });
  return compileNative(rust, { out: join(work, name) }).binary;
}

function nativeJson(bin) {
  const out = spawnSync(bin, ['--json'], { encoding: 'utf8' });
  const at = out.stdout.indexOf('{');
  assert.ok(at >= 0, `no JSON from the binary:\n${out.stdout}\n${out.stderr}`);
  return JSON.parse(out.stdout.slice(at));
}

// ---------------------------------------------------------------------------
// Declaration rules: what a law may say, and what is refused
// ---------------------------------------------------------------------------

test('law: the invariant form is accepted, alone and with subject-to', () => {
  accepted(`${HALF}${SPACE}${SEARCH}fn main { print "m" }`);
  // `over cfg` is the same thing written out; a law may read the profile fields
  // of the search that names it.
  accepted('law half { invariant over cfg { cfg.x <= 0.5 } }\n' + SPACE + SEARCH + 'fn main { print "m" }');
  accepted(`profile p { cap: real = 0.25 }\nlaw half { invariant { cfg.x <= profile.cap } }\n${SPACE}`
    + 'eigenstate { space s profile p subject to [half] minimize cfg.x mode one }\nfn main { print "m" }');
});

test('law: a law with no invariant both engines can check is refused', () => {
  // The old equation form: parsed, recorded, evaluated by nothing.
  refused(`law conservation { energy = mu tolerance 1e-9 }\n${SPACE}${SEARCH}fn main { print "m" }`,
    'ES0404', /nothing evaluates an equation form/);
  // A two-state invariant is a statement about a stepper; nothing here proves it.
  refused(`law conservation { invariant over (s, s2) { s.x == s2.x } }\n${SPACE}${SEARCH}fn main { print "m" }`,
    'ES0404', /two-state invariant/);
  // `over` names the configuration, not something else.
  refused(`law half { invariant over thing { cfg.x <= 0.5 } }\n${SPACE}${SEARCH}fn main { print "m" }`,
    'ES0404', /evaluated over 'cfg'/);
  accepted(`law half { invariant { cfg.x <= 0.5 } }\n${SPACE}${SEARCH}fn main { print "m" }`);
});

test('law: a law no search names constrains nothing, so it is refused', () => {
  refused(`${HALF}${SPACE}eigenstate { space s minimize cfg.x mode one }\nfn main { print "m" }`,
    'ES0404', /no search names it/);
});

test('law: the invariant must be a boolean predicate over cfg', () => {
  refused('law half { invariant { cfg.x } }\n' + SPACE + SEARCH + 'fn main { print "m" }',
    'ES0301', /expected bool/);
  refused('law half { invariant { cfg.nope <= 0.5 } }\n' + SPACE + SEARCH + 'fn main { print "m" }',
    'ES0205', /cfg has no dimension 'nope'/);
});

test('law: names are one namespace with constraints, and duplicates are refused', () => {
  refused(`constraint half { cfg.x > 0.0 }\n${HALF}${SPACE}${SEARCH}fn main { print "m" }`,
    'ES0205', /a law and a constraint are both named predicates/);
  refused(`${HALF}${HALF}${SPACE}${SEARCH}fn main { print "m" }`, 'ES0205', /duplicate law/);
});

// ---------------------------------------------------------------------------
// Enforcement: the same predicate, the same answer, in both engines
// ---------------------------------------------------------------------------

test('law: the predicate decides which configurations can be returned', () => {
  const src = `${HALF}${SPACE}${SEARCH}fn main { print "m" }`;
  const file = write('half', src);
  const report = interpJson(file).eigenstates[0];
  // x = 0, 0.0625, … , 0.5 — nine of seventeen points.
  assert.equal(report.considered, 17);
  assert.equal(report.admissible, 9);
  assert.equal(report.returned, 1);
  assert.equal(report.eigenstates[0].config.x, 0);
});

test('law: without the law the same space admits every point', () => {
  // The control: the drop from 17 to 9 admissible is the law, not the space.
  const src = `${SPACE}eigenstate { space s minimize cfg.x mode one }\nfn main { print "m" }`;
  const report = interpJson(write('nolaw', src)).eigenstates[0];
  assert.equal(report.admissible, 17);
});

test('law: the invariant reaches the evidence record, named as a law', () => {
  const report = interpJson(write('evidence', `${HALF}${SPACE}${SEARCH}fn main { print "m" }`));
  const results = report.eigenstates[0].eigenstates[0].evidence.constraint_results;
  assert.equal(results.length, 1);
  assert.equal(results[0].constraint, 'half');
  // A law is not a `constraint` declaration, and the record must not imply one.
  assert.equal(results[0].origin, 'law');
  assert.equal(results[0].checks[0].check, 'cfg.x <= 0.5');
  assert.equal(results[0].checks[0].satisfied, true);
  assert.equal(report.eigenstates[0].eigenstates[0].evidence.granularity, 'full');
});

test('law: a law that admits nothing is reported as such, identically in both engines', () => {
  // An over-tight law is not an error: the search runs, visits every
  // configuration, and reports that none of them satisfied the invariant. The
  // number is the honest output — a law that silently disappeared, or an engine
  // that invented an answer to avoid saying zero, would both be worse.
  const src = 'law half { invariant { cfg.x > 1.0 } }\n' + SPACE + SEARCH + 'fn main { print "m" }';
  const file = write('empty', src);
  const interp = interpJson(file).eigenstates[0];
  assert.equal(interp.considered, 17);
  assert.equal(interp.admissible, 0);
  assert.equal(interp.returned, 0);
  if (!toolchain) return;
  const native = spawnSync(buildNative('empty', src), ['--json'], { encoding: 'utf8' });
  const search = JSON.parse(native.stdout.slice(native.stdout.indexOf('{')));
  assert.equal(search.considered, interp.considered);
  assert.equal(search.admissible, 0);
  assert.equal(search.returned, 0);
});

test('law: both engines return the same configuration and the same evidence', () => {
  // Different shape from SPACE: an integer space plus a profile read, so the
  // predicate is not a single comparison on one field.
  const src = `profile bounds { cap: real = 2.0 }
law inside { invariant { cfg.n <= profile.cap } }
space t { n: int in [1, 4] }
eigenstate { space t profile bounds subject to [inside] maximize cfg.n as top mode one }
fn main { print "m" }
`;
  const file = write('parity', src);
  const interp = interpJson(file).eigenstates[0];
  assert.equal(interp.admissible, 2);
  assert.equal(interp.eigenstates[0].config.n, 2);
  if (!toolchain) return;
  // The binary prints the search object at the top level (one process, one
  // program), where the interpreter nests it under `eigenstates`.
  const native = nativeJson(buildNative('parity', src));
  assert.equal(native.admissible, interp.admissible);
  assert.deepEqual(native.eigenstates[0].config, interp.eigenstates[0].config);
  assert.deepEqual(native.eigenstates[0].constraint_results, interp.eigenstates[0].evidence.constraint_results);
});

test('law: a law and a constraint on the same search are both enforced', () => {
  const src = `constraint positive { cfg.x > 0.0 }
${HALF}space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [positive, half] minimize cfg.x mode one }
fn main { print "m" }
`;
  const report = interpJson(write('both', src)).eigenstates[0];
  // 0 is excluded by the constraint, so the law's nine points become eight.
  assert.equal(report.admissible, 8);
  assert.equal(report.eigenstates[0].config.x > 0, true);
  const origins = report.eigenstates[0].evidence.constraint_results.map((r) => `${r.origin}:${r.constraint}`);
  assert.deepEqual(origins, ['constraint:positive', 'law:half']);
});

// ---------------------------------------------------------------------------
// The IR: acceptance is provable from status, not from the source
// ---------------------------------------------------------------------------

test('law: ESIR records the invariant, its status, and the proof it does not discharge', () => {
  const ast = accepted(`${HALF}${SPACE}${SEARCH}fn main { print "m" }`);
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.status['law:half'], 'runtime_checked');
  assert.equal(ir.status['constraint:half'], undefined, 'a law is not reported as a constraint declaration');
  assert.deepEqual(ir.module.laws.map((l) => [l.name, l.invariant, l.namedBy]), [['half', 'cfg.x <= 0.5', ['s']]]);
  // One shape for predicates: the law is in module.constraints with its origin.
  const predicate = ir.module.constraints.find((c) => c.name === 'half');
  assert.equal(predicate.origin, 'law');
  assert.deepEqual(predicate.predicates.map((p) => p.text), ['cfg.x <= 0.5']);
  const inv = ir.obligations.find((o) => o.kind === 'law_invariant');
  assert.deepEqual([inv.status, inv.discharger], ['runtime_checked', 'both_engines']);
  // `cfg.x <= 0.5` over [0, 1] is true for some configurations and false for
  // others, so no proof exists to have — and the record says why rather than
  // claiming a discharge (docs/ESIR-v0.2.md §1.22).
  const proof = ir.obligations.find((o) => o.kind === 'proof');
  assert.deepEqual([proof.status, proof.discharger], ['registered', 'none']);
  assert.match(proof.note, /not proved: /);
  assert.match(proof.note, /not enough to decide/);
  assert.equal(ir.module.laws[0].proof.status, 'open');
  assert.deepEqual(ir.module.inert, [], 'a law is enforced, so nothing is inert here');
  assert.deepEqual(ir.support.native.refused, []);
  assert.match(describeEsir(ir), /1 law\(s\)/);
});

test('law: the generated Rust carries the predicate as a check function', () => {
  const rust = compileRust(parse(`${HALF}${SPACE}${SEARCH}fn main { print "m" }`), { source: 'half.es' });
  assert.match(rust, /fn eig_check_0_half_0\(/);
  assert.match(rust, /fn eig_constraint_0_half\(/);
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test('law: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
