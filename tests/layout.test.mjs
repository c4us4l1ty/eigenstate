// M1 realization core: layout is a searched representation, not an enum with
// a cosmetic name. The native backend builds independent AoS and SoA grids and
// checks the rows it evaluates against one another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, backendRefusals } from '../src/esir.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { branchAndBound } from '../src/certify.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as buildC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { renderSupportMatrix } from '../src/support-matrix.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-layout-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });
const source = readFileSync(join(ROOT, 'examples', 'layout_grid.es'), 'utf8');
const RUST = detectRustc();
const CC = detectCc();

/** Emit, compile and return the C binary's path for a program. */
function cbuild(name, src) {
  const path = join(work, name);
  buildC(emitC(parse(src), { resolution: 4 }), { out: path });
  return path;
}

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

test('layout: both backends lower the representation, and neither refuses it now', () => {
  // §1.41: the C backend emits both decoders and the witness, so a `layout`
  // dimension is a representation choice in both binaries rather than an enum
  // only one of them could read. The static table has no refusal row left, and
  // the per-program record agrees.
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  assert.deepEqual(backendRefusals(ast, 'c'), []);
  assert.deepEqual(backendRefusals(ast, 'native'), []);
  const ir = buildEsir(ast, { checked: true });
  for (const engine of ['c', 'native']) {
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: layout is no longer refused`);
  }
  const matrix = renderSupportMatrix();
  assert.ok(!matrix.includes("layout dimension"), 'the support matrix still carries a layout refusal');
  const c = emitC(ast, { resolution: 4 });
  assert.match(c, /eig_grid_aos_grid/);
  assert.match(c, /eig_grid_soa_grid/);
  assert.match(c, /eig_layout_witness_grid/);
});

test('layout: the C grid decodes through the selected representation and agrees with the other two engines', async () => {
  if (!CC) return;
  const ast = parse(source);
  const report = await evaluateProgram(ast, { resolution: 4, source: 'layout_grid.es' });
  assert.deepEqual(report.errors, []);
  const c = records(execFileSync(cbuild('layout-c', source), { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(c), shared(report.eigenstates[0]));
  assert.equal(c.total, 6);
  // The layout dimension varies fastest, so the six configurations alternate.
  assert.deepEqual(c.eigenstates.map((e) => e.config.layout), ['aos', 'soa', 'aos', 'soa', 'aos', 'soa']);
  if (!RUST) return;
  const rust = records(execFileSync(compileNative(compileRust(ast, { resolution: 4 }), { out: join(work, 'layout-rust') }).binary, { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(c), shared(rust));
});

test('layout: the C subsample builds the AoS rows of the positions it drew', async () => {
  if (!CC) return;
  const sampled = source.replace('strategy grid', 'strategy subsample 3');
  const ast = parse(sampled);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 4 });
  const c = records(execFileSync(cbuild('layout-c-sub', sampled), { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(c), shared(report.eigenstates[0]));
  assert.equal(c.considered, 3);
  // The witness is handed the draw, not a range: a subsample is O(k), and the
  // proof obligation travels with the k positions the strategy chose.
  assert.match(emitC(ast, { resolution: 4 }), /eig_layout_witness_grid\(considered, draw\)/);
});

test('layout: the C layout dimension also decodes correctly in first position', async () => {
  if (!CC) return;
  const first = source.replace('x: int in [0, 2]\n    layout: layout { aos, soa }', 'layout: layout { aos, soa }\n    x: int in [0, 2]');
  const ast = parse(first);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 4 });
  const c = records(execFileSync(cbuild('layout-c-first', first), { encoding: 'utf8' }))[0];
  assert.deepEqual(shared(c), shared(report.eigenstates[0]));
  assert.deepEqual(c.eigenstates.map((e) => e.config.layout), ['aos', 'aos', 'aos', 'soa', 'soa', 'soa']);
});

test('layout: the C witness is live — a decoder that disagrees is fatal, not a result', async () => {
  if (!CC) return;
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, []);
  // Mutate the *forward* decoder only: the AoS row now reads the next x value,
  // so the two decoders disagree on the very first evaluated configuration. A
  // witness that is decoration would still print a full record; this one
  // refuses to.
  const mutated = emitC(ast, { resolution: 4 })
    .replace('out.x = eig_dim_grid_x[(i / 2) % 3];', 'out.x = eig_dim_grid_x[(i / 2 + 1) % 3];');
  assert.match(mutated, /out\.x = eig_dim_grid_x\[\(i \/ 2 \+ 1\) % 3\];/);
  const path = join(work, 'layout-witness-live');
  writeFileSync(`${path}.c`, mutated);
  buildC(mutated, { out: path });
  const r = spawnSync(path, { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /layout witness mismatch at configuration 0/);
  assert.equal(r.stdout, '', 'nothing is evaluated under a broken representation');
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
