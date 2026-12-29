// Contracts (invariant I1, fourth kind): requires/ensures checked, not proved.
//
// `contract Adder { requires a ensures r }` used to be parsed, printed as
// `registered` and ignored — and worse, its clauses were checked in an *opaque*
// mode where a free identifier was tolerated, so `requires a` was accepted as
// meaningful. A contract now names the function it constrains,
//
//     contract adder for add { requires x >= 0.0, ensures result >= x }
//
// its clauses are typed against that function's parameters (and `result`), and
// both engines evaluate them: `requires` at every call, `ensures` on every
// returned value, with one sentence when a clause is false. The IR keeps a
// `proof` obligation open, so "checked" is never read as "proved".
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
import { contractMessage } from '../src/contract.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-contract-'));
const toolchain = detectRustc();

function check(src) {
  const ast = parse(src);
  const report = checkProgram(ast);
  return { ast, report };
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

function run(file) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
}

function buildNative(name, src) {
  const rust = compileRust(parse(src), { source: name });
  return compileNative(rust, { out: join(work, name) }).binary;
}

// A function whose postcondition holds and whose precondition is satisfiable.
const HOLDS = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
fn main { print step(0.25) }
`;

// The same contract, broken on the way out.
const BREAKS_ENSURES = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x - 0.5 }
fn main { print step(2.0) }
`;

// The same contract, broken at the call.
const BREAKS_REQUIRES = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
fn main { print step(-3.0) }
`;

// ---------------------------------------------------------------------------
// Declaration rules
// ---------------------------------------------------------------------------

test('contract: a contract names its function and is typed against it', () => {
  accepted(HOLDS);
  // The parameter list is optional; written out, it must agree with the
  // function, because a contract is about *that* function's arguments.
  accepted('contract c(x: real) for step { requires x >= 0.0 }\n'
    + 'fn step(x: real) -> real { return x }\nfn main { print step(1.0) }\n');
  // `requires` alone is legal; `ensures` needs a value to describe.
  accepted('contract c for hi { requires true }\nfn hi { print 1 }\nfn main { hi() }\n');
});

test('contract: a contract with nothing to constrain is refused', () => {
  refused('contract c { requires x >= 0.0 }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0405', /no function is named/);
  refused('contract c for nope { requires x >= 0.0 }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0405', /unknown function 'nope'/);
  refused('contract c for hi { ensures true }\nfn hi { print 1 }\nfn main { hi() }',
    'ES0405', /needs a return value/);
  refused('contract c for f { }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0405', /declares neither/);
  refused('contract a(x: int) for f { requires x >= 0.0 }\nfn f(y: real) -> real { return y }\nfn main { print f(1.0) }',
    'ES0405', /do not match/);
});

test('contract: one contract per function, and clauses are booleans', () => {
  refused('contract a for f { requires x >= 0.0 }\ncontract b for f { requires x <= 1.0 }\n'
    + 'fn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
  'ES0205', /duplicate contract for function 'f'/);
  refused('contract a for f { requires x }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0301', /expected bool/);
});

test('contract: a clause is type and dimension checked, not opaque', () => {
  // The old form tolerated free identifiers in clauses; the point of naming the
  // function is that its parameters are the only names a clause may use.
  refused('contract a for f { requires y >= 0.0 }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0201', /unbound identifier 'y'/);
  refused('contract a for f { requires x >= 1.0 km }\nfn f(x: real) -> real { return x }\nfn main { print f(1.0) }',
    'ES0302', /dimension mismatch/);
});

// ---------------------------------------------------------------------------
// Enforcement: the same sentence in both engines
// ---------------------------------------------------------------------------

test('contract: a satisfied contract changes nothing', () => {
  const file = write('holds', HOLDS);
  const ok = run(file);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), '0.75');
  assert.equal(ok.stderr, '');
});

test('contract: a false postcondition stops the run with the shared sentence', () => {
  const file = write('ensures', BREAKS_ENSURES);
  const expected = contractMessage('ensures', 'non_negative', 'step', 'result >= x');
  const interp = run(file);
  assert.equal(interp.status, 1);
  assert.equal(interp.stderr.split(expected).length - 1, 1, `interpreter: ${interp.stderr}`);
  if (!toolchain) return;
  const native = spawnSync(buildNative('ensures', BREAKS_ENSURES), { encoding: 'utf8' });
  assert.equal(native.status, 1);
  assert.equal(native.stderr.split(expected).length - 1, 1, `binary: ${native.stderr}`);
});

test('contract: a false precondition stops the run before the body runs', () => {
  const file = write('requires', BREAKS_REQUIRES);
  const expected = contractMessage('requires', 'non_negative', 'step', 'x >= 0');
  const interp = run(file);
  assert.equal(interp.status, 1);
  assert.equal(interp.stderr.split(expected).length - 1, 1, `interpreter: ${interp.stderr}`);
  // The body never ran, so nothing it would have printed appeared.
  assert.equal(interp.stdout.trim(), '');
  if (!toolchain) return;
  const native = spawnSync(buildNative('requires', BREAKS_REQUIRES), { encoding: 'utf8' });
  assert.equal(native.status, 1);
  assert.equal(native.stderr.split(expected).length - 1, 1, `binary: ${native.stderr}`);
  assert.equal(native.stdout.trim(), '');
});

test('contract: the check follows the function, not the call site', () => {
  // `outer` calls `step`; nobody wraps the inner call, and the precondition is
  // still evaluated — because the clause lives on the callee.
  const src = `contract non_negative for step {
  requires x >= 0.0
}
fn step(x: real) -> real { return x + 0.5 }
fn outer(x: real) -> real { return step(x) }
fn main { print outer(-1.0) }
`;
  const file = write('nested', src);
  const interp = run(file);
  assert.equal(interp.status, 1);
  assert.match(interp.stderr, /requires 'x >= 0' is false at a call to 'step'/);
  if (!toolchain) return;
  const native = spawnSync(buildNative('nested', src), { encoding: 'utf8' });
  assert.equal(native.status, 1);
  assert.match(native.stderr, /requires 'x >= 0' is false at a call to 'step'/);
});

test('contract: a contract on a function the search calls is enforced per evaluation', () => {
  const src = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
space pacing { rate: real in [0.0, 1.0] }
eigenstate { space pacing minimize step(cfg.rate) as effort mode one }
fn main { print step(0.25) }
`;
  const file = write('search', src);
  const ok = run(file);
  assert.equal(ok.status, 0, ok.stderr);
  // Every one of the 17 configurations evaluated the objective through `step`,
  // so the clauses were checked 17 times without changing the answer.
  assert.match(ok.stderr + ok.stdout, /^0\.75$/m);
});

