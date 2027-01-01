// The store: one chain rule, three engines, one file.
//
// Until this slice `store` was `registered`, and the reason was specific: the
// chain lived in `src/program.mjs` as JavaScript over JSON, so the emitted
// binary could not compute it and the backend refused `store` by name. One
// engine enforcing what the other refuses is not enforcement.
//
// Three engines now: the C backend carries `src/store.mjs`'s chain as the Rust
// backend does (`src/codegen/c_store.mjs`), so every claim below is made of the
// interpreter, the Rust binary **and** the C binary. The port is also what made
// two divergences visible, both fixed here: a failed binding used to report the
// sentence and carry on in the interpreter (printing output the binaries never
// print), and a line whose digest was not eight lowercase hex digits was "an
// edit" in Rust and "unreadable" in the interpreter.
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
import { compileC as emitC } from '../src/codegen/c.mjs';
import {
  compileC as buildC, compileNative, detectCc, detectRustc,
} from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-store-'));
const toolchain = detectRustc();
const cc = detectCc();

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

function buildNative(name, src, extra = {}) {
  const rust = compileRust(parse(src), { source: name, ...extra });
  return compileNative(rust, { out: join(work, name) }).binary;
}

/** The same program through the C backend, with the same `--store` directory. */
function buildCBinary(name, src, extra = {}) {
  const c = emitC(parse(src), { source: name, ...extra });
  return buildC(c, { out: join(work, `${name}-c`) }).binary;
}

/**
 * Every run this file compares, in one table: the interpreter through the CLI
 * (which is what a reader runs) and each backend's binary. `storeFor(engine)`
 * names the directory that engine's store is opened on — the binaries bake it in
 * at compile time, exactly as `--store` does for the interpreter and for Rust.
 */
function engines(name, src, storeFor = null) {
  const dirOf = (engine) => (storeFor ? storeFor(engine) : null);
  const interpArgs = [CLI, 'run', write(name, src), '--quiet'];
  if (storeFor) interpArgs.push('--store', dirOf('interpreter'));
  const list = [{ engine: 'interpreter', storeDir: dirOf('interpreter'), cmd: [process.execPath, interpArgs] }];
  if (toolchain) {
    const dir = dirOf('rust');
    list.push({
      engine: 'rust',
      storeDir: dir,
      cmd: [buildNative(`${name}-bin-rust`, src, dir ? { storeDir: dir } : {}), []],
    });
  }
  if (cc) {
    const dir = dirOf('c');
    list.push({
      engine: 'c',
      storeDir: dir,
      cmd: [buildCBinary(`${name}-bin-c`, src, dir ? { storeDir: dir } : {}), []],
    });
  }
  return list;
}

