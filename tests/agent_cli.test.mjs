// The agent-facing interface: machine-readable diagnostics, doctor, guide and
// capability reports.
//
// These are not cosmetic tests. The contract they pin is what makes a coding
// agent's loop cheap:
//
//   * `check --json` is valid JSON on success, on a check failure and on a
//     parse error, with a stable code, a line and a fix when the message names
//     one — and the exit code still tells the truth;
//   * `doctor --json` answers "what can this checkout do" without running
//     anything heavy;
//   * `guide` is offline and every topic it advertises resolves;
//   * `compile --support --json` refuses from the IR (no Rust needed);
//   * the code table in src/diagnostics.mjs and docs/DIAGNOSTICS.md agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { BACKEND_SUPPORT } from '../src/esir.mjs';
import { fileURLToPath } from 'node:url';
import { CODES, codeFor, fixFrom, diagnosticFrom } from '../src/diagnostics.mjs';
import { guideIndex, guide } from '../src/guide.mjs';
import { GUIDE_TOPICS } from '../src/guide.mjs';
import { SHAPES } from './generator.mjs';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function runJson(args) {
  const r = run(args);
  let doc;
  try {
    doc = JSON.parse(r.stdout);
  } catch (e) {
    assert.fail(`expected JSON on stdout for '${args.join(' ')}', got:\n${r.stdout}\n${r.stderr}`);
  }
  return { ...r, doc };
}

test('agent: check --json reports a clean program as records, not prose', () => {
  const { status, doc } = runJson(['check', 'examples/orbital_design.es', '--json']);
  assert.equal(status, 0);
  assert.equal(doc.ok, true);
  assert.equal(doc.exit, 0);
  assert.equal(doc.file, 'examples/orbital_design.es');
  assert.deepEqual(doc.diagnostics, []);
  assert.equal(doc.summary.declarations, 25);
  assert.ok(doc.declarations.length === 25);
  assert.ok(doc.declarations.every((d) => d.kind && d.status));
  assert.ok(doc.declarations.every((d) => Number.isInteger(d.line)),
    'every declaration carries the line an agent can jump to');
  const search = doc.declarations.find((d) => d.kind === 'Eigenstate');
  assert.equal(search.status, 'runtime_checked');
  assert.ok(doc.native && doc.native.lowers === true,
    'a fully lowerable program says so at check time, not at compile time');
});

test('agent: a scope reports statically_checked, and its body lowers in both backends', () => {
  const { status, doc } = runJson(['check', 'examples/capability_scope.es', '--json']);
  assert.equal(status, 0);
  const scope = doc.declarations.find((d) => d.kind === 'Scope');
  assert.equal(scope.status, 'statically_checked',
    'a scope whose body was type-checked with the grant narrowed is not "registered"');
  assert.equal(doc.ok, true);
  // The construct is checked *and* lowered since docs/ESIR-v0.2.md §1.40: the
  // body is one emitted function called before the user's `main`. The record the
  // agent reads has to say so, or it would reach for the interpreter for a
  // program both binaries run.
  // (`check --json` answers "would this program lower" with a boolean, while
  // `doctor --json` answers "what can this backend lower" with the record's list.)
  assert.equal(doc.native.lowers, true);
  assert.ok(!doc.native.refused.includes('scope'), doc.native.refused.join(', '));
});

test('agent: check --json on a refusal carries code, line and fix, and exit 1', () => {
  const { status, doc } = runJson(['check', 'examples/units_mixed_refused.es', '--json']);
  assert.equal(status, 1);
  assert.equal(doc.ok, false);
  assert.equal(doc.exit, 1);
  assert.equal(doc.diagnostics.length, 1);
  const d = doc.diagnostics[0];
  assert.equal(d.code, 'ES0303');
  assert.equal(d.category, 'dimensions');
  assert.match(d.message, /same dimension, different units/);
  assert.equal(d.fix, 'let b_in_km: real<km> = b');
  assert.equal(d.line, 22);
  assert.equal(d.declaration, 'main');
  // A failed check still reports what the backend would have done.
  assert.ok(doc.native);
});

