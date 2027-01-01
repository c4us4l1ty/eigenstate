// The support-matrix gate (docs/ARCHITECTURE-v1.md §15, M0 slices b and c).
//
// Three obligations live here:
//
//   1. Completeness: every kind in GRAMMAR_KINDS has a per-backend disposition.
//      A construct the grammar gains cannot reach a backend unclassified —
//      `backendRefusals` would fail-closed-refuse it at compile time, and this
//      test fails until the kind is classified.
//   2. No dead keys: every key in the refusal tables names a kind the grammar
//      can actually produce. This is the test that would have caught the two
//      dead rows the matrix work found: `Derive` (a `@derive` is a declaration
//      property, never a node kind) and the capitalized `Race`/`Par` keys (the
//      parser produces lowercase, so both rows never fired and a race/par
//      program crashed IR construction instead of being refused by name).
//   3. Byte equality with docs/SUPPORT-MATRIX.md: the committed table is
//      regenerated here and compared exactly, so CI fails when the docs table
//      and the code table diverge ("support matrix generated from IR, CI
//      asserts the docs table equals the code table").
//
// Plus the two behaviors the derivation adds: the fail-closed default refusal
// for an unclassified kind, and the probation rule (a backend does not emit a
// declaration whose S1 status is `registered`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import {
  GRAMMAR_KINDS, BACKEND_SUPPORT, STATUS, buildEsir, backendRefusals,
  backendRefusalsForSpec, classifyBackendKind,
} from '../src/esir.mjs';
import { renderSupportMatrix } from '../src/support-matrix.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');

const ALL_KINDS = new Set(Object.values(GRAMMAR_KINDS).flat());

function canonicalEsFiles(directory) {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = join(directory, entry.name);
    if (entry.isDirectory()) return canonicalEsFiles(relative);
    return entry.isFile() && entry.name.endsWith('.es') ? [relative] : [];
  });
}

test('support matrix: every grammar kind has one unambiguous per-backend disposition', () => {
  for (const [backend, spec] of Object.entries(BACKEND_SUPPORT)) {
    const assignments = new Map();
    const assign = (kind, disposition) => {
      assert.ok(ALL_KINDS.has(kind), `${backend}: '${kind}' is not a grammar kind`);
      assert.ok(!assignments.has(kind),
        `${backend}: '${kind}' has conflicting dispositions: ${assignments.get(kind)} and ${disposition}`);
      assignments.set(kind, disposition);
    };
    for (const kind of Object.keys(spec.refusedKinds || {})) assign(kind, 'refused');
    for (const field of ['lowersKinds', 'inertKinds', 'unreachedKinds', 'expressionKinds', 'structuralKinds']) {
      for (const kind of spec[field] || []) assign(kind, field);
    }
    for (const kind of ALL_KINDS) {
      assert.ok(assignments.has(kind),
        `${backend}: kind '${kind}' has no disposition — classify it explicitly in BACKEND_SUPPORT; GRAMMAR_KINDS membership is not a disposition`);
      assert.notEqual(classifyBackendKind(spec, kind).disposition, 'unclassified');
    }
    for (const kind of spec.expressionKinds || []) {
      assert.ok(GRAMMAR_KINDS.expressions.includes(kind),
        `${backend}: expressionKinds contains '${kind}', which is not an expression kind`);
    }
    for (const kind of spec.structuralKinds || []) {
      assert.ok(GRAMMAR_KINDS.structural.includes(kind),
        `${backend}: structuralKinds contains '${kind}', which is not a structural kind`);
    }
  }
  assert.ok(!renderSupportMatrix().includes('UNCLASSIFIED'),
    'the rendered matrix contains an UNCLASSIFIED row');
});

test('support matrix: no dead keys — refusal tables name only grammar kinds', () => {
  for (const [backend, spec] of Object.entries(BACKEND_SUPPORT)) {
    for (const key of Object.keys(spec.refusedKinds || {})) {
      assert.ok(ALL_KINDS.has(key),
        `${backend}: refusedKinds key '${key}' is a dead row — no parser path produces this kind`);
    }
    for (const key of Object.keys(spec.refusedStatements || {})) {
      assert.ok(ALL_KINDS.has(key),
        `${backend}: refusedStatements key '${key}' is a dead row — no parser path produces this kind`);
    }
    for (const kind of [
      ...(spec.lowersKinds || []), ...(spec.inertKinds || []),
      ...(spec.unreachedKinds || []), ...(spec.expressionKinds || []),
      ...(spec.structuralKinds || []),
    ]) {
      assert.ok(ALL_KINDS.has(kind),
        `${backend}: positive-set kind '${kind}' is not in GRAMMAR_KINDS — the record and the grammar disagree`);
    }
  }
});

