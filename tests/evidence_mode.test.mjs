// Evidence emission modes (ARCHITECTURE-v1 §12): the `evidence`
// codegen option selects how the search record is emitted —
//   full        record always printed (the default; emission is
//               byte-identical to the historical output)
//   none        record compiled out; the search still runs
//   on-request  record printed only when EIGENSTATE_EVIDENCE is set
// These modes are what make the kernel (<= 16 KiB, evidence:none)
// and minimal-CLI (<= 32 KiB, evidence:on-request) footprint classes
// measurable artifacts. Tests compile the smallest portable program
// (bench/workloads/kernel_int.es) on both backends and assert the
// runtime contract of each mode: silence, silence-without-env /
// record-with-env, and the unchanged default record.
//
// These tests need native toolchains: rustc (system or @rustbin) and
// a C compiler; each mode/backend assertion skips cleanly when its
// toolchain is absent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileNative, compileC as buildC, detectCc, detectRustc } from '../src/codegen/native.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = readFileSync(join(ROOT, 'bench/workloads/kernel_int.es'), 'utf8');
const workDir = mkdtempSync(join(tmpdir(), 'es-evidence-test-'));

function checkedAst() {
  const ast = parse(SRC);
  checkProgram(ast);
  return ast;
}

function buildRust(evidence, name) {
  const src = compileRust(checkedAst(), { source: 'kernel_int', evidence });
  return compileNative(src, { out: join(workDir, name), profile: 'small' }).binary;
}

function buildCsrc(evidence, name) {
  const src = compileC(checkedAst(), { evidence });
  return buildC(src, { out: join(workDir, name), profile: 'small' }).binary;
}

function run(binary, env = {}) {
  return execFileSync(binary, { encoding: 'utf8', env: { ...process.env, ...env } });
}

function searchRecord(stdout) {
  const parsed = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const searches = parsed.filter((r) => r.space);
  assert.equal(searches.length, 1, `expected exactly one search record, got stdout:\n${stdout}`);
  return searches[0];
}

const rustc = detectRustc();
const cc = detectCc();

test('unknown evidence mode is refused at emission time (both backends)', () => {
  assert.throws(() => compileRust(checkedAst(), { evidence: 'bogus' }), /unknown evidence mode 'bogus'/);
  assert.throws(() => compileC(checkedAst(), { evidence: 'bogus' }), /unknown evidence mode 'bogus'/);
});

test('evidence:none — computation runs, nothing prints (C)', { skip: !cc && 'no C compiler found' }, () => {
  const bin = buildCsrc('none', 'kernel-c-none');
  assert.equal(run(bin), '', 'evidence:none binary must be silent on stdout');
  assert.equal(run(bin, { EIGENSTATE_EVIDENCE: '1' }), '', 'evidence:none stays silent even with EIGENSTATE_EVIDENCE set');
});

test('evidence:on-request — silent by default, record with EIGENSTATE_EVIDENCE (C)', { skip: !cc && 'no C compiler found' }, () => {
  const bin = buildCsrc('on-request', 'kernel-c-onreq');
  assert.equal(run(bin), '', 'on-request binary must be silent without the env var');
  const rec = searchRecord(run(bin, { EIGENSTATE_EVIDENCE: '1' }));
  assert.equal(rec.space, 'taps');
  assert.equal(rec.returned, 1);
  assert.equal(rec.admissible, 51);
  assert.deepEqual(rec.eigenstates[0].config, { depth: 1, width: 1 });
});

test('evidence:full (default) — record always printed (C)', { skip: !cc && 'no C compiler found' }, () => {
  const bin = buildCsrc('full', 'kernel-c-full');
  const plain = searchRecord(run(bin));
  const env = searchRecord(run(bin, { EIGENSTATE_EVIDENCE: '1' }));
  assert.deepEqual(env, plain, 'full mode ignores the env var');
});

test('evidence:none — computation runs, nothing prints (Rust)', { skip: !rustc && 'no rustc found' }, () => {
  const bin = buildRust('none', 'kernel-rust-none');
  assert.equal(run(bin), '', 'evidence:none binary must be silent on stdout');
  assert.equal(run(bin, { EIGENSTATE_EVIDENCE: '1' }), '', 'evidence:none stays silent even with EIGENSTATE_EVIDENCE set');
});

test('evidence:on-request — silent by default, record with EIGENSTATE_EVIDENCE (Rust)', { skip: !rustc && 'no rustc found' }, () => {
  const bin = buildRust('on-request', 'kernel-rust-onreq');
  assert.equal(run(bin), '', 'on-request binary must be silent without the env var');
  const rec = searchRecord(run(bin, { EIGENSTATE_EVIDENCE: '1' }));
  assert.equal(rec.space, 'taps');
  assert.equal(rec.returned, 1);
  assert.equal(rec.admissible, 51);
  assert.deepEqual(rec.eigenstates[0].config, { depth: 1, width: 1 });
});

test('evidence:full (default) — record always printed (Rust)', { skip: !rustc && 'no rustc found' }, () => {
  const bin = buildRust('full', 'kernel-rust-full');
  const plain = searchRecord(run(bin));
  const env = searchRecord(run(bin, { EIGENSTATE_EVIDENCE: '1' }));
  assert.deepEqual(env, plain, 'full mode ignores the env var');
});

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});