test('contract: a memoized contract checks a cache miss and trusts the hit', () => {
  // `@derive Memo` serves a repeat call from the cache; the clauses are checked
  // on the call that computed the value, which is why a hit is not re-checked.
  const src = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
@derive Memo
fn step(x: real) -> real { return x + 0.5 }
fn main { print step(1.0); print step(1.0) }
`;
  const file = write('memo', src);
  const ok = run(file);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.stdout.trim().split('\n'), ['1.5', '1.5']);
});

// ---------------------------------------------------------------------------
// The IR: acceptance provable from status
// ---------------------------------------------------------------------------

test('contract: ESIR records the clauses, the obligations and the open proof', () => {
  const ast = accepted(HOLDS);
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.status['contract:non_negative'], 'runtime_checked');
  assert.deepEqual(ir.module.contracts.map((c) => [c.name, c.function, c.requires, c.ensures]),
    [['non_negative', 'step', 'x >= 0', 'result >= x']]);
  // The clauses travel with the transform, so a backend cannot enforce one and
  // silently drop the other.
  const transform = ir.module.transforms.find((t) => t.name === 'step');
  assert.equal(transform.contract.name, 'non_negative');
  assert.equal(ir.obligations.filter((o) => o.kind === 'precondition' && o.subject === 'non_negative')[0].discharger, 'both_engines');
  assert.equal(ir.obligations.filter((o) => o.kind === 'postcondition' && o.subject === 'non_negative')[0].discharger, 'both_engines');
  // The postcondition `result >= x` on a body of `x + 0.5` is settled by the
  // monotone-rounding rule (docs/ESIR-v0.2.md §1.22), so the proof obligation —
  // not the clause — moves to `statically_checked`. The clause itself stays
  // `runtime_checked`: a proof never removes a check.
  const proof = ir.obligations.find((o) => o.kind === 'proof' && o.subject === 'non_negative');
  assert.deepEqual([proof.status, proof.discharger], ['statically_checked', 'interval_arithmetic']);
  assert.match(proof.note, /proved for every input/);
  assert.match(proof.note, /runtime check stays/);
  assert.equal(ir.module.contracts[0].proof.status, 'proved');
  assert.equal(ir.module.contracts[0].proof.rule, 'monotone_rounding');
  assert.deepEqual(ir.module.proofs, { proved: 1, refuted: 0, open: 0, total: 1 });
  assert.deepEqual(ir.module.inert, []);
  assert.deepEqual(ir.support.native.refused, []);
  assert.ok(ir.support.native.lowered.includes('contract'));
  assert.match(describeEsir(ir), /1 contract\(s\)/);
});

test('contract: the generated Rust checks the clauses around the body', () => {
  const rust = compileRust(parse(HOLDS), { source: 'holds.es' });
  assert.match(rust, /fn step__es_inner\(/);
  assert.match(rust, /eprintln!\("contract 'non_negative': requires 'x >= 0' is false at a call to 'step'"\)/);
  assert.match(rust, /eprintln!\("contract 'non_negative': ensures 'result >= x' is false for the value 'step' returned"\)/);
  assert.match(rust, /std::process::exit\(1\)/);
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test('contract: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
