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
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { cargoEnvironment, compileNative, detectCargo, detectRustc } from '../src/codegen/native.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

test('Cargo is discoverable via @rustbin without a PATH toolchain', () => {
  assert.ok(toolchain, 'no rustc found: install Rust or run `npm install` for @rustbin');
  const cargo = detectCargo();
  assert.ok(cargo, 'no Cargo found: install Rust or run `npm install` for @rustbin');
  const result = spawnSync(cargo.cargo, ['--version'], {
    cwd: ROOT,
    env: { ...cargoEnvironment(toolchain), PATH: '/nonexistent', CARGO: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /cargo/);

  const env = cargoEnvironment(toolchain);
  assert.equal(env.RUSTC, toolchain.rustc);
  if (toolchain.via === '@rustbin') {
    assert.ok(env.RUSTDOC, 'npm rustdoc must be explicit for Cargo build scripts');
    assert.match(env.RUSTFLAGS, /--sysroot /);
    assert.match(env.RUSTFLAGS, /-L /);
  }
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
  assert.ok(native.eigenstates[0].constraint_results.every((p) => p.allSatisfied));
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
  assert.ok(native.eigenstates[0].constraint_results.every((p) => p.allSatisfied));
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

test('native: a missing --out directory names the path, not rustc internals', () => {
  const rust = compileRust(parse(`fn main { print 42 }`), {});
  const dir = mkdtempSync(join(tmpdir(), 'es-out-missing-'));
  const missing = join(dir, 'no-such-dir', 'bin');
  // Without a toolchain the check still runs: it is a pure path check, and it
  // must not depend on rustc being installed to say something useful.
  assert.throws(() => compileNative(rust, { out: missing }),
    new RegExp(`cannot write ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: the directory .* does not exist`));
  rmSync(dir, { recursive: true, force: true });
});

test('native: --out may be any file name, not only an identifier', () => {
  // rustc takes the crate name from the scratch source's *file stem*, so an
  // output called `tool.v2` used to fail inside rustc ("invalid character '.'
  // in crate name: `tool.v2`") even though the path was valid. A leading digit
  // is the same defect wearing a different hat.
  if (!toolchain) return;
  const rust = compileRust(parse(`fn main { print 42 }`), {});
  const dir = mkdtempSync(join(tmpdir(), 'es-out-name-'));
  for (const name of ['tool.v2', '9lives', 'with space', 'kebab-case']) {
    const built = compileNative(rust, { out: name, cwd: dir });
    assert.ok(existsSync(built.binary), `${name}: no binary at ${built.binary}`);
    assert.equal(runBinary(built.binary).trim(), '42', `${name}: wrong output`);
    assert.match(built.source, /[A-Za-z_][A-Za-z0-9_]*\.rs$/, `${name}: scratch name is not an identifier: ${built.source}`);
  }
  rmSync(dir, { recursive: true, force: true });
});

test('codegen: constructs without a native lowering are refused by name', () => {
  // `admit` used to be the program here. It lowers since docs/ESIR-v0.2.md §1.35
  // (tests/admission.test.mjs), so the row now stands on a construct that is
  // *still* refused by name: `observe`, whose structure no backend emits.
  const src = `
    fn main {
        let x = 1
        observe run: a = 1.5
        print x
    }
  `;
  assert.throws(() => compileRust(parse(src), {}), /does not yet lower: observe/);
  // `refuse` is in the same position `admit` was: it compiles now, and its
  // erasure line is the evidence that it was not dropped.
  const refuse = compileRust(parse('fn main { refuse y = 2 print 1 }'), {});
  assert.match(refuse, /eig_thermo_charge\(5, 1u64\)/);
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

// ---- Non-finite objective values: both engines refuse them (H0) ----
//
// NaN and +/-Infinity cannot be ranked or serialized. Each engine refuses the
// search and reports the same message; the native binary exits nonzero and
// emits a JSON error record instead of a winner with a null score.

const NONFINITE_SRC = `
space s { x: real in [-1.0, 4.0] }
constraint any { cfg.x >= -1.0 }
eigenstate { space s subject to [any] minimize sqrt(cfg.x) as r mode one evidence full }
fn main { print "x" }
`;

function runBinaryAllowFailure(binary) {
  const r = spawnSync(binary, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function errorRecord(stdout) {
  const parsed = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const failed = parsed.filter((r) => r.error);
  assert.equal(failed.length, 1, `expected exactly one error JSON record, got stdout:\n${stdout}`);
  return failed[0];
}

test('native+nonfinite: NaN objective refuses the search with the interpreter message', async () => {
  const interp = await evaluateProgram(parse(NONFINITE_SRC), { resolution: 8 });
  assert.equal(interp.eigenstates.length, 0);
  const result = compileEs(NONFINITE_SRC, { resolution: 8, name: 'nonfinite_nan' });
  const run = runBinaryAllowFailure(result.binary);
  assert.equal(run.status, 1, 'a refused search must exit nonzero');
  const rec = errorRecord(run.stdout);
  assert.equal(rec.space, 's');
  const expected = /non-finite objective value for objective 'r' at configuration index 0; search refused/;
  assert.match(rec.error, expected);
  assert.match(interp.errors[0], expected);
  assert.equal(rec.error, interp.errors[0].replace(/^Eigenstate 's': /, ''),
    'both engines must report the identical refusal message');
});

test('native+nonfinite: infinity cannot win a maximize objective', async () => {
  const src = `
space s { k: int in [1, 2] }
eigenstate { space s maximize 1.0 / (cfg.k - 1) as r mode one evidence full }
fn main { print "x" }
`;
  const interp = await evaluateProgram(parse(src), { resolution: 4 });
  assert.equal(interp.eigenstates.length, 0);
  const result = compileEs(src, { resolution: 4, name: 'nonfinite_inf' });
  const run = runBinaryAllowFailure(result.binary);
  assert.equal(run.status, 1);
  const rec = errorRecord(run.stdout);
  assert.equal(rec.error, interp.errors[0].replace(/^Eigenstate 's': /, ''));
});

test('native: evidence uses constraint_results, never proofs', async () => {
  const src = readFileSync(new URL('../examples/design_space.es', import.meta.url), 'utf8');
  const built = compileEs(src, { resolution: 8, name: 'evidence_keys' });
  const native = jsonLine(runBinary(built.binary));
  assert.ok(Array.isArray(native.eigenstates[0].constraint_results));
  assert.equal(native.eigenstates[0].proofs, undefined,
    'the field was renamed: a runtime predicate result is not a proof');
});



// ---- H0b: bug-hunt regressions (engine agreement) ----

async function interpStdout(src, opts = {}) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { await evaluateProgram(parse(src), opts); } finally { console.log = orig; }
  return lines;
}

test('native: floating-point printing matches the interpreter byte for byte', async () => {
  const src = `
    fn main {
        print 1.0
        print 2.5
        print 0.1 + 0.2
        print 1.0 * 1000000000000000000000.0
        print 0.0000001
        print -0.0
        print 0.001
        print -3.5
        print 1.0 / 0.0
        print 0.0 - 1.0 / 0.0
        print 0.0 / 0.0
        print 0.00000000015
        print 1000000000000000000000
    }
  `;
  const interp = (await interpStdout(src)).map((l) => l.trimEnd());
  const built = compileEs(src, { name: 'fmt_parity' });
  const native = runBinary(built.binary).split('\n').filter((l) => l !== '').map((l) => l.trimEnd());
  assert.deepEqual(native, interp);
  // and the specific values that used to differ
  assert.deepEqual(native.slice(3, 6), ['1000000000000000000000', '0.0000001', '-0']);
  assert.deepEqual(native.slice(8, 11), ['inf', '-inf', 'NaN']);
});

test('native: transcendental builtins retain the interpreter scalar semantics', async () => {
  const src = `
    fn main {
        print exp(-3.2)
        print exp(1.0)
        print log(0.1)
        print sin(0.1)
        print cos(0.1)
        print sin(1.5707963267948966)
        print cos(1000000.1)
    }
  `;
  const interp = (await interpStdout(src)).map((l) => l.trimEnd());
  const built = compileEs(src, { name: 'fdlibm_parity' });
  const native = runBinary(built.binary).split('\n').filter((l) => l !== '').map((l) => l.trimEnd());
  assert.deepEqual(native, interp);
});

test('native+bool: a bool dimension enumerates [false, true] in both engines', async () => {
  const src = `
    space s { b: bool }
    eigenstate { space s minimize 1.0 as o mode all evidence full }
    fn main { print "m" }
  `;
  const interp = (await evaluateProgram(parse(src), { resolution: 4 })).eigenstates[0];
  const built = compileEs(src, { resolution: 4, name: 'bool_dim' });
  const native = jsonLine(runBinary(built.binary));
  assert.equal(native.total, 2);
  assert.deepEqual(native.eigenstates.map((e) => e.config.b), [false, true]);
  assert.deepEqual(native.eigenstates.map((e) => e.config.b),
    interp.eigenstates.map((e) => e.config.b));
});

test('native: integer modulo by zero fails in both engines', async () => {
  const src = `
    fn f(d: int) -> int { return 5 % d }
    fn main { print f(3) print f(0) }
  `;
  const interp = await evaluateProgram(parse(src));
  assert.ok(interp.errors.some((e) => /integer modulo by zero/.test(e)),
    `interpreter should report a runtime error, got: ${JSON.stringify(interp.errors)}`);
  const built = compileEs(src, { name: 'mod_zero' });
  const run = runBinaryAllowFailure(built.binary);
  assert.notEqual(run.status, 0, 'native binary must not succeed');
  assert.match(run.stderr, /integer modulo by zero/);
});

test('native: printing a record lowers, and rustc never sees a Debug form', () => {
  // This used to be a refusal on the *emitter's* behalf: the checker stopped a
  // record at `print` because the only lowering available was `{:?}`, Rust's Debug
  // struct — a type name and a field order only Rust would print. The renderer
  // (§1.27) borrows the value and writes the agreed form instead, so the native
  // binary and the interpreter say the same thing.
  const src = `record R { a: int, b: real } fn main { let r = R { a: 1, b: 2.5 } print r }`;
  const built = compileEs(src, { name: 'record_print' });
  assert.equal(runBinary(built.binary).trim(), '{ a: 1, b: 2.5 }');
  // The fields are printed in declaration order even though the literal here
  // spells them in order and the corpus in tests/aggregate_text.test.mjs spells
  // them reversed; what matters is that no `Debug` formatting survives.
  assert.doesNotMatch(compileRust(parse(src), { source: 'record_print' }), /\{:\?\}/);
});

test('native: a space too large to hold is sampled by both engines, identically', async () => {
  // 8 real dimensions at resolution 16 enumerate to 17^8 = 6,975,757,441
  // configurations. The native backend used to build `Vec<EigSpace>` of all of
  // them before evaluating any, so `subsample 3` on this program could not run;
  // now it decodes the three positions it drew. Both engines must agree on the
  // count, on which three points were drawn, and on the winner.
  const dims = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const src = `
    space big {
      ${dims.map((d) => `${d}: real in [0, 1]`).join('\n      ')}
    }
    eigenstate {
      space big
      strategy subsample 3
      minimize cfg.a * 1.0 as spend
      mode one
      limit 1
      evidence full
    }
    fn main { print "big" }
  `;
  const interp = (await evaluateProgram(parse(src), { resolution: 16 })).eigenstates[0];
  assert.equal(interp.total, 17 ** 8);
  assert.equal(interp.considered, 3);

  const built = compileEs(src, { resolution: 16, name: 'big_sample' });
  const native = jsonLine(runBinary(built.binary));
  assert.equal(native.total, interp.total);
  assert.equal(native.considered, interp.considered);
  assert.equal(native.admissible, interp.admissible);
  assert.equal(native.returned, interp.returned);
  assert.deepEqual(native.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(native.eigenstates[0].objective, interp.eigenstates[0].objective);
});