test('agent: a parse error is a diagnostic record too (ES0100), never bare prose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'es-agent-'));
  const file = join(dir, 'broken.es');
  writeFileSync(file, 'fn main {\n  let x = \n}\n');
  const { status, doc } = runJson(['check', file, '--json']);
  assert.equal(status, 1);
  assert.equal(doc.ok, false);
  assert.equal(doc.diagnostics.length, 1);
  assert.equal(doc.diagnostics[0].code, 'ES0100');
  assert.match(doc.diagnostics[0].message, /line 3/);
  assert.equal(doc.diagnostics[0].line, 3);
});

test('agent: human check output names the code, the location and the fix', () => {
  const r = run(['check', 'examples/units_mixed_refused.es']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CHECK FAILED in examples\/units_mixed_refused\.es \(1 error\(s\)\)/);
  assert.match(r.stderr, /units_mixed_refused\.es:22\s+ES0303/);
  assert.match(r.stderr, /fix: let b_in_km: real<km> = b/);
});

test('agent: doctor --json answers the environment question in one shot', () => {
  const { status, doc } = runJson(['doctor', '--json']);
  assert.equal(status, 0);
  assert.equal(doc.tool, 'eigenstate');
  assert.equal(doc.version, '0.2.0');
  assert.ok(doc.node.startsWith('v'));
  assert.equal(doc.esir, '0.2.0');
  assert.equal(doc.interpreter, 'ready');
  assert.ok(typeof doc.native.available === 'boolean');
  assert.ok(doc.native.lowers.includes('space'));
  // `service` (docs/ESIR-v0.2.md §1.39) and `scope` (§1.40) lowered; the
  // statements the backend still refuses are named here, one of them, so the
  // claim is not vacuous.
  assert.ok(doc.native.lowers.includes('service'));
  assert.ok(doc.native.lowers.includes('scope'));
  assert.ok(doc.native.refuses.includes('provide'));
  // The list is the backend record itself, not a copy of it: it used to read a
  // field that does not exist and fall back to a seven-kind hardcoded array, so
  // `doctor` under-reported every kind the backend had gained since (§1.39).
  assert.deepEqual(doc.native.lowers, BACKEND_SUPPORT.native.loweredSummary);
  assert.deepEqual(doc.c.lowers, BACKEND_SUPPORT.c.loweredSummary);
  // `certify` is lowered now; what the backend still refuses is the part of it
  // it cannot enclose, and the doctor output names that part rather than the
  // strategy (docs/ESIR-v0.2.md §1.13).
  assert.ok(!doc.native.refuses.some((r) => /strategy 'certify'/.test(r)), 'certify lowers now');
  // Whether joules can be measured on this host is part of "what can this
  // checkout do", and it is answered by the same probe `measure --energy` uses:
  // available, or the paths that were tried (src/energy.mjs).
  assert.equal(typeof doc.energy.available, 'boolean');
  assert.ok(Array.isArray(doc.energy.probed) && doc.energy.probed.length >= 1);
  assert.match(doc.energy.command, /measure .*--energy/);
  if (!doc.energy.available) {
    assert.ok(doc.energy.probed.every((entry) => typeof entry.status === 'string'));
  }
  assert.ok(doc.loops.fast.includes('test:fast'));
  assert.ok(doc.examples.includes('orbital_design.es'));
});

test('agent: the human report states the narrowing, and a missing gap as none', () => {
  // The report is the interface most readers see, so the two things §1.48–§1.52
  // added must be visible there and not only in the JSON record (docs/ESIR-v0.2.md):
  // which pass each constraint got, and a gap that was never proven printed as
  // `none` rather than as JavaScript's `Infinity`.
  const dir = mkdtempSync(join(tmpdir(), 'eig-report-'));
  const ruled = join(dir, 'ruled.es');
  writeFileSync(ruled, `
space s { x: real in [0.0, 2.0]  y: real in [0.0, 2.0] }
constraint hp { cfg.x + cfg.y >= 1.0 }
eigenstate { space s subject to [hp] minimize (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err strategy certify 0.00001 mode one }
`);
  const out = execFileSync(process.execPath, [CLI, 'run', ruled], { encoding: 'utf8' });
  assert.match(out, /narrowing: hp\(inverse_rules\)/);

  const starving = join(dir, 'starving.es');
  writeFileSync(starving, `
space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
constraint band { cfg.x + cfg.y >= 0.6 && cfg.x + cfg.y <= 0.65 }
eigenstate { space s subject to [band] minimize cfg.x as err strategy certify 0.001 1 mode one }
`);
  const empty = execFileSync(process.execPath, [CLI, 'run', starving], { encoding: 'utf8' });
  assert.match(empty, /narrowing: band\(bisection_only\)/);
  // The JSON record is where the gap is: `null`, because no gap was proven.
  const record = JSON.parse(execFileSync(process.execPath, [CLI, 'run', starving, '--json'], { encoding: 'utf8' }));
  assert.equal(record.eigenstates[0].certified.gap, null);
  assert.deepEqual(record.eigenstates[0].certified.narrowing,
    [{ constraint: 'band', method: 'bisection_only' }]);
});

