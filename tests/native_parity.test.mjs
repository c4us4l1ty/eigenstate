// Native-backend parity tests: the compiled binary must reproduce the
// interpreter's design-space search exactly (same enumeration, counts,
// chosen configuration, and objective), and agree with the hand-written
// Rust counterpart on the orbital workload.
//
// These tests need a Rust toolchain: a system rustc on PATH, or the
// @rustbin packages from `npm install` (see src/codegen/native.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-parity-test-'));
const toolchain = detectRustc();

function jsonLine(stdout) {
  // One JSON record per search, plus a trailing memo record when the
  // program uses @derive Memo. Select the (single) search record.
  const parsed = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const searches = parsed.filter((r) => r.space);
  assert.equal(searches.length, 1, `expected exactly one search JSON record, got stdout:\n${stdout}`);
  return searches[0];
}

function compileEs(src, { resolution = 8, name = 'prog' } = {}) {
  const rust = compileRust(parse(src), { source: name, resolution });
  return compileNative(rust, { out: join(workDir, name) });
}

function runBinary(binary) {
  return execFileSync(binary, { encoding: 'utf8' });
}

test('native toolchain is discoverable (system rustc or @rustbin)', () => {
  assert.ok(toolchain, 'no rustc found: install Rust or run `npm install` for @rustbin');
  assert.match(toolchain.version, /rustc/);
});

test('native: design_space search matches the interpreter exactly', async () => {
  if (!toolchain) return;
  const src = readFileSync(new URL('../examples/design_space.es', import.meta.url), 'utf8');
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, []);
  const built = compileEs(src, { resolution: 8, name: 'design_space' });
  const native = jsonLine(runBinary(built.binary));
  const interp = report.eigenstates[0];
  assert.equal(native.total, interp.total);
  assert.equal(native.admissible, interp.admissible);
  assert.equal(native.returned, interp.returned);
  assert.deepEqual(native.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(native.eigenstates[0].objective, interp.eigenstates[0].objective);
  assert.ok(native.eigenstates[0].proofs.every((p) => p.satisfied));
});

test('native: orbital search matches the interpreter exactly', async () => {
  if (!toolchain) return;
  const src = readFileSync(new URL('../examples/orbital_design.es', import.meta.url), 'utf8');
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, []);
  const built = compileEs(src, { resolution: 8, name: 'orbital' });
  const native = jsonLine(runBinary(built.binary));
  const interp = report.eigenstates[0];
  assert.equal(native.total, interp.total);
  assert.equal(native.admissible, interp.admissible);
  assert.deepEqual(native.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(native.eigenstates[0].objective, interp.eigenstates[0].objective);
  assert.ok(native.eigenstates[0].proofs.every((p) => p.satisfied));
});

test('native: orbital result matches the hand-written Rust counterpart', async () => {
  if (!toolchain) return;
  const src = readFileSync(new URL('../examples/orbital_design.es', import.meta.url), 'utf8');
  const built = compileEs(src, { resolution: 16, name: 'orbital16' });
  const native = jsonLine(runBinary(built.binary));

  const counterpartSrc = readFileSync(new URL('../bench/orbital_rust_counterpart.rs', import.meta.url), 'utf8');
  const counterpart = compileNative(counterpartSrc, { out: join(workDir, 'orbital_counterpart') });
  const rs = JSON.parse(runBinary(counterpart.binary).trim());

  assert.equal(native.total, rs.total);
  assert.equal(native.admissible, rs.admissible);
  assert.equal(native.eigenstates[0].config.solver, rs.chosen.solver);
  assert.equal(native.eigenstates[0].config.steps, rs.chosen.steps);
  assert.equal(native.eigenstates[0].objective, rs.chosen.work);
});

test('native: relative --out resolves against the given cwd', () => {
  if (!toolchain) return;
  const rust = compileRust(parse(`fn main { print 42 }`), {});
  const dir = mkdtempSync(join(tmpdir(), 'es-rel-out-'));
  const built = compileNative(rust, { out: 'rel_bin', cwd: dir });
  assert.ok(built.binary.startsWith(dir), `${built.binary} should be under ${dir}`);
  assert.ok(existsSync(built.binary));
  assert.equal(runBinary(built.binary).trim(), '42');
  rmSync(dir, { recursive: true, force: true });
});

