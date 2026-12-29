// The store: one chain rule, two engines, one file.
//
// Until this slice `store` was `registered`, and the reason was specific: the
// chain lived in `src/program.mjs` as JavaScript over JSON, so the emitted
// binary could not compute it and the backend refused `store` by name. One
// engine enforcing what the other refuses is not enforcement.
//
// What is tested here is therefore the parity itself, on the one surface where
// a chain is observable (the head digest `replay` returns and the log file both
// engines write):
//
//   1. the same program gives the same head in both engines, in memory and on
//      disk, and the two log files are byte-identical;
//   2. a durable store is seeded once — a second run does not append a copy, and
//      prints the same head;
//   3. an edit and a deletion are both refused, with the same sentence;
//   4. a log written by a different program is refused, not silently adopted;
//   5. the encoding is pinned by a constant, so a change to it is loud.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { digestOf, encodeRecord, verifyLines, GENESIS, headAsInt } from '../src/store.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-store-'));
const toolchain = detectRustc();

const PROGRAM = `store log chained {
  record x = 1
  record y = 2
  record label = "boot"
}
fn main {
  print replay log
}
`;

function write(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

function run(file, extra = []) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--quiet', ...extra], { encoding: 'utf8' });
}

function buildNative(name, src, extra = []) {
  const rust = compileRust(parse(src), { source: name, ...extra });
  return compileNative(rust, { out: join(work, name) }).binary;
}

const readLog = (dir, store = 'log') => readFileSync(join(dir, `${store}.log`), 'utf8');

// ---------------------------------------------------------------------------
// 1. The rule itself
// ---------------------------------------------------------------------------

test('store: the chain rule is pinned, so a change to it is loud', () => {
  // These numbers are the format. If they move, the log written by an older
  // binary stops verifying and the test that says so should be the one that
  // fails first.
  const first = encodeRecord({ name: 'x', value: 1 });
  assert.equal(first.digest, '4757cf72');
  assert.equal(first.line, '4757cf72 -------- 78 int 1');
  const second = encodeRecord({ name: 'y', value: 2 }, first.digest);
  assert.equal(second.line, '7b3f334b 4757cf72 79 int 2');
  const third = encodeRecord({ name: 'label', value: 'boot' }, second.digest);
  assert.equal(third.line, 'f5906353 7b3f334b 6c6162656c str 626f6f74');
  // The whole log verifies, and its head is the int `replay` yields.
  const verified = verifyLines([first.line, second.line, third.line], 'log');
  assert.deepEqual([verified.records, verified.head], [3, 'f5906353']);
  assert.equal(headAsInt(verified.head), 4119880531);
  assert.equal(headAsInt(GENESIS), 0, 'an empty log has head 0');
});

test('store: an edit and a deletion are different failures with different sentences', () => {
  const edited = ['4757cf72 -------- 78 int 1', '7b3f334b 4757cf72 79 int 9'];
  assert.throws(() => verifyLines(edited, 'log'), /store 'log': an edit was detected at record 2/);
  const deleted = ['4757cf72 -------- 78 int 1', 'f5906353 7b3f334b 6c6162656c str 626f6f74'];
  assert.throws(() => verifyLines(deleted, 'log'),
    /store 'log': the chain does not link \(record 2 follows '4757cf72', not '7b3f334b'\) at record 2/);
  const garbage = ['not a record'];
  assert.throws(() => verifyLines(garbage, 'log'), /unreadable record at record 1/);
  // The digest depends on every field, which is the property the chain rests on.
  const base = digestOf(GENESIS, 'x', 'int', '1');
  for (const [name, type, payload] of [['y', 'int', '1'], ['x', 'int', '2'], ['x', 'str', '31']]) {
    assert.notEqual(digestOf(GENESIS, name, type, payload), base);
  }
});

// ---------------------------------------------------------------------------
// 2. Both engines, in memory
// ---------------------------------------------------------------------------

test('store: both engines print the same head without a log file', () => {
  const file = write('mem', PROGRAM);
  const interp = run(file);
  assert.equal(interp.status, 0, interp.stderr);
  assert.equal(interp.stdout.trim(), '4119880531');
  if (!toolchain) return;
  const native = spawnSync(buildNative('mem', PROGRAM), { encoding: 'utf8' });
  assert.equal(native.status, 0, native.stderr);
  assert.equal(native.stdout.trim(), '4119880531');
});

