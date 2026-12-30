// Footprint budgets (ARCHITECTURE-v1 §12, ROADMAP F1/M2): the class
// table is the §12 budget table, the verdict function is boundary-
// exact, and the driver measures the portable-search exemplar both
// ways (Rust small over the evidence budget, C small within it,
// each with its timing). Full-suite only: the integration test
// compiles binaries.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FOOTPRINT_CLASSES, budgetVerdict, def1Bytes } from '../bench/footprint.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('footprint: class budgets are the ARCH §12 table (definition 1)', () => {
  assert.equal(FOOTPRINT_CLASSES.kernel.budget_bytes, 16 * 1024);
  assert.equal(FOOTPRINT_CLASSES.minimal_cli.budget_bytes, 32 * 1024);
  assert.equal(FOOTPRINT_CLASSES.evidence.budget_bytes, 128 * 1024);
  // All three classes have measurable artifacts in tree: the kernel
  // class via evidence:none, the minimal-CLI class via
  // evidence:on-request (see bench/footprint.mjs).
  assert.equal(FOOTPRINT_CLASSES.kernel.status, 'measured');
  assert.equal(FOOTPRINT_CLASSES.minimal_cli.status, 'measured');
  assert.equal(FOOTPRINT_CLASSES.evidence.status, 'measured');
});

test('footprint: budgetVerdict is boundary-exact and honest about missing data', () => {
  assert.equal(budgetVerdict(16384, 16384), 'within');
  assert.equal(budgetVerdict(16385, 16384), 'over');
  assert.equal(budgetVerdict(0, 131072), 'within');
  assert.equal(budgetVerdict(null, 131072), 'unmeasured');
  assert.equal(budgetVerdict(undefined, 131072), 'unmeasured');
});

test('footprint: def1Bytes reads definition 1, falls back to build bytes', () => {
  const measured = {
    build: { bytes: 999 },
    footprint: {
      definitions: [
        { definition: 'executable_only', bytes: 4242 },
        { definition: 'executable_plus_runtime', bytes: 8888 },
      ],
    },
  };
  assert.equal(def1Bytes(measured), 4242);
  assert.equal(def1Bytes({ build: { bytes: 777 } }), 777);
  assert.equal(def1Bytes({}), null);
  assert.equal(def1Bytes(null), null);
});

test('footprint: driver measures portable-search on both backends with timings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'es-footprint-test-'));
  const out = join(dir, 'results.json');
  const r = spawnSync(process.execPath, [
    join(ROOT, 'bench/footprint.mjs'),
    '--only', 'portable-search', '--runs', '1', '--out', out,
  ], { cwd: ROOT, encoding: 'utf8', timeout: 600000 });
  assert.equal(r.status, 0, `driver failed: ${r.stderr ?? ''}\n${r.stdout ?? ''}`);
  const doc = JSON.parse(readFileSync(out, 'utf8'));
  const kase = doc.cases.find((c) => c.id === 'portable-search');
  assert.ok(kase, 'portable-search case recorded');
  assert.equal(kase.class, 'evidence');
  assert.equal(kase.budget_bytes, 128 * 1024);
  // Rust small carries the std runtime: over the evidence budget.
  assert.equal(kase.rust_small.status, 'measured');
  assert.equal(kase.rust_small.verdict, 'over');
  assert.ok(kase.rust_small.def1_bytes > 128 * 1024);
  assert.ok(kase.rust_small.median_ms > 0, 'rust size ships with its timing');
  // C small on the C-lowerable subset: within budget, also timed.
  assert.equal(kase.c_small.status, 'measured');
  assert.equal(kase.c_small.verdict, 'within');
  assert.ok(kase.c_small.def1_bytes <= 128 * 1024);
  assert.ok(kase.c_small.median_ms > 0, 'C size ships with its timing');
  assert.equal(doc.classes.kernel.status, 'measured');
  assert.equal(doc.classes.minimal_cli.status, 'measured');
  assert.equal(doc.classes.evidence.status, 'measured');

test('footprint: driver measures the kernel class (evidence:none) and minimal CLI (evidence:on-request)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'es-footprint-test-'));
  const out = join(dir, 'kernel.json');
  const r = spawnSync(process.execPath, [
    join(ROOT, 'bench/footprint.mjs'),
    '--only', 'kernel-int', '--runs', '1', '--out', out,
  ], { cwd: ROOT, encoding: 'utf8', timeout: 600000 });
  assert.equal(r.status, 0, `driver failed: ${r.stderr ?? ''}\n${r.stdout ?? ''}`);
  const doc = JSON.parse(readFileSync(out, 'utf8'));
  const kase = doc.cases.find((c) => c.id === 'kernel-int');
  assert.ok(kase, 'kernel-int case recorded');
  assert.equal(kase.class, 'kernel');
  assert.equal(kase.evidence, 'none');
  assert.equal(kase.budget_bytes, 16 * 1024);
  // C kernel artifact: within the 16 KiB kernel budget.
  assert.equal(kase.c_small.status, 'measured');
  assert.equal(kase.c_small.verdict, 'within');
  assert.ok(kase.c_small.def1_bytes <= 16 * 1024);
  assert.ok(kase.c_small.median_ms > 0, 'kernel size ships with its timing');
  // Rust kernel artifact: std-dominated, over the kernel budget.
  assert.equal(kase.rust_small.status, 'measured');
  assert.equal(kase.rust_small.verdict, 'over');
  assert.equal(doc.summary.kernel.cases, 1);
  assert.equal(doc.summary.kernel.c_small.within, 1);
});
});
