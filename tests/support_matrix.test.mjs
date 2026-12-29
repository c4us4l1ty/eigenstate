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
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import {
  GRAMMAR_KINDS, BACKEND_SUPPORT, STATUS, buildEsir, backendRefusals,
} from '../src/esir.mjs';
import { renderSupportMatrix } from '../src/support-matrix.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');

const ALL_KINDS = new Set(Object.values(GRAMMAR_KINDS).flat());
// Expression and structural forms take no walk-level decision in any backend:
// the printer lowers them or fails by name (the shared pass set inside
// `backendRefusals`).
const SHARED_PASS = new Set([...GRAMMAR_KINDS.expressions, ...GRAMMAR_KINDS.structural]);

test('support matrix: every grammar kind has a per-backend disposition', () => {
  for (const [backend, spec] of Object.entries(BACKEND_SUPPORT)) {
    for (const kind of ALL_KINDS) {
      const decided = Object.hasOwn(spec.refusedKinds, kind)
        || (spec.lowersKinds || []).includes(kind)
        || (spec.inertKinds || []).includes(kind)
        || (spec.unreachedKinds || []).includes(kind)
        || SHARED_PASS.has(kind);
      assert.ok(decided,
        `${backend}: kind '${kind}' has no disposition — classify it in BACKEND_SUPPORT (or it belongs in GRAMMAR_KINDS.expressions/structural)`);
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
    for (const kind of [...(spec.lowersKinds || []), ...(spec.inertKinds || []), ...(spec.unreachedKinds || [])]) {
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

test('race/par: checker admits, IR constructs, backends refuse by name', () => {
  const ast = parse(RACE_PAR_PROGRAM);
  const chk = checkProgram(ast);
  assert.deepEqual(chk.errors, [], 'the checker admits race/par (it always did)');
  // Before the mapping, buildEsir threw `no mapping for statement kind 'race'`
  // — so `--support` crashed instead of answering. Construction is total now.
  const ir = buildEsir(chk.ast ?? ast, { checked: true });
  const nativeRefusals = ir.support.native.refused.join(' ');
  assert.match(nativeRefusals, /\brace\b/);
  assert.match(nativeRefusals, /\bpar\b/);
  assert.match(ir.support.c.refused.join(' '), /\brace\b/);
});

test('race/par: compile --support answers by name instead of crashing', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'es-support-matrix-'));
  try {
    const file = join(workDir, 'race_par.es');
    writeFileSync(file, RACE_PAR_PROGRAM);
    const out = execFileSync(process.execPath, [CLI, 'compile', file, '--support', '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.lowers, false);
    assert.ok(parsed.refused.includes('race'), `refusals must name 'race': ${JSON.stringify(parsed.refused)}`);
    assert.ok(parsed.refused.includes('par'), `refusals must name 'par': ${JSON.stringify(parsed.refused)}`);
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

test('grammar closure: every kind in the examples corpus is in GRAMMAR_KINDS', () => {
  // examples/kepler_period.es and examples/low_eccentricity_return.es are the
  // v0.1 orbit-lab dialect (parsed by the Rust crate, not by the Node front
  // end) — the dual-grammar problem ARCHITECTURE-v1 §7 Replace row 1 exists to
  // end. They are skipped here, deliberately and by name.
  const orbitLab = new Set(['kepler_period.es', 'low_eccentricity_return.es']);
  const files = readdirSync(join(ROOT, 'examples')).filter((f) => f.endsWith('.es') && !orbitLab.has(f));
  const seen = new Set();
  for (const f of files) {
    const ast = parse(readFileSync(join(ROOT, 'examples', f), 'utf8'));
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
  const unknown = [...seen].filter((k) => !ALL_KINDS.has(k));
  assert.deepEqual(unknown, [],
    'kinds the corpus exercises but GRAMMAR_KINDS does not list — add them and classify per backend');
});
