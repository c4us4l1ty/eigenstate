// Crucible corpus (ROADMAP F1 starter): the manifest names real workloads,
// every workload checks clean, and — when a Rust toolchain is available —
// the corpus harness runs end to end with interpreter/native/counterpart
// parity on every workload. Measured values themselves are machine-local
// and are never asserted here; parity and exit status are the contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'bench/corpus.json'), 'utf8'));

test('corpus: manifest workloads and counterparts exist', () => {
  assert.ok(Array.isArray(manifest.workloads) && manifest.workloads.length >= 3);
  for (const w of manifest.workloads) {
    assert.ok(existsSync(join(ROOT, w.source)), `${w.id}: missing source ${w.source}`);
    if (w.counterpart) {
      assert.ok(existsSync(join(ROOT, w.counterpart)), `${w.id}: missing counterpart ${w.counterpart}`);
    }
  }
});

test('corpus: every workload checks clean and the matmul workload lowers', () => {
  for (const w of manifest.workloads) {
    const src = readFileSync(join(ROOT, w.source), 'utf8');
    const chk = checkProgram(parse(src));
    assert.deepEqual(chk.errors, [], `${w.id} must check clean: ${chk.errors.join('; ')}`);
  }
  const matmul = manifest.workloads.find((w) => w.id === 'matmul-tiling');
  const rust = compileRust(parse(readFileSync(join(ROOT, matmul.source), 'utf8')), { source: matmul.source });
  assert.ok(typeof rust === 'string' && rust.length > 0, 'matmul workload must emit Rust source');
});

test('corpus: harness passes with parity on every workload (small profile)', () => {
  if (!detectRustc()) return; // needs a Rust toolchain; CI provides @rustbin
  const dir = mkdtempSync(join(tmpdir(), 'es-corpus-test-'));
  try {
    const out = join(dir, 'results.json');
    const r = spawnSync(process.execPath,
      [join(ROOT, 'bench/crucible_corpus.mjs'), '--runs', '1', '--profiles', 'small', '--out', out],
      { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assert.equal(r.status, 0, `harness failed:\n${r.stdout}\n${r.stderr}`);
    const results = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(results.workloads.length, manifest.workloads.length);
    assert.equal(results.parity_all, true);
    for (const w of results.workloads) {
      assert.equal(w.backends.small.parity_with_interpreter, 'pass', `${w.id} small parity`);
      assert.ok(w.backends.small.build_bytes > 0, `${w.id} build bytes recorded`);
      assert.ok(w.backends.small.footprint, `${w.id} footprint recorded`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