test('support matrix: the committed docs file is the generated one', () => {
  const generated = renderSupportMatrix() + '\n';
  const committed = readFileSync(join(ROOT, 'docs', 'SUPPORT-MATRIX.md'), 'utf8');
  assert.equal(committed, generated,
    'docs/SUPPORT-MATRIX.md is stale — run `node bin/eigenstate.mjs support-matrix > docs/SUPPORT-MATRIX.md` and commit the diff');
});

test('refusals are fail-closed: an unclassified kind is refused by name', () => {
  const synthetic = { decls: [{ kind: 'Zork', name: 'z' }] };
  for (const backend of Object.keys(BACKEND_SUPPORT)) {
    const refusals = backendRefusals(synthetic, backend);
    assert.ok(refusals.some((r) => r.includes("'Zork'") && r.includes('no')),
      `${backend}: an unclassified kind must produce the fail-closed sentence`);
  }
});

test('support matrix: new expression and structural kinds cannot inherit a pass', () => {
  const futureKinds = ['FutureExpr', 'FutureStructural'];
  const futureGrammar = {
    ...GRAMMAR_KINDS,
    expressions: [...GRAMMAR_KINDS.expressions, 'FutureExpr'],
    structural: [...GRAMMAR_KINDS.structural, 'FutureStructural'],
  };
  const futureSupport = Object.fromEntries(
    Object.entries(BACKEND_SUPPORT).map(([name, spec]) => [name, { ...spec }]),
  );

  for (const [backend, spec] of Object.entries(futureSupport)) {
    for (const futureKind of futureKinds) {
      assert.equal(classifyBackendKind(spec, futureKind).disposition, 'unclassified',
        `${backend}: a grammar kind without an explicit backend entry must be unclassified`);
      const refusals = backendRefusalsForSpec({ decls: [{ kind: futureKind }] }, spec);
      assert.ok(refusals.some((r) => r.includes(`'${futureKind}'`) && r.includes('fail-closed')),
        `${backend}: the walk must fail closed for new grammar kind '${futureKind}'`);
    }
  }

  const rendered = renderSupportMatrix({ grammarKinds: futureGrammar, backendSupport: futureSupport });
  for (const futureKind of futureKinds) {
    const rows = rendered.split('\n').filter((line) => line.includes(`\`${futureKind}\``));
    assert.equal(rows.length, Object.keys(futureSupport).length,
      `'${futureKind}' must appear once in each backend matrix`);
    for (const row of rows) assert.match(row, /UNCLASSIFIED/);
  }
});

test('support matrix: grammar membership alone does not pass the refusal walk', () => {
  // Number is already in GRAMMAR_KINDS.expressions. Removing only its explicit
  // backend entry must therefore be enough to make the walk fail closed.
  const spec = {
    ...BACKEND_SUPPORT.native,
    expressionKinds: BACKEND_SUPPORT.native.expressionKinds.filter((kind) => kind !== 'Number'),
  };
  const decision = classifyBackendKind(spec, 'Number');
  assert.equal(decision.disposition, 'unclassified');
  const refusals = backendRefusalsForSpec({ decls: [{ kind: 'Number', value: 1 }] }, spec);
  assert.ok(refusals.some((r) => r.includes("'Number'") && r.includes('fail-closed')));
});

test('probation rule: a backend does not emit a `registered` declaration', () => {
  const src = `
fn kept(a: int) -> int { return a }
fn flagged(a: int) -> int { return a + 1 }
space s { n: int in [0, 3] }
constraint c1 { cfg.n >= 0 }
eigenstate { space s minimize cfg.n mode one }
`;
  const ast = parse(src);
  // Without a status index the rule has nothing to read (direct table probes).
  assert.deepEqual(backendRefusals(ast, 'native'), []);
  // A `registered` fn is refused by name; a checked one is not.
  const refusals = backendRefusals(ast, 'native', {
    status: { 'transform:flagged': STATUS.REGISTERED, 'transform:kept': STATUS.RUNTIME_CHECKED },
  });
  assert.equal(refusals.length, 1, `expected exactly the flagged fn: ${JSON.stringify(refusals)}`);
  assert.match(refusals[0], /fn 'flagged' is registered, not enforced/);
  assert.match(refusals[0], /native \(Rust\)/);
  // Inert kinds are exempt: registering intent is their declared role.
  const capSrc = `
capability net { connect(url) }
space s { n: int in [0, 3] }
constraint c1 { cfg.n >= 0 }
eigenstate { space s minimize cfg.n mode one }
`;
  const capRefusals = backendRefusals(parse(capSrc), 'native', {
    status: { 'capability:net': STATUS.REGISTERED },
  });
  assert.deepEqual(capRefusals, [], 'an inert kind is not vetoed by the probation rule');
});