// ---------------------------------------------------------------------------
// 3. Both engines, on disk — the persistence claim
// ---------------------------------------------------------------------------

test('store: both engines write the same log, and a second run does not append', () => {
  const file = write('disk', PROGRAM);
  const iDir = join(work, 'i-dir');
  const nDir = join(work, 'n-dir');

  const first = run(file, ['--store', iDir]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), '4119880531');
  assert.ok(existsSync(join(iDir, 'log.log')), 'the interpreter writes the log');

  const again = run(file, ['--store', iDir]);
  assert.equal(again.stdout.trim(), '4119880531', 'a second run reads the same chain');
  assert.equal(readLog(iDir).trim().split('\n').length, 3, 'and does not append a second seed');

  if (!toolchain) return;
  const binary = buildNative('disk', PROGRAM, { storeDir: nDir });
  const nFirst = spawnSync(binary, { encoding: 'utf8' });
  assert.equal(nFirst.status, 0, nFirst.stderr);
  assert.equal(nFirst.stdout.trim(), '4119880531');
  const nAgain = spawnSync(binary, { encoding: 'utf8' });
  assert.equal(nAgain.stdout.trim(), '4119880531');

  assert.equal(readLog(iDir), readLog(nDir), 'the two engines write byte-identical logs');
});

test('store: an edit is refused by both engines with the same sentence', () => {
  const file = write('edit', PROGRAM);
  const iDir = join(work, 'edit-i');
  run(file, ['--store', iDir]);
  const tampered = readLog(iDir).replace(' int 2', ' int 9');
  assert.notEqual(tampered, readLog(iDir));

  const iTampered = (() => {
    const dir = join(work, 'edit-i2');
    run(file, ['--store', dir]);
    writeFileSync(join(dir, 'log.log'), tampered);
    return run(file, ['--store', dir]);
  })();
  assert.equal(iTampered.status, 1);
  assert.match(iTampered.stderr, /^store 'log': an edit was detected at record 2$/m);

  if (!toolchain) return;
  const nDir = join(work, 'edit-n');
  const binary = buildNative('edit', PROGRAM, { storeDir: nDir });
  spawnSync(binary, { encoding: 'utf8' });
  writeFileSync(join(nDir, 'log.log'), tampered);
  const nTampered = spawnSync(binary, { encoding: 'utf8' });
  assert.equal(nTampered.status, 1);
  // The sentence is the parity surface: the CLI adds no prefix for a store
  // failure, so the two stderr streams are the same line.
  assert.equal(nTampered.stderr.trim(), iTampered.stderr.trim());
});

test('store: a deletion is refused by both engines', () => {
  const file = write('del', PROGRAM);
  const iDir = join(work, 'del-i');
  run(file, ['--store', iDir]);
  const lines = readLog(iDir).trim().split('\n');
  writeFileSync(join(iDir, 'log.log'), [lines[0], lines[2]].join('\n'));
  const out = run(file, ['--store', iDir]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /the chain does not link/);

  if (!toolchain) return;
  const nDir = join(work, 'del-n');
  const binary = buildNative('del', PROGRAM, { storeDir: nDir });
  spawnSync(binary, { encoding: 'utf8' });
  writeFileSync(join(nDir, 'log.log'), [lines[0], lines[2]].join('\n'));
  const nOut = spawnSync(binary, { encoding: 'utf8' });
  assert.equal(nOut.status, 1);
  assert.equal(nOut.stderr.trim(), out.stderr.trim());
});

test('store: a log written by a different program is refused, not adopted', () => {
  const file = write('owner', PROGRAM);
  const dir = join(work, 'owner');
  run(file, ['--store', dir]);
  const other = write('other', `store log chained {
  record x = 1
  record z = 3
}
fn main { print replay log }
`);
  const out = run(other, ['--store', dir]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /store 'log': the log at .* was written by a different program \(record 2 is 'z' here and not in the file\)/);
});

// ---------------------------------------------------------------------------
// 4. Shape, status, and what is refused
// ---------------------------------------------------------------------------