test('agent: compile --support --json refuses from the IR without a toolchain', () => {
  const ok = runJson(['compile', 'examples/orbital_design.es', '--support', '--json']);
  assert.equal(ok.status, 0);
  assert.equal(ok.doc.lowers, true);
  assert.deepEqual(ok.doc.refused, []);

  // The certified example lowers: interval branch and bound is emitted, not
  // refused, as of this slice.
  const certified = runJson(['compile', 'examples/certified_beam.es', '--support', '--json']);
  assert.equal(certified.status, 0);
  assert.equal(certified.doc.lowers, true);
  assert.deepEqual(certified.doc.refused, []);

  // A certified search over an enum dimension is still refused, by name and
  // with the reason, before any toolchain is involved.
  const dir = mkdtempSync(join(tmpdir(), 'es-support-'));
  const file = join(dir, 'enum_certify.es');
  writeFileSync(file, `
    space s { kind: enum { fast, exact } x: real in [0.0, 2.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.0001 mode one }`);
  const refused = runJson(['compile', file, '--support', '--json']);
  assert.equal(refused.status, 0);
  assert.equal(refused.doc.lowers, false);
  assert.match(refused.doc.refused.join('\n'), /strategy 'certify': dimension 'kind' of space 's' is enum/);
});

test('agent: compile --support --backend c answers in both shapes (uniform support record)', () => {
  // Regression: ir.support.c carried no `inert` (only native did), so the
  // text printer crashed on `.join` and the JSON shape differed per backend.
  const text = run(['compile', 'examples/portable_search.es', '--support', '--backend', 'c']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /inert:\s+capability, quantity, cost/);

  const json = runJson(['compile', 'examples/portable_search.es', '--support', '--backend', 'c', '--json']);
  assert.equal(json.status, 0);
  assert.equal(json.doc.backend, 'c');
  assert.deepEqual(json.doc.inert, ['capability', 'quantity', 'cost']);
});

test('agent: guide is offline and every advertised topic resolves', () => {
  const index = runJson(['guide', '--json']);
  assert.equal(index.status, 0);
  const names = index.doc.topics.map((t) => t.name);
  for (const required of ['start', 'workflow', 'diagnostics', 'claims']) {
    assert.ok(names.includes(required), `guide must offer '${required}'`);
  }
  for (const name of names) {
    const topic = runJson(['guide', name, '--json']);
    assert.equal(topic.status, 0);
    assert.equal(topic.doc.name, name);
    assert.ok(topic.doc.body.length > 100, `${name} must have a real body`);
  }
  const bad = run(['guide', 'not-a-topic']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown topic 'not-a-topic'/);
  assert.match(bad.stderr, /available: /);
});

test('agent: the guide covers every mechanism its index promises', () => {
  assert.deepEqual(guideIndex().map((t) => t.name), GUIDE_TOPICS);
  const diagnostics = guide('diagnostics');
  assert.match(diagnostics.body, /ES0303/);
  const claims = guide('claims');
  assert.match(claims.body, /never be claimed|may never/i);
  assert.equal(guide('nope'), null);
});

