// M1 realization core: layout is a searched representation, not an enum with
// a cosmetic name. The native backend builds independent AoS and SoA grids and
// checks the rows it evaluates against one another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, backendRefusals } from '../src/esir.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { branchAndBound } from '../src/certify.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-layout-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });
const source = readFileSync(join(ROOT, 'examples', 'layout_grid.es'), 'utf8');

function records(stdout) {
  return stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
}

function shared(record) {
  return {
    total: record.total,
    considered: record.considered,
    admissible: record.admissible,
    returned: record.returned,
    configs: record.eigenstates.map((e) => e.config),
    objectives: record.eigenstates.map((e) => e.objectives),
  };
}

test('layout: the closed syntax is checked and carried by ESIR', () => {
  const ast = parse(source);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, []);
  const ir = buildEsir(ast, { checked: true });
  const layout = ir.module.spaces[0].dimensions.find((d) => d.name === 'layout');
  assert.equal(layout.kind, 'layout');
  assert.deepEqual(layout.variants, ['aos', 'soa']);
  assert.equal(layout.type.layout, true);
  assert.deepEqual(ir.support.native.refused, []);
  // The backend decision must not depend on the original AST still being
  // present: ESIR is the compiler interface.
  const fromIr = compileRust({ ...ast, decls: [] }, { ir, resolution: 4 });
  assert.match(fromIr, /eig_layout_witness_grid/);
});

test('layout: malformed layout variants are refused by the checker', () => {
  const ast = parse('space s { layout: layout { aos, blocked } }');
  const result = checkProgram(ast);
  assert.ok(result.errors.some((e) => /exactly the variants \{ aos, soa \}/.test(e)));
});

test('layout: certified search refuses a representation-only coordinate', () => {
  const ast = parse(source.replace('strategy grid', 'strategy certify 0.01'));
  const result = checkProgram(ast);
  assert.ok(result.errors.some((e) => /layout dimension 'layout'.*representation choice/.test(e)), JSON.stringify(result.errors));
});

test('layout: unchecked library evaluation also refuses certified layouts', async () => {
  const ast = parse(source.replace('strategy grid', 'strategy certify 0.01'));
  const report = await evaluateProgram(ast, { resolution: 4 });
  assert.equal(report.eigenstates.length, 0);
  assert.ok(report.errors.some((e) => /layout dimension 'layout'.*representation choice/.test(e)), JSON.stringify(report.errors));
});

test('layout: low-level certification refuses AST and IR layout dimensions', async () => {
  const options = {
    tolerance: 0.01, budget: 10, maximize: false,
    feasible: async () => true, value: async () => 0,
    enclose: () => null, refutable: () => false,
  };
  await assert.rejects(
    () => branchAndBound([{ name: 'layout', type: { layout: ['aos', 'soa'] }, bounds: null }], options),
    /layout dimension 'layout'.*representation choice/,
  );
  await assert.rejects(
    () => branchAndBound([{
      name: 'layout', kind: 'layout', type: { base: 'enum', layout: true }, variants: ['aos', 'soa'],
    }], options),
    /layout dimension 'layout'.*representation choice/,
  );
});

test('layout: the C backend refuses the representation instead of lowering an enum', () => {
  const refusals = backendRefusals(parse(source), 'c');
  assert.ok(refusals.some((r) => /layout dimension 'layout'.*AoS\/SoA/.test(r)), JSON.stringify(refusals));
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  assert.throws(() => emitC(ast), /layout dimension 'layout'.*AoS\/SoA/);
});

test('layout: interpreter and native agree while both storage paths run', async () => {
  if (!detectRustc()) return;
  const ast = parse(source);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, []);
  const report = await evaluateProgram(ast, { resolution: 4, source: 'layout_grid.es' });
  assert.deepEqual(report.errors, []);
  const rust = compileRust(ast, { resolution: 4, source: 'layout_grid.es' });
  assert.match(rust, /EigGridAos_grid/);
  assert.match(rust, /eig_layout_witness_grid/);
  const built = compileNative(rust, { out: join(work, 'layout-grid') });
  const native = records(execFileSync(built.binary, { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(native), shared(report.eigenstates[0]));
  assert.equal(native.total, 6);
  assert.deepEqual(native.eigenstates.map((e) => e.config.layout), ['aos', 'soa', 'aos', 'soa', 'aos', 'soa']);
});

test('layout: subsample builds AoS rows only for evaluated indices', async () => {
  if (!detectRustc()) return;
  const sampled = source.replace('strategy grid', 'strategy subsample 3');
  const ast = parse(sampled);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 4 });
  const rust = compileRust(ast, { resolution: 4 });
  assert.match(rust, /eig_grid_aos_grid\(&grid, &idx\)/);
  const built = compileNative(rust, { out: join(work, 'layout-subsample') });
  const native = records(execFileSync(built.binary, { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(native), shared(report.eigenstates[0]));
  assert.equal(native.considered, 3);
});

test('layout: the layout dimension also decodes correctly in first position', async () => {
  if (!detectRustc()) return;
  const first = source.replace('x: int in [0, 2]\n    layout: layout { aos, soa }', 'layout: layout { aos, soa }\n    x: int in [0, 2]');
  const ast = parse(first);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 4 });
  const built = compileNative(compileRust(ast, { resolution: 4 }), { out: join(work, 'layout-first') });
  const native = records(execFileSync(built.binary, { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(native), shared(report.eigenstates[0]));
  assert.deepEqual(native.eigenstates.map((e) => e.config.layout), ['aos', 'aos', 'aos', 'soa', 'soa', 'soa']);
});
