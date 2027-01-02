// The examples are the language's contract with a reader.
//
// Every file in examples/ is either accepted (and, where relevant, lowerable)
// or refused with a *specific* diagnostic. This suite pins which, so that a
// change to the checker cannot silently make an example stop being refused for
// the reason its comments say it is refused — and so an agent can tell in one
// second whether its change moved the boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const EXAMPLES = join(ROOT, 'examples');

function checkPath(relativePath) {
  const r = spawnSync(process.execPath, [CLI, 'check', relativePath, '--json'],
    { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, doc: JSON.parse(r.stdout) };
}

function check(file) {
  return checkPath(join('examples', file));
}

// What each example is for, stated as the outcome a reader is promised.
const EXPECTED = {
  'design_space.es': { ok: true, lowers: true },
  'orbital_design.es': { ok: true, lowers: true },
  'units_and_conversion.es': { ok: true, lowers: true },
  'pareto_thermal.es': { ok: true, lowers: true },
  // Fixed arrays: the numeric kernels' container. Values, not references.
  'burn_schedule.es': { ok: true, lowers: true },
  // Named quantities: a checked dimension alias plus checked constants (I1).
  'named_quantities.es': { ok: true, lowers: true },
  // A declared budget: counted by both engines, crossed with one sentence (I1).
  'budgeted_search.es': { ok: true, lowers: true },
  // A declared law: a named predicate both engines evaluate per configuration
  // (I1). The proof obligation it carries stays registered, and the IR says so.
  'law_invariant.es': { ok: true, lowers: true },
  // A contract: requires/ensures checked at every call and return by both
  // engines, with a proof obligation that stays open (I1).
  'contract_checked.es': { ok: true, lowers: true },
  // A store: a chained log both engines keep, in the same file, with the same
  // rule (I2). `replay` is a value here, so the head is observable.
  'store_chain.es': { ok: true, lowers: true },
  // Certified search: interval branch and bound, emitted natively as of §1.13's
  // native slice (the certificate is compared in tests/certified_parity.test.mjs).
  'certified_beam.es': { ok: true, lowers: true },
  // The program that found §1.55: a linear cost on a hyperbola, whose optimum is
  // irrational, so nothing short of a proof can return it. Before §1.55 the same
  // program returned (0.5, 0.3) — cost 1.9, which is 2.6e-3 above the true
  // optimum — and certified it as optimal within 1e-6. Pinned against the closed
  // form in tests/known_optima.test.mjs.
  'certified_mixer.es': { ok: true, lowers: true },
  // The second backend's program: no functions, no records, a profile and a
  // Pareto front — the subset the C backend lowers (a snapshot pins the Rust
  // output, and tests/backend_conformance.test.mjs runs both backends against
  // the interpreter).
  'portable_search.es': { ok: true, lowers: true },
  // M1 realization core: AoS/SoA is a searched grid representation, with both
  // decoders and the witness emitted by both compiled backends since §1.41; the
  // interpreter is the reference semantics.
  'layout_grid.es': { ok: true, lowers: true },
  // Crucible corpus (ROADMAP F1): integer matmul over fixed arrays searched
  // over blocking tile sizes; exact integer arithmetic makes every blocking
  // order bit-identical, and the constraint checks tiled == naive in-program.
  'matmul.es': { ok: true, lowers: true },
  // Crucible corpus expansion (ROADMAP F1): 8-particle N-body searched over
  // (integrator, steps); the 3e-5 relative-energy-drift profile bound prices
  // euler out, leapfrog/10 wins on the sampled grid.
  'nbody.es': { ok: true, lowers: true },
  // Crucible corpus expansion (ROADMAP F1): CSR sparse matvec vs the dense
  // reference; small integers make the checksum equality exact in-program.
  'sparse_matvec.es': { ok: true, lowers: true },
  // Degraded-mode spacecraft example (ROADMAP F2): one bus semantics under
  // three profile rungs (nominal/reduced/safe); the safe rung admits no
  // candidate and refuses as an evidence record, not a crash. Certify is
  // refused beside the budget (ES0403), so all rungs sample on the grid.
  'degraded_modes.es': { ok: true, lowers: true },
  // Crucible corpus expansion (ROADMAP F1): recursive ray tracing over
  // fixed arrays searched over (bounces, samples); the profile tolerance
  // against the in-program reference render prices flat shading out.
  'raytrace.es': { ok: true, lowers: true },
  'compression.es': { ok: true, lowers: true },
  'crypto.es': { ok: true, lowers: true },
  'memory.es': { ok: true, lowers: true },
  'simulation.es': { ok: true, lowers: true },
  'cognition.es': { ok: true, lowers: true },
  'concurrency.es': { ok: true, lowers: true },
  // A scope: the body runs with the authority its grant names, and the checker
  // type-checks it with that narrowed grant.
  // A scope body and its grant. It refused natively (`/scope/`) until
  // docs/ESIR-v0.2.md §1.40; both backends now emit the body as a function and
  // call it before `main`, and the run is `4 scope done` in all three engines.
  'capability_scope.es': { ok: true, lowers: true },
  // A certified search over a transcendental objective (docs/ESIR-v0.2.md
  // §1.42): the enclosure wraps fdlibm endpoints in all three engines, so the
  // certificate — gap, boxes, evaluated, claim sentence — is the same record
  // three times.
  'certified_transcendental.es': { ok: true, lowers: true },
  // Representation evolution (Appendix B pair): the same orbit as Cartesian
  // RK4 state and as Kepler elements, printing the same observable. The
  // executable witness verifier (src/representation.mjs) ties them over a
  // declared domain; both programs lower natively.
  'representation_cartesian.es': { ok: true, lowers: true },
  'representation_elements.es': { ok: true, lowers: true },
  // M5 structural candidate: particle-wise summation versus a cell-partitioned
  // traversal of one particle set. Both engines lower it; the search returns
  // the 3x3 partition, which beats both hand-written candidates on counted
  // work with a differential witness (src/structural.mjs, tests/structural_gate).
  'structural_partition.es': { ok: true, lowers: true },
  // Structural workloads 2 and 3 of the I4 exit test: a hash-bucket index over
  // a linear scan, and a precision-driven prefix of a decaying series. Both
  // lower in C as well, memoized record-returning functions included.
  'structural_index_lookup.es': { ok: true, lowers: true },
  'structural_truncation.es': { ok: true, lowers: true },
  // Array slice 2 (2026-12-31): an array whose element is a record, and the
  // value semantics that make it usable — `rescaled` takes the table by value,
  // rewrites one row, and leaves the caller's table as measured. Lowers in both
  // backends and prints identically in all three engines.
  'sample_table.es': { ok: true, lowers: true },
  // Path assignment as a workload rather than a test: four relaxation sweeps
  // write one field of each interior cell in place, and the same sweeps run by
  // a callee land in the callee's copy. Prints the same digits in all three
  // engines and erases 4096 bits — 32 rebinds, 24 field writes, 8 loop-local
  // `let`s, counted identically by the interpreter and both binaries.
  'field_sweep.es': { ok: true, lowers: true },
  // The container read surface as a workload: `print` of an array of reals (one
  // text form, `[0.5, 1.25, 2, 3.5]`), `len` folded from the type, `for x in xs`
  // over reals, rows and records, and a byte-count `len` of a non-ASCII string.
  // Prints the same twelve lines in all three engines and erases the same 512
  // bits (8 rebinds) in all three.
  'table_scan.es': { ok: true, lowers: true },
  // The record text form: a record, a record inside a record, an array of
  // records — printed as one value per line, identically in all three engines
  // (docs/ESIR-v0.2.md §1.27).
  'record_report.es': { ok: true, lowers: true },
  // The four effecting statements that compile, in one file: `admit`/`refuse`
  // (journal, one bit each, docs/ESIR-v0.2.md §1.11) and `race`/`par` (§1.36).
  // Prints `3 4 5 6 7` in all three engines — `6` is the branch a `race` stops
  // before — and erases the same bits. It is also the corpus's only program that
  // performs `admit`, `refuse`, `race` and `par`, which the coverage half of the
  // effects sweep gates (§1.37).
  'journal_and_scan.es': { ok: true, lowers: true },
  // A service and its capability gate (docs/ESIR-v0.2.md §1.39): a plain
  // service, a gated one called from a `requires [net]` body and from `main`
  // (which holds the whole authority), and an `admit` inside a method. Prints
  // `2 8 10` in all three engines and erases the same 2 bits.
  'service_gate.es': { ok: true, lowers: true },
  // A scope body and its grant (docs/ESIR-v0.2.md §1.40): a granted body calling
  // a gated service and admitting inside it, a scope with no grant clause (which
  // holds nothing), both before `main`. Prints `6 7 notes main` in all three
  // engines and erases the same 65 bits.
  'scope_audit.es': { ok: true, lowers: true },
  'orbital_wrong_units.es': { ok: false, code: 'ES0302', message: /dimension mismatch/ },
  'units_mixed_refused.es': { ok: false, code: 'ES0303', message: /different units/ },
  // The v0.1 orbit-lab dialect no longer lives here: `examples/` is reserved
  // for the one canonical v0.2 grammar, and the frozen v0.1 corpus moved to
  // removed in the 2026-12-30 cleanup (preserved in git history) (ARCHITECTURE-v1 §7,
  // Replace row 1). tests/support_matrix.test.mjs enforces the reservation.
};

test('examples: every example has a stated outcome', () => {
  const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.es')).sort();
  assert.deepEqual(files, Object.keys(EXPECTED).sort(),
    'a new example needs an expected outcome in this table (accepted or refused, and why)');
});

for (const [file, expected] of Object.entries(EXPECTED)) {
  test(`examples: ${file} — ${expected.ok ? 'accepted' : `refused (${expected.code})`}`, () => {
    const { status, doc } = check(file);
    if (expected.ok) {
      assert.equal(status, 0, `expected ${file} to check clean: ${JSON.stringify(doc.diagnostics)}`);
      assert.equal(doc.ok, true);
      assert.equal(doc.native.lowers, expected.lowers,
        `${file}: native lowerability changed`);
      if (expected.refuses) {
        assert.ok(doc.native.refused.some((r) => expected.refuses.test(r)),
          `${file} should be refused for ${expected.refuses}, got ${doc.native.refused.join(', ')}`);
      }
    } else {
      assert.equal(status, 1, `expected ${file} to be refused`);
      assert.equal(doc.ok, false);
      const d = doc.diagnostics[0];
      assert.equal(d.code, expected.code, `${file}: ${d.message}`);
      if (expected.message) assert.match(d.message, expected.message);
    }
  });
}

// The v0.1 dialect was removed in the 2026-12-30 cleanup (git history), not
// silently dropped from the language-boundary tests: an inline v0.1 sample
// must still be refused by name, pointing at the v0.2 grammar.
test('v0.1 orbit-lab dialect: an inline sample is refused by the v0.2 CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'es-v01-sample-'));
  try {
    const sample = join(dir, 'kepler_period.es');
    writeFileSync(sample, [
      'design KeplerPeriod',
      'law: two_body',
      'a: 9800 km',
      'e: 0.30',
      'candidate: universal_variables',
      'require: energy_drift_relative <= 1e-9',
      'end',
      '',
    ].join('\n'));
    const { status, doc } = checkPath(sample);
    assert.equal(status, 1);
    assert.equal(doc.ok, false);
    const d = doc.diagnostics[0];
    assert.equal(d.code, 'ES0100');
    assert.match(d.message, /v0\.1 orbit-lab/);
    assert.match(d.fix, /SYNTAX-v0\.2\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('examples: the orbital example is the one the docs name as the reference workload', () => {
  const { doc } = check('orbital_design.es');
  const search = doc.declarations.filter((d) => d.kind === 'Eigenstate');
  assert.equal(search.length, 1, 'the reference workload declares exactly one search');
  const memoized = execFileSync(process.execPath, [CLI, 'esir', 'examples/orbital_design.es'],
    { cwd: ROOT, encoding: 'utf8' });
  assert.match(memoized, /memoized \(purity checked\): kepler_solve/);
});