test('store: ESIR carries the records, the encoding and the obligation', () => {
  const ast = parse(PROGRAM);
  checkProgram(ast);
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.status['store:log'], 'runtime_checked');
  assert.deepEqual(ir.module.stores.map((s) => [s.name, s.encoding, s.records.map((r) => [r.name, r.type])]),
    [['log', 'fnv1a32-chained-v1', [['x', 'int'], ['y', 'int'], ['label', 'str']]]]);
  assert.deepEqual(ir.module.inert, [], 'a store is no longer inert');
  assert.deepEqual(ir.support.native.refused, []);
  assert.ok(ir.support.native.lowered.includes('store'));
  const persistence = ir.obligations.find((o) => o.kind === 'persistence');
  assert.deepEqual([persistence.status, persistence.discharger], ['runtime_checked', 'both_engines']);
  assert.match(persistence.note, /fnv1a32-chained-v1/);
  assert.match(persistence.note, /--store <dir>/);
});

test('store: a value the chain cannot encode is refused at check time', () => {
  for (const [value, pattern] of [
    ['1.5', /a store holds int, bool or string values/],
    ['true', null],
    ['"ok"', null],
  ]) {
    const src = `store log chained { record x = ${value} }\nfn main { replay log }`;
    const { diagnostics } = checkProgram(parse(src));
    if (pattern === null) {
      assert.deepEqual(diagnostics, [], `${value} is encodable`);
    } else {
      assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics));
      assert.equal(diagnostics[0].code, 'ES0407');
      assert.match(diagnostics[0].message, pattern);
    }
  }
});

test('store: an empty store has head 0 in both engines', () => {
  const src = `store empty chained { }\nfn main { print replay empty }\n`;
  const file = write('empty', src);
  const out = run(file);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), '0');
  if (!toolchain) return;
  const native = spawnSync(buildNative('empty', src), { encoding: 'utf8' });
  assert.equal(native.stdout.trim(), '0');
});

test('store: replay works as a statement and as a value', () => {
  const src = `store log chained { record x = 1 }\nfn main { replay log let h: int = replay log print h }\n`;
  const file = write('both-forms', src);
  const out = run(file);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), String(parseInt(encodeRecord({ name: 'x', value: 1 }).digest, 16)));
});

test('store: a directory that cannot be used is one sentence, not a stack trace', () => {
  // The file system is the one part of a store the program did not choose: a
  // `--store` that names a file, or a log path that is a directory. Those used
  // to reach the user as a Node exception with a stack trace out of `mkdirSync`
  // (and no exit path at all), which is neither a diagnostic nor what the
  // binary prints. Both engines now name the store and the path, and only the
  // host's own wording at the end differs — the prefix is compared below.
  const file = write('fs-errors', PROGRAM);
  const blocked = join(work, 'not-a-directory');
  writeFileSync(blocked, '');
  const interp = run(file, ['--store', blocked]);
  assert.equal(interp.status, 1, 'a store that cannot be created is a failure');
  const lines = interp.stderr.trim().split('\n');
  assert.equal(lines.length, 1, `one sentence, not a trace:\n${interp.stderr}`);
  assert.match(lines[0], new RegExp(`^store 'log': cannot create ${blocked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: \\S`));
  assert.ok(!/\n\s+at /.test(interp.stderr), `stack frames leaked:\n${interp.stderr}`);

  // A log path that is a directory fails on the read, in both engines.
  const dirAsLog = join(work, 'log-is-a-dir');
  mkdirSync(join(dirAsLog, 'log.log'), { recursive: true });
  const asDir = run(file, ['--store', dirAsLog]);
  assert.equal(asDir.status, 1);
  assert.match(asDir.stderr.trim(), /^store 'log': cannot read \S+log\.log: \S/);

  if (!toolchain) return;
  const binary = buildNative('fs-errors', PROGRAM, { storeDir: blocked });
  const native = spawnSync(binary, [], { encoding: 'utf8' });
  assert.equal(native.status, 1);
  // Same store, same path, same verdict; the trailing reason is the host's.
  assert.match(native.stderr.trim(), new RegExp(`^store 'log': cannot create ${blocked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: \\S`));
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test('store: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