test('agent: diagnostic codes are stable, documented and used consistently', () => {
  // Every documented code exists in the table, and every table code is
  // documented. This is the anti-drift test for docs/DIAGNOSTICS.md.
  const doc = readFileSync(join(ROOT, 'docs', 'DIAGNOSTICS.md'), 'utf8');
  const documented = new Set([...doc.matchAll(/`(ES\d{4})`/g)].map((m) => m[1]));
  const declared = new Set(Object.keys(CODES));
  assert.deepEqual([...documented].sort(), [...declared].sort());

  // Messages the checker really emits map to the codes the table promises.
  assert.equal(codeFor("objective 'energy' has no calibrated model: energy is measured, not declared"), 'ES0409');
  assert.equal(codeFor("unbound identifier 'x'"), 'ES0201');
  assert.equal(codeFor("duplicate space 's'"), 'ES0205');
  assert.equal(codeFor("operator '+': dimension mismatch — real<L> and real<T> cannot be combined"), 'ES0302');
  assert.equal(codeFor("operator '+': cannot combine real<km> and real<m> — same dimension, different units; convert one of them first, e.g. 'x'"), 'ES0303');
  assert.equal(codeFor("function 'f' may complete without returning real"), 'ES0301');
  assert.equal(codeFor("quantity 'v': exactly one 'dimension' is required, found 2 — a quantity names one dimension"), 'ES0307');
  assert.equal(codeFor("quantity 'v' fact 'f': needs a unit — a quantity's constant is a dimensioned value"), 'ES0307');
  assert.equal(codeFor("parameter 'x' of 'f': 'v' is a quantity; write 'real<v>'"), 'ES0301');
  assert.equal(codeFor("budget 'w': the limit must be a positive integer literal, got '0'"), 'ES0403');
  assert.equal(codeFor("budget 'w': bounds the configurations a search evaluates, but the program declares no 'eigenstate' search"), 'ES0403');
  // The `scope` refusal is gone: a scope runs, and narrows. What used to be
  // ES0601 (no engine executes it) is now an attenuation refusal — a gated call
  // from a body that does not hold the capability — which is the authority
  // family, exactly like the same call from a function.
  const attenuation = "service 'db' method 'get' requires capability 'net', which scope 'sandbox' does not hold; add 'requires [net]' or widen the enclosing 'requires' list";
  assert.equal(codeFor(attenuation), 'ES0502');
  assert.equal(codeFor(attenuation), codeFor("service 'db' method 'get' requires capability 'net'"));
  assert.match(codeFor('something else entirely'), /^ES\d{4}$/);

  // A fix is extracted from the message, never invented.
  assert.equal(fixFrom('note: nothing actionable here'), null);
  const d = diagnosticFrom("operator '+': dimension mismatch — real<L> and real<T> cannot be combined", { line: 9 });
  assert.equal(d.fix, null);
  assert.equal(d.line, 9);
  assert.equal(d.severity, 'error');
});

test('agent: checker keeps errors[] and diagnostics[] in lockstep', () => {
  const ast = parse(`
    fn main {
      let a: real<km> = 1 km
      let b: real<m> = 2 m
      print a + b
    }
  `);
  const { errors, diagnostics } = checkProgram(ast);
  assert.equal(errors.length, diagnostics.length);
  for (let i = 0; i < errors.length; i++) {
    assert.equal(errors[i], diagnostics[i].message);
    assert.ok(CODES[diagnostics[i].code], 'every diagnostic carries a known code');
  }
  assert.equal(diagnostics[0].line, 5, 'the line is the statement, not the file');
});

test('agent: parser attaches lines to declarations and statements', () => {
  const ast = parse('space s { x: int in [1, 2] }\n\nfn main {\n  let y: int = 3\n  print y\n}\n');
  assert.equal(ast.decls[0].line, 1);
  assert.equal(ast.decls[1].line, 3);
  assert.equal(ast.decls[1].body[0].line, 4);
  assert.equal(ast.decls[1].body[1].line, 5);
  assert.equal(ast.decls[0].dims[0].line, 1);
});

test('agent: --json flag is harmless on the commands that already had it', () => {
  const lineage = runJson(['lineage', 'examples/orbital_design.es', '--json']);
  assert.equal(lineage.status, 0);
  assert.ok(Array.isArray(lineage.doc.nodes));
  const esir = runJson(['esir', 'examples/orbital_design.es', '--json']);
  assert.equal(esir.status, 0);
  assert.equal(esir.doc.esir, '0.2.0');
});