function runEngine(entry) {
  const [cmd, args] = entry.cmd;
  return spawnSync(cmd, args, { encoding: 'utf8' });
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
// 2. Every engine, in memory
// ---------------------------------------------------------------------------

test('store: every engine prints the same head without a log file', () => {
  const list = engines('mem', PROGRAM);
  assert.equal(list.length, 3, 'the table must hold all three engines');
  for (const entry of list) {
    const out = runEngine(entry);
    assert.equal(out.status, 0, `${entry.engine}: ${out.stderr}`);
    assert.equal(out.stdout.trim(), '4119880531', entry.engine);
  }
});

// ---------------------------------------------------------------------------
// 3. Every engine, on disk — the persistence claim
// ---------------------------------------------------------------------------

test('store: every engine writes the same log, and a second run does not append', () => {
  const list = engines('disk', PROGRAM, (engine) => join(work, `disk-store-${engine}`));
  const texts = new Map();
  for (const entry of list) {
    const first = runEngine(entry);
    assert.equal(first.status, 0, `${entry.engine}: ${first.stderr}`);
    assert.equal(first.stdout.trim(), '4119880531', entry.engine);
    assert.ok(existsSync(join(entry.storeDir, 'log.log')), `${entry.engine} writes the log`);

    const again = runEngine(entry);
    assert.equal(again.status, 0, `${entry.engine} second run: ${again.stderr}`);
    assert.equal(again.stdout.trim(), '4119880531', `${entry.engine}: a second run reads the same chain`);
    const text = readLog(entry.storeDir);
    assert.equal(text.trim().split('\n').length, 3, `${entry.engine}: a second run must not append a seed`);
    texts.set(entry.engine, text);
  }
  // The files are the parity surface: same bytes, or the chain rule is not one
  // rule. The C backend's FNV-1a is a second implementation of the same
  // arithmetic, so this line is what says the two are the same function.
  const distinct = new Set(texts.values());
  assert.equal(distinct.size, 1, `logs differ:\n${[...texts].map(([e, t]) => `${e}:\n${t}`).join('\n')}`);
});

/** Run every engine once on its own directory, then tamper with every log. */
function tamper(name, mutate) {
  const list = engines(name, PROGRAM, (engine) => join(work, `${name}-store-${engine}`));
  const outs = [];
  for (const entry of list) {
    const first = runEngine(entry);
    assert.equal(first.status, 0, `${entry.engine} first run: ${first.stderr}`);
    const path = join(entry.storeDir, 'log.log');
    const lines = readLog(entry.storeDir).split('\n');
    writeFileSync(path, mutate(lines));
    const out = runEngine(entry);
    outs.push({ engine: entry.engine, status: out.status, stdout: out.stdout, stderr: out.stderr });
  }
  return outs;
}

// A sentence may name the log's path, and each engine opens its own directory, so
// the work directory and the per-engine suffix (`<tag>-store-<engine>`) are
// normalised away — everything else has to be identical.
const normalise = (text) => text.split(work).join('<work>').replace(/-store-[a-z]+/g, '-store');

function assertSameVerdict(outs, status, pattern) {
  for (const out of outs) {
    assert.equal(out.status, status, `${out.engine} (${pattern}): ${out.stderr}`);
    assert.match(out.stderr, pattern, out.engine);
  }
  const distinct = new Set(outs.map((o) => `${o.status}\u0000${normalise(o.stderr).trim()}`));
  assert.equal(distinct.size, 1, `the engines do not say the same thing:\n${[...distinct].join('\n---\n')}`);
}

test('store: an edit is refused by every engine with the same sentence', () => {
  const outs = tamper('edit', (lines) => lines.map((l, i) => (i === 1 ? l.replace(' int 2', ' int 9') : l)).join('\n'));
  assertSameVerdict(outs, 1, /^store 'log': an edit was detected at record 2$/m);
});

test('store: a deletion is refused by every engine', () => {
  const outs = tamper('del', (lines) => [lines[0], lines[2], lines[3]].join('\n'));
  assertSameVerdict(outs, 1,
    /^store 'log': the chain does not link \(record 2 follows '4757cf72', not '7b3f334b'\) at record 2$/m);
});

test('store: a line that is not a record is unreadable in every engine', () => {
  // The shape of a line is decided before its meaning. `src/store.mjs`'s
  // `parseLine` is the rule — five fields, a lowercase hex digest, an optional
  // lowercase hex `prev`, and one of three tags — and a line that is not a record
  // cannot have been *edited*, because there is nothing there to hash. Rust used
  // to judge such a line an `edit` while the interpreter judged it `unreadable`;
  // the port to C made the disagreement visible, and this is the test that says
  // all three now read the same rule.
  const cases = {
    'a digest that is not hex': (l) => l.replace(/^[0-9a-f]{8}/, 'zzzzzzzz'),
    'a digest in uppercase': (l) => l.replace(/^[0-9a-f]{8}/, (d) => d.toUpperCase()),
    'a previous digest in uppercase': (l) => l.replace(/^([0-9a-f]{8}) ([0-9a-f]{8})/, (m, a) => `${a} ${m.split(' ')[1].toUpperCase()}`),
    'a tag outside int, bool and str': (l) => l.replace(' int ', ' flt '),
    'a line with three fields': () => 'not a record',
    'a payload that is not the tag it claims': () => '7b3f334b 4757cf72 79 int nope',
  };
  for (const [what, mutate] of Object.entries(cases)) {
    const outs = tamper(`shape-${what.replace(/[^a-z]+/gi, '-').toLowerCase()}`, (lines) =>
      lines.map((l, i) => (i === 1 ? mutate(l) : l)).join('\n'));
    // The last case is a well-formed line whose digest does not cover its
    // payload: that one *is* an edit, and the sentence says so.
    assertSameVerdict(outs, 1, /^store 'log': (unreadable record|an edit was detected) at record 2$/m);
  }
});

test('store: a blank line is not a record, and the sentences count records', () => {
  // `verifyLines` drops blank lines rather than calling them unreadable, so the
  // record numbers in a sentence are numbers of records, not of lines. The C and
  // Rust readers split the file into lines for a different reason than the
  // interpreter, so this is the claim that all three agree about what a record is:
  // inserting a blank line changes nothing, and inserting one before an edited
  // record still names that record as number 2.
  const harmless = engines('blank', PROGRAM, (engine) => join(work, `blank-store-${engine}`));
  for (const entry of harmless) {
    assert.equal(runEngine(entry).status, 0, `${entry.engine}: seeding`);
    const path = join(entry.storeDir, 'log.log');
    writeFileSync(path, readLog(entry.storeDir).replace('\n', '\n\n'));
    const out = runEngine(entry);
    assert.equal(out.status, 0, `${entry.engine}: a blank line must not break the chain: ${out.stderr}`);
    assert.equal(out.stdout.trim(), '4119880531', entry.engine);
  }
  const outs = tamper('blank-edit', (lines) =>
    [lines[0], '', lines[1].replace(' int 2', ' int 9'), lines[2], lines[3]].join('\n'));
  assertSameVerdict(outs, 1, /^store 'log': an edit was detected at record 2$/m);
});

test('store: a failed store stops the declaration pass, not just the run', () => {
  // The binaries exit inside the failing store's own initialiser, so a store
  // declared after it is never opened and never writes a file. The interpreter
  // used to keep binding declarations — it closed the run early, but not the
  // declaration pass — which meant a second log file appeared on disk that no
  // other engine would have written. `second.log` is deleted before the run for
  // exactly that reason: its absence afterwards is the claim.
  const src = `store first chained { record a = 1 }
store second chained { record b = 2 }
fn main { print replay first print replay second }
`;
  const list = engines('two', src, (engine) => join(work, `two-store-${engine}`));
  for (const entry of list) {
    assert.equal(runEngine(entry).status, 0, `${entry.engine}: seeding`);
    writeFileSync(join(entry.storeDir, 'first.log'), readLog(entry.storeDir, 'first').replace(' int 1', ' int 9'));
    rmSync(join(entry.storeDir, 'second.log'));
  }
  const outs = [];
  for (const entry of list) {
    const out = runEngine(entry);
    outs.push({ engine: entry.engine, status: out.status, stdout: out.stdout, stderr: out.stderr });
    assert.ok(!existsSync(join(entry.storeDir, 'second.log')),
      `${entry.engine}: a store declared after a failed one must not be opened`);
  }
  assertSameVerdict(outs, 1, /^store 'first': an edit was detected at record 1$/m);
  for (const out of outs) assert.equal(out.stdout, '', out.engine);
});

test('store: a log written by a different program is refused, not adopted', () => {
  const other = `store log chained {
  record boot = 1
  record zzz = 3
}
fn main { print replay log }
`;
  for (const entry of engines('owner', PROGRAM, (engine) => join(work, `owner-store-${engine}`))) {
    const first = runEngine(entry);
    assert.equal(first.status, 0, `${entry.engine} first run: ${first.stderr}`);
  }
  const outs = [];
  for (const entry of engines('other', other, (engine) => join(work, `owner-store-${engine}`))) {
    const out = runEngine(entry);
    outs.push({ engine: entry.engine, status: out.status, stdout: out.stdout, stderr: out.stderr });
  }
  assertSameVerdict(outs, 1,
    /^store 'log': the log at .* was written by a different program \(record 1 is 'boot' here and not in the file\) — delete the file to start over$/m);
});

test('store: a store that cannot be opened stops the program before its own output', () => {
  // Found by writing the C backend's open-before-main: the interpreter *reported*
  // a failed binding and then ran `main` anyway, so a program that printed before
  // replaying printed `7` here and nothing in either binary. A store is bound
  // before anything runs or it stops the run — one engine's partial output is not
  // a cosmetic difference, it is a divergence in what the program did.
  const src = `store log chained {
  record x = 1
  record y = 2
}
fn main {
  print 7
  print replay log
}
`;
  const list = engines('early', src, (engine) => join(work, `early-${engine}`));
  for (const entry of list) {
    const first = runEngine(entry);
    assert.equal(first.status, 0, `${entry.engine} first run: ${first.stderr}`);
    assert.equal(first.stdout, '7\n' + '2067739467\n', `${entry.engine}: the healthy run prints both lines`);
    const path = join(entry.storeDir, 'log.log');
    writeFileSync(path, readLog(entry.storeDir).replace(' int 2', ' int 9'));
  }
  const outs = [];
  for (const entry of list) {
    const out = runEngine(entry);
    outs.push({ engine: entry.engine, status: out.status, stdout: out.stdout, stderr: out.stderr });
  }
  assertSameVerdict(outs, 1, /^store 'log': an edit was detected at record 2$/m);
  for (const out of outs) {
    assert.equal(out.stdout, '', `${out.engine}: nothing may be printed before the store is opened`);
  }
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

test('store: an empty store has head 0 in every engine', () => {
  const src = `store empty chained { }\nfn main { print replay empty }\n`;
  for (const entry of engines('empty', src)) {
    const out = runEngine(entry);
    assert.equal(out.status, 0, `${entry.engine}: ${out.stderr}`);
    assert.equal(out.stdout.trim(), '0', entry.engine);
  }
});

test('store: replay works as a statement and as a value in every engine', () => {
  const src = `store log chained { record x = 1 }\nfn main { replay log let h: int = replay log print h }\n`;
  const want = String(parseInt(encodeRecord({ name: 'x', value: 1 }).digest, 16));
  const list = engines('both-forms', src, (engine) => join(work, `both-forms-store-${engine}`));
  for (const entry of list) {
    // Twice: the statement form and the value form must agree with each other,
    // and a second run must read the same log rather than append to it.
    for (const pass of ['first', 'second']) {
      const out = runEngine(entry);
      assert.equal(out.status, 0, `${entry.engine} (${pass}): ${out.stderr}`);
      assert.equal(out.stdout.trim(), want, `${entry.engine} (${pass})`);
    }
    assert.equal(readLog(entry.storeDir).trim().split('\n').length, 1, `${entry.engine}: one record, not two`);
  }
});

test('store: a directory that cannot be used is one sentence, not a stack trace', () => {
  // The file system is the one part of a store the program did not choose: a
  // `--store` that names a file, or a log path that is a directory. Those used
  // to reach the user as a Node exception with a stack trace out of `mkdirSync`
  // (and no exit path at all), which is neither a diagnostic nor what the
  // binary prints.
  //
  // What is compared is the sentence's *prefix* — `store '<name>': cannot
  // <operation> <path>:` — because the reason after the colon is the host's
  // own wording, and the three hosts say it differently: Node reports
  // `EEXIST`, C `strerror(errno)` says `File exists`, and Rust appends
  // `(os error 17)`. Naming the store, the operation and the path is the
  // contract; translating every host's errno table into one dialect is not,
  // and pretending to would be a claim about platforms rather than about this
  // program. The reason is still required to be non-empty, so a failure cannot
  // become a sentence that says nothing.
  const file = write('fs-errors', PROGRAM);
  const blocked = join(work, 'not-a-directory');
  writeFileSync(blocked, '');
  const quoted = blocked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const check = (engine, stderr, pattern) => {
    const lines = stderr.trim().split('\n');
    assert.equal(lines.length, 1, `${engine}: one sentence, not a trace:\n${stderr}`);
    assert.match(lines[0], pattern, engine);
    assert.ok(!/\n\s+at /.test(stderr), `${engine}: stack frames leaked:\n${stderr}`);
  };

  const interp = run(file, ['--store', blocked]);
  assert.equal(interp.status, 1, 'a store that cannot be created is a failure');
  check('interpreter', interp.stderr, new RegExp(`^store 'log': cannot create ${quoted}: \\S`));

  // A log path that is a directory fails on the read, in every engine.
  const dirAsLog = (engine) => {
    const dir = join(work, `log-is-a-dir-${engine}`);
    mkdirSync(join(dir, 'log.log'), { recursive: true });
    return dir;
  };
  const asDir = run(file, ['--store', dirAsLog('interpreter')]);
  assert.equal(asDir.status, 1);
  assert.match(asDir.stderr.trim(), /^store 'log': cannot read \S+log\.log: \S/);

  const list = engines('fs-errors', PROGRAM, (engine) => (engine === 'interpreter'
    ? dirAsLog('interpreter-read')
    : blocked));
  for (const entry of list.filter((e) => e.engine !== 'interpreter')) {
    const out = runEngine(entry);
    assert.equal(out.status, 1, `${entry.engine}: a store that cannot be created is a failure`);
    // Same store, same path, same verdict; the trailing reason is the host's.
    check(entry.engine, out.stderr, new RegExp(`^store 'log': cannot create ${quoted}: \\S`));
  }
  const readList = engines('fs-errors-read', PROGRAM, dirAsLog);
  for (const entry of readList) {
    const out = runEngine(entry);
    assert.equal(out.status, 1, `${entry.engine}: a log that is a directory is a failure`);
    check(entry.engine, out.stderr, /^store 'log': cannot read \S+log\.log: \S/);
  }
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test('store: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