const RACE_PAR_PROGRAM = `
fn pick(a: int, b: int) -> int {
  race { a } par { b }
  return a + b
}
space s { n: int in [0, 3] }
constraint c1 { cfg.n >= 0 }
eigenstate { space s minimize cfg.n mode one }
`;

test('race/par: checker admits, IR constructs, both backends lower', () => {
  // This test used to pin the *refusal*: `race`/`par` were refused by name in
  // both backends, and the pair was the case that proved the IR describes the
  // whole language (construction is total even for what a backend will not
  // emit). docs/ESIR-v0.2.md §1.36 lowered them, so the positive half is what is
  // left to check — and the IR still constructs both nodes.
  const ast = parse(RACE_PAR_PROGRAM);
  const chk = checkProgram(ast);
  assert.deepEqual(chk.errors, [], 'the checker admits race/par (it always did)');
  const ir = buildEsir(chk.ast ?? ast, { checked: true });
  for (const engine of ['native', 'c']) {
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: nothing refused here any more`);
    assert.ok(ir.support[engine].lowered.includes('race'), `${engine}: race not lowered`);
    assert.ok(ir.support[engine].lowered.includes('par'), `${engine}: par not lowered`);
  }
});

test('race/par: compile --support says they lower, and the binary runs them', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'es-support-matrix-'));
  try {
    const file = join(workDir, 'race_par.es');
    writeFileSync(file, RACE_PAR_PROGRAM);
    delete process.env.EIGENSTATE_BACKEND;
    const out = execFileSync(process.execPath, [CLI, 'compile', file, '--support', '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.lowers, true);
    assert.deepEqual(parsed.refused, [], `nothing may be refused: ${JSON.stringify(parsed.refused)}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('race/par: the reference interpreter executes what the checker admits', async () => {
  // The interpreter is free to be more general than the backends — but it must
  // not crash on a construct the checker admits. Before the casing fix,
  // `evalStmt` threw "Cannot execute statement kind 'race'" here.
  const { evaluateProgram } = await import('../src/program.mjs');
  const src = `
fn pick(a: int, b: int) -> int {
  race { a } par { b }
  return a + b
}
space s { n: int in [0, 3] }
constraint c1 { cfg.n >= 0 }
eigenstate { space s minimize pick(cfg.n, 2) mode one }
`;
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, [],
    `race/par must execute on the interpreter: ${report.errors.join('; ')}`);
  const search = report.eigenstates[0];
  const first = search.eigenstates[0];
  assert.equal(typeof first.objective, 'number');
  assert.ok(search.total > 0 && search.admissible > 0);
});

test('grammar reservation: canonical .es directories contain only v0.2', () => {
  // The `.es` reservation (ARCHITECTURE-v1 §7, Replace row 1, and the M0 exit
  // criterion): one grammar owns the canonical corpus. The v0.1 line-oriented
  // corpus moved to removed in the 2026-12-30 cleanup (preserved in git history). A v0.1-style
  // file reappearing under examples/ or tests/fixtures/ must fail here, rather
  // than silently becoming a second dialect.
  const legacyFiles = [
    'examples/kepler_period.es',
    'examples/low_eccentricity_return.es',
    'tests/fixtures/dopri_nonconvergent.es',
    'tests/fixtures/no_admissible.es',
    'tests/fixtures/partial_candidate_rejection.es',
  ];
  for (const legacyPath of legacyFiles) {
    const name = legacyPath.split('/').pop();
    assert.ok(!existsSync(join(ROOT, 'examples', name)),
      `${name} is v0.1 orbit-lab dialect — it must not be in canonical examples/`);
    assert.ok(!existsSync(join(ROOT, 'tests', 'fixtures', name)),
      `${name} is v0.1 orbit-lab dialect — it must not be in canonical tests/fixtures/`);
  }
  const seen = new Set();
  for (const dir of ['examples', join('tests', 'fixtures')]) {
    for (const relative of canonicalEsFiles(dir)) {
      let ast;
      try {
        ast = parse(readFileSync(join(ROOT, relative), 'utf8'));
      } catch (e) {
        // A second dialect reusing .es would fail here — exactly the reservation
        // violation this test exists to prevent.
        assert.fail(`${relative} does not parse as the canonical v0.2 grammar: ${e.message.slice(0, 80)}`);
      }
      (function walk(node) {
        if (!node || typeof node !== 'object') return;
        if (typeof node.kind === 'string') seen.add(node.kind);
        for (const [key, v] of Object.entries(node)) {
          if (key.startsWith('_')) continue; // checker-attached metadata, not structure
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === 'object') walk(v);
        }
      })(ast);
    }
  }
  const unknown = [...seen].filter((k) => !ALL_KINDS.has(k));
  assert.deepEqual(unknown, [],
    'kinds the canonical corpus exercises but GRAMMAR_KINDS does not list — add them and classify per backend');
});