test('agent: the skill and AGENTS.md point at commands that exist', () => {
  const skill = readFileSync(join(ROOT, 'skills', 'eigenstate', 'SKILL.md'), 'utf8');
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8');
  for (const text of [skill, agents]) {
    // Every `eigenstate <cmd>` mentioned by the docs must be a real subcommand.
    const cmds = new Set([...text.matchAll(/eigenstate\.mjs ([a-z]+)/g)].map((m) => m[1]));
    for (const cmd of cmds) {
      assert.ok(['run', 'check', 'solve', 'compile', 'esir', 'lineage', 'doctor', 'guide'].includes(cmd),
        `documented subcommand '${cmd}' must exist`);
    }
    assert.match(text, /npm (ci|test)/, 'the docs must say how to verify');
  }
  assert.match(skill, /check --json/);
  assert.match(agents, /npm test/);
  // The skill's honesty section is the point of the repository; keep it there.
  assert.match(skill, /Never call a sampled result optimal|never call a runtime observation/i);
});

test('agent: the claims topic names parity as agreement, not rightness (ESIR §1.61)', () => {
  // The rule exists because this repository broke it for months: three engines
  // agreed, every parity suite was green, and all three certified the wrong
  // answer (§1.55). A claims list that forbids a speedup it did not measure has
  // to forbid this too, and it has to point at the tests that do it right.
  const claims = guide('claims').body;
  assert.match(claims, /"two engines agree" as "the answer is right"/);
  assert.match(claims, /§1\.55/);
  for (const file of ['tests/known_optima.test.mjs', 'tests/certified_parity.test.mjs', 'tests/certify_c.test.mjs']) {
    assert.ok(claims.includes(file), `the claims topic must name ${file}`);
    assert.ok(existsSync(join(ROOT, file)), `${file} is named but does not exist`);
  }
  // And the fuzz shape it points at is a real one, not a name the guide invented.
  assert.ok(SHAPES.includes('certify_truth'), 'the guide names a fuzz shape that does not exist');
});

test('agent: an unknown option is refused by name, with a suggestion (ESIR §1.67)', () => {
  // Before §1.67 an unrecognised `--flag` fell through to the file list: the
  // command ran, ignored the option, and reported success. A typo that silently
  // does nothing is worse than a refusal, because the user believes the setting
  // took effect — the same class of defect as a certificate that reports a gap
  // it cannot prove.
  const refused = spawnSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'check', join(ROOT, 'examples', 'certified_mixer.es'), '--jsn'],
    { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown option '--jsn' — did you mean '--json'\?/);
  assert.match(refused.stderr, /^available: --resolution/m);
  // A word that is not close to any flag gets the refusal without the guess: the
  // suggestion is a claim, and an invented one would be worse than none.
  const far = spawnSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'run', join(ROOT, 'examples', 'certified_mixer.es'), '--certify-split', 'bound'],
    { encoding: 'utf8' });
  assert.equal(far.status, 2);
  assert.match(far.stderr, /unknown option '--certify-split'\n/);
  assert.doesNotMatch(far.stderr, /did you mean/);
  assert.equal(far.stdout, '', 'nothing may run once an option is refused');
  // And the same command without the flag still runs, so the refusal is about the
  // flag and not about the command.
  const ok = spawnSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'check', join(ROOT, 'examples', 'certified_mixer.es'), '--json'],
    { encoding: 'utf8' });
  assert.equal(ok.status, 0);
});

test('§1.70 an integer flag that is not an integer is refused by name', () => {
  // `--resolution 1.5` used to be accepted and silently truncated by the loop
  // that consumed it: `run` on a 2-field grid program reported the same 2x2
  // sample as `--resolution 1` while the report echoed nothing about the
  // fraction. And `--resolution abc` printed "Invalid --resolution value: NaN",
  // which names neither the argument nor the fault.
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), ...args], { encoding: 'utf8' });
  const file = join(ROOT, 'examples', 'certified_mixer.es');

  for (const bad of ['1.5', 'abc', '0', '-1', '']) {
    const r = cli('check', file, '--resolution', bad);
    assert.equal(r.status, 2, `--resolution '${bad}' must be refused (exit 2), got ${r.status}`);
    assert.match(r.stderr, new RegExp(`Invalid --resolution value: '${bad === '' ? '' : bad}'`));
    assert.equal(r.stdout, '', 'a refused argument may not run the command');
  }
  // The text is echoed as given, not as a parsed number.
  assert.match(cli('check', file, '--resolution', 'abc').stderr, /Invalid --resolution value: 'abc' — expected an integer >= 1/);
  assert.match(cli('measure', file, '--runs', '2.5').stderr, /Invalid --runs value: '2.5' — expected an integer >= 1/);
  assert.match(cli('measure', file, '--energy', '--idle-ms', '-5').stderr, /Invalid --idle-ms value: '-5' — expected a number >= 0/);

  // A value-taking flag at the end of the command line used to read `undefined`
  // into the flag; it now says what is missing.
  for (const flag of ['--resolution', '--runs', '--cache', '--promotion', '--emit-c', '--out']) {
    const r = cli('run', file, flag);
    assert.equal(r.status, 2, `${flag} with no value must be refused`);
    assert.match(r.stderr, new RegExp(`option '${flag}' needs a value`));
  }
  // The same command with an integer still runs.
  assert.equal(cli('run', file, '--resolution', '4').status, 0);
});

