// M2 measurement driver: methodology and units are part of the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  footprintDefinitions, measureBinary, median,
} from '../src/measure.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-measurement-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

test('measurement: median and the four footprint definitions use explicit file manifests', () => {
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([9, 1, 5, 3]), 5, 'the upper middle sample is used for an even run count');
  const executable = join(work, 'program');
  const stripped = join(work, 'program.stripped');
  const runtime = join(work, 'runtime.so');
  const staticDep = join(work, 'static.a');
  const asset = join(work, 'model.json');
  for (const [path, size] of [[executable, 100], [stripped, 80], [runtime, 20], [staticDep, 30], [asset, 40]]) {
    writeFileSync(path, Buffer.alloc(size));
  }
  const report = footprintDefinitions({
    binary: executable,
    strippedBinary: stripped,
    runtimeFiles: [runtime],
    staticFiles: [staticDep],
    deploymentFiles: [asset],
  });
  assert.deepEqual(report.definitions.map((d) => d.definition), [
    'executable_only',
    'executable_plus_runtime',
    'executable_plus_static_dependencies',
    'complete_deployment',
  ]);
  assert.deepEqual(report.definitions.map((d) => d.bytes), [80, 100, 110, 170]);
  assert.ok(report.definitions.every((d) => d.status === 'measured'));
  assert.match(report.non_claim, /must not be compared/);
  const overlapping = footprintDefinitions({
    binary: executable,
    strippedBinary: stripped,
    runtimeFiles: [runtime, runtime],
    staticFiles: [runtime],
    deploymentFiles: [asset, runtime],
  });
  assert.deepEqual(overlapping.definitions.map((d) => d.bytes), [80, 100, 100, 140],
    'a file in multiple manifests is counted once');
});

test('measurement: invalid run counts and backends fail closed', async () => {
  await assert.rejects(() => measureBinary(process.execPath, { runs: 0, strip: false }), /positive integer/);
  await assert.rejects(() => measureBinary(process.execPath, { runs: 1.5, strip: false }), /positive integer/);
});

test('measurement: a missing stripped executable is unavailable, never zero', () => {
  const executable = join(work, 'unstripped');
  writeFileSync(executable, Buffer.alloc(12));
  const report = footprintDefinitions({
    binary: executable, runtimeFiles: [], staticFiles: [], deploymentFiles: [],
  });
  assert.equal(report.definitions[0].bytes, null);
  assert.equal(report.definitions[0].status, 'unavailable');
  assert.equal(report.definitions[1].bytes, 12);
});

test('measurement: omitted manifests are unavailable rather than measured empty totals', async () => {
  const result = await measureBinary(process.execPath, {
    args: ['-e', ''], runs: 1, strip: false, runtimeFiles: [],
  });
  const definitions = new Map(result.footprint.definitions.map((d) => [d.definition, d]));
  assert.equal(definitions.get('executable_plus_runtime').status, 'measured');
  assert.equal(definitions.get('executable_plus_static_dependencies').status, 'unavailable');
  assert.equal(definitions.get('executable_plus_static_dependencies').bytes, null);
  assert.equal(definitions.get('complete_deployment').status, 'unavailable');
  assert.equal(definitions.get('complete_deployment').bytes, null);
  assert.equal(result.footprint.manifest_availability.static_dependencies, false);
  assert.equal(result.footprint.manifest_availability.deployment, false);

  // An explicitly empty manifest is a declaration, not an omitted one.
  const explicit = footprintDefinitions({
    binary: process.execPath, runtimeFiles: [], staticFiles: [], deploymentFiles: [],
  });
  assert.equal(explicit.definitions[2].status, 'measured');
  assert.equal(explicit.definitions[3].status, 'measured');
});

test('measurement: repeated child runs record time and RSS methodology', async () => {
  const result = await measureBinary(process.execPath, {
    args: ['-e', 'setTimeout(() => {}, 25)'],
    runs: 2,
    strip: false,
    runtimeFiles: [],
  });
  assert.equal(result.runs, 2);
  assert.equal(result.time.samples.length, 2);
  assert.ok(result.time.median > 0);
  assert.match(result.time.method, /process startup/);
  assert.match(result.memory.method, /unavailable|VmHWM/);
  assert.equal(result.footprint.definitions.length, 4);
  assert.equal(result.non_claim.includes('energy'), true);
});

test('measurement: Rust footprint profiles build and run the same program', () => {
  if (!detectRustc()) return;
  const source = 'fn main() { println!("42"); }';
  for (const profile of ['default', 'strip', 'lto', 'abort', 'small']) {
    const built = compileNative(source, { out: join(work, `profile-${profile}`), profile });
    assert.equal(built.profile, profile);
    assert.ok(Number.isFinite(built.optLevel) || built.optLevel === 'z');
    assert.ok(Array.isArray(built.flags));
    assert.ok(built.bytes > 0, `${profile}: binary has size`);
    assert.equal(execFileSync(built.binary, { encoding: 'utf8' }).trim(), '42');
  }
});

test('measurement: CLI emits a machine-readable measurement record', () => {
  if (!detectRustc()) return;
  const file = join(work, 'measure.es');
  writeFileSync(file, 'fn main { print 42 }\n');
  const output = execFileSync(process.execPath, [CLI, 'measure', file, '--profile', 'strip', '--runs', '1', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const result = JSON.parse(output);
  assert.equal(result.tool, 'eigenstate-measure');
  assert.equal(result.profile, 'strip');
  assert.equal(result.runs, 1);
  assert.equal(result.output.status, 0);
  assert.equal(result.output.stdout.trim(), '42');
  assert.equal(result.footprint.definitions.length, 4);
  assert.ok(result.build.bytes > 0);
  assert.ok(result.build.flags.includes('-Cstrip=symbols'));
  assert.ok(result.stripped_binary, 'a successful strip is recorded');
  assert.ok(existsSync(result.stripped_binary), 'the reported stripped artifact remains inspectable');
});

test('measurement: C footprint profiles build and run the same program', () => {
  if (!detectCc()) return;
  const source = '#include <stdio.h>\nint main(void) { puts("42"); return 0; }\n';
  for (const profile of ['default', 'strip', 'lto', 'small']) {
    const built = compileC(source, { out: join(work, `c-profile-${profile}`), profile });
    assert.equal(built.profile, profile);
    assert.ok(Number.isFinite(built.optLevel));
    assert.ok(Array.isArray(built.flags));
    assert.ok(built.bytes > 0, `${profile}: binary has size`);
    assert.equal(execFileSync(built.binary, { encoding: 'utf8' }).trim(), '42');
  }
});

test('measurement: CLI can measure the C backend with an explicit profile', () => {
  if (!detectCc()) return;
  const output = execFileSync(process.execPath, [
    CLI, 'measure', join(ROOT, 'examples', 'portable_search.es'),
    '--backend', 'c', '--profile', 'strip', '--runs', '1', '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  const result = JSON.parse(output);
  assert.equal(result.build.backend, 'c');
  assert.equal(result.profile, 'strip');
  assert.equal(result.output.status, 0);
  assert.equal(result.footprint.definitions.length, 4);
});