test('codegen: constructs without a native lowering are refused by name', () => {
  const src = `
    fn main {
        let x = 1
        admit y = 2
    }
  `;
  assert.throws(() => compileRust(parse(src), {}), /does not yet lower: admit/);
});

test('memo: interpreter and native agree on @derive Memo hits/misses (fib)', async () => {
  if (!toolchain) return;
  const src = `
    @derive Memo
    fn fib(n: int) -> int { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }
    fn main { print fib(20) }
  `;
  const report = await evaluateProgram(parse(src));
  assert.deepEqual(report.errors, []);
  assert.equal(report.memo.functions.fib.misses, 21); // fib(0..20) each computed once
  assert.ok(report.memo.functions.fib.hits > 0);

  const built = compileEs(src, { name: 'fib_memo' });
  const out = runBinary(built.binary);
  assert.ok(out.split('\n').some((l) => l.trim() === '6765'), `expected fib(20)=6765 in:\n${out}`);
  const lines = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const memoLine = lines.find((l) => l.memo);
  assert.ok(memoLine, 'native binary must emit a memo stats record');
  assert.deepEqual(memoLine.memo, report.memo.functions);
});

test('memo: orbital memo stats match across interpreter and native', async () => {
  if (!toolchain) return;
  const src = readFileSync(new URL('../examples/orbital_design.es', import.meta.url), 'utf8');
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, []);
  // The cache must actually engage on the propagator stack.
  assert.ok(report.memo.functions.rk4_state.misses >= 1);
  assert.ok(report.memo.functions.kepler_solve.hits > 0);
  assert.equal(report.memo.functions.kepler_solve.misses, 1);

  const built = compileEs(src, { resolution: 8, name: 'orbital_memo' });
  const out = runBinary(built.binary);
  const lines = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const memoLine = lines.find((l) => l.memo);
  assert.ok(memoLine, 'native binary must emit a memo stats record');
  assert.deepEqual(memoLine.memo, report.memo.functions);
});

test('codegen: dimensionally wrong programs never reach rustc', () => {
  const src = `
    fn f(d: real<km>, t: real<s>) -> real { return d + t }
    fn main { print f(1.0, 2.0) }
  `;
  assert.throws(() => compileRust(parse(src), {}), /check failed.*dimension mismatch/s);
});

// ---- Profiles + multi-objective Pareto ----

const PARETO_SRC = `
space thermal {
    conductivity: real in [0.1, 2.0]
    thickness: real in [0.01, 0.5]
    area: real in [0.5, 4.0]
}
profile phone { max_resistance: real = 2.0 }
constraint reasonable { cfg.thickness / (cfg.conductivity * cfg.area) <= profile.max_resistance }
constraint positive { cfg.conductivity > 0 && cfg.thickness > 0 && cfg.area > 0 }
eigenstate {
    space thermal
    profile phone
    subject to [reasonable, positive]
    minimize cfg.thickness / (cfg.conductivity * cfg.area) as resistance
    minimize cfg.area as material
    mode pareto
    limit 32
    evidence full
}
fn main { print "x" }
`;

test('native+profile: profile bounds change which configurations are admissible, identically on both engines', async () => {
  const mk = (bound) => PARETO_SRC.replace('max_resistance: real = 2.0', `max_resistance: real = ${bound}`);
  // tight bound 0.002: only near-minimal-resistance configurations survive
  const srcTight = mk('0.002');
  const interpTight = (await evaluateProgram(parse(srcTight), { resolution: 8 })).eigenstates[0];
  const interpLoose = (await evaluateProgram(parse(mk('2.0')), { resolution: 8 })).eigenstates[0];
  assert.ok(interpTight.admissible < interpLoose.admissible, 'tighter profile bound must shrink the admissible set');
  const result = compileEs(srcTight, { resolution: 8, name: 'profile_tight' });
  const parsed = jsonLine(runBinary(result.binary));
  assert.equal(parsed.profile, 'phone');
  assert.equal(parsed.admissible, interpTight.admissible);
  assert.equal(parsed.returned, interpTight.returned);
});