test('§1.71 an option the command does not read is refused, not ignored', () => {
  // Before this, every flag parsed on every command and most of them were then
  // dropped on the floor: `check f.es --profile lto`, `run f.es --runs 9` and
  // `esir f.es --energy` all exited 0 with the option ignored. `--profile` is the
  // sharpest case — on `measure` it selects the build profile, on `check` there
  // is nothing for it to act on, and a program declares its own profiles in
  // source.
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), ...args], { encoding: 'utf8' });
  const file = join(ROOT, 'examples', 'certified_mixer.es');

  const cases = [
    ['check', '--profile', 'lto', /unknown option for 'check': --profile \(used by: measure, compile\)/],
    ['run', '--runs', '9', /unknown option for 'run': --runs \(used by: measure\)/],
    ['run', '--energy', null, /unknown option for 'run': --energy \(used by: measure\)/],
    ['esir', '--resolution', '4', /unknown option for 'esir': --resolution/],
    ['compile', '--cache', '/tmp/x', /unknown option for 'compile': --cache \(used by: run, solve\)/],
    ['run', '--effects', null, /unknown option for 'run': --effects \(used by: esir\)/],
    ['doctor', '--execute', null, /unknown option for 'doctor': --execute \(used by: verify\)/],
  ];
  for (const [cmd, flag, value, pattern] of cases) {
    const args = [cmd, file, ...(value === null ? [flag] : [flag, value])];
    const r = cli(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: expected exit 2, got ${r.status}`);
    assert.match(r.stderr, pattern);
    assert.equal(r.stdout, '', `${args.join(' ')}: nothing may run once an option is refused`);
  }

  // Options that do belong to the command still work.
  assert.equal(cli('run', file, '--resolution', '4').status, 0);
  assert.equal(cli('check', file, '--json').status, 0);
  assert.equal(cli('esir', file, '--effects', '--json').status, 0);

  // A command with no options refuses every option, including --json — it used
  // to print Markdown and exit 0 whatever it was handed.
  const matrix = cli('support-matrix', '--json');
  assert.equal(matrix.status, 2);
  assert.match(matrix.stdout, /"ok": false/);
  const plain = cli('support-matrix');
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^<!-- GENERATED FILE/);

  // Under --json the refusal is the same record shape as any other (§1.69).
  const record = JSON.parse(cli('check', file, '--profile', 'lto', '--json').stdout);
  assert.equal(record.ok, false);
  assert.equal(record.exit, 2);
  assert.equal(record.error.category, 'usage');
  assert.match(record.error.message, /--profile/);
});

test('§1.78 guide diagnostics lists every code in the table, because it is generated from it', () => {
  // The topic printed a code table that was typed out a second time, and it had
  // drifted: ES0408, ES0801 and ES0802 were in the checker and absent from the
  // guide, so an agent reading the offline guide could not find the code its own
  // check had just returned. The table is now generated from `CODES`.
  const out = spawnSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), 'guide', 'diagnostics'],
    { encoding: 'utf8' });
  assert.equal(out.status, 0);
  return import('../src/diagnostics.mjs').then(({ CODES }) => {
    for (const code of Object.keys(CODES)) {
      assert.ok(out.stdout.includes(`${code}  ${CODES[code].summary}`),
        `${code} is in CODES but not in 'guide diagnostics'`);
    }
    // …and the guide does not invent codes the table does not have.
    const mentioned = [...out.stdout.matchAll(/\bES\d{4}\b/g)].map((m) => m[0]);
    for (const code of new Set(mentioned)) {
      assert.ok(CODES[code], `guide diagnostics mentions ${code}, which is not in CODES`);
    }
  });
});