test('native+pareto: interpreter and native produce the identical front', async () => {
  const interp = (await evaluateProgram(parse(PARETO_SRC), { resolution: 8 })).eigenstates[0];
  const result = compileEs(PARETO_SRC, { resolution: 8, name: 'pareto_thermal' });
  const parsed = jsonLine(runBinary(result.binary));
  assert.equal(parsed.mode, 'pareto');
  assert.equal(parsed.total, interp.total);
  assert.equal(parsed.admissible, interp.admissible);
  assert.equal(parsed.returned, interp.returned);
  const key = (cfg, objs) => JSON.stringify(cfg) + '|' + JSON.stringify(objs);
  const a = interp.eigenstates.map((e) => key(e.config, e.objectives)).sort();
  const b = parsed.eigenstates.map((e) => key(e.config, e.objectives)).sort();
  assert.deepEqual(a, b);
  // every returned point carries the full named objective vector on both engines
  for (const e of parsed.eigenstates) {
    assert.deepEqual(Object.keys(e.objectives).sort(), ['material', 'resistance']);
    assert.equal(e.objectives.material, e.config.area);
  }
  const interpFront = interp.eigenstates.map((e) => e.objectives);
  for (const objs of interpFront) assert.deepEqual(Object.keys(objs).sort(), ['material', 'resistance']);
});

// ---- Non-finite objective values: NaN ranks worst in both engines;
//      native JSON must stay valid (non-finite -> null) ----

const NAN_MIN_SRC = `
space s { x: real in [-1.0, 4.0] }
constraint any { cfg.x >= -1.0 }
eigenstate { space s subject to [any] minimize sqrt(cfg.x) as r mode one evidence full }
fn main { print "x" }
`;
const NAN_MAX_SRC = NAN_MIN_SRC.replace('minimize', 'maximize');

test('native+nan: minimize with NaN scores picks the finite best, valid JSON', async () => {
  const interp = (await evaluateProgram(parse(NAN_MIN_SRC), { resolution: 8 })).eigenstates[0];
  const result = compileEs(NAN_MIN_SRC, { resolution: 8, name: 'nan_min' });
  const parsed = jsonLine(runBinary(result.binary)); // JSON.parse inside: invalid JSON would throw
  assert.equal(parsed.admissible, interp.admissible);
  assert.deepEqual(parsed.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(parsed.eigenstates[0].config.x, 0.25);
  assert.equal(parsed.eigenstates[0].objectives.r, 0.5);
});

test('native+nan: maximize with NaN scores picks the finite best (not a NaN point)', async () => {
  const interp = (await evaluateProgram(parse(NAN_MAX_SRC), { resolution: 8 })).eigenstates[0];
  const result = compileEs(NAN_MAX_SRC, { resolution: 8, name: 'nan_max' });
  const parsed = jsonLine(runBinary(result.binary));
  assert.deepEqual(parsed.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(parsed.eigenstates[0].config.x, 4);
  assert.equal(parsed.eigenstates[0].objectives.r, 2);
});

test('native+nan: mixed-direction pareto front with NaN on the minimize axis matches the interpreter', async () => {
  const src = `
space s { x: real in [-1.0, 4.0] y: real in [0.0, 2.0] }
constraint any { cfg.x >= -1.0 }
eigenstate { space s subject to [any] minimize sqrt(cfg.x) as r maximize cfg.y as m mode pareto evidence full }
fn main { print "x" }
`;
  const interp = (await evaluateProgram(parse(src), { resolution: 4 })).eigenstates[0];
  const result = compileEs(src, { resolution: 4, name: 'nan_pareto' });
  const parsed = jsonLine(runBinary(result.binary));
  assert.equal(parsed.returned, interp.returned);
  const key = (cfg, objs) => JSON.stringify(cfg) + '|' + JSON.stringify(objs);
  const a = interp.eigenstates.map((e) => key(e.config, e.objectives)).sort();
  const b = parsed.eigenstates.map((e) => key(e.config, e.objectives)).sort();
  assert.deepEqual(a, b); // NaN objectives serialize as null on both engines
});

test('native+inf: overflowing objective (huge literal) compiles and matches', async () => {
  const src = `
space s { x: real in [0.0, 4.0] }
constraint any { cfg.x >= 0 }
eigenstate { space s subject to [any] minimize cfg.x * 1e308 as big mode one evidence full }
fn main { print "x" }
`;
  const interp = (await evaluateProgram(parse(src), { resolution: 8 })).eigenstates[0];
  const result = compileEs(src, { resolution: 8, name: 'inf_objective' });
  const parsed = jsonLine(runBinary(result.binary));
  assert.deepEqual(parsed.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(parsed.eigenstates[0].config.x, 0);
  assert.equal(parsed.eigenstates[0].objectives.big, 0);
});

