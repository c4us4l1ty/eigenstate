// Differential testing, in-repo (ESIR v0.2 gate 6; audit F-1/F-2: the
// earlier fuzzers lived in /tmp, so the evidence for "the two engines agree"
// evaporated with them).
//
// Every case is generated from a seed, so a failure reproduces from one
// integer:
//
//   node tests/differential.test.mjs             # default seeds, quick
//   node tests/differential.test.mjs --fuzz 500  # fuzz mode, N seeds
//
// The generator emits these shapes of program (tests/generator.mjs is the
// authority on the list):
//
//   arith      numeric expressions, promotions, comparisons, casts, printing
//   control    if / while / for with accumulators
//   records    record literals, field reads, field arithmetic
//   strings    string literals with escapes and interpolated prints
//   recursion  bounded factorial / fibonacci / gcd
//   dims       quantity-typed functions: km, s, km/s, km^2, dimension agreement
//   arrays     fixed arrays: literal, dynamic element write, indexed reads
//   arrays_records / arrays_strings / arrays_nested
//              arrays whose element is a record, a string or another array —
//              the element types slice 2 made legal, compared for copies and
//              whole-element writes across every engine
//   copies     a record and a string copied into a second binding and then both
//              used (this did not compile natively before slice 2)
//   search     design-space searches (constraints, objectives, modes, limits)
//
// plus a deliberate-refusal shape:
//
//   refused    programs the checker must refuse (dimension mismatch, void
//              print, literal % 0, `main` with parameters) — both engines must
//              refuse them with the same message, because a disagreement about
//              what is legal is as bad as a disagreement about a value.
//
// For non-search programs the comparison is byte-for-byte stdout between
// `eigenstate run --quiet` and the compiled binary. For search programs it is
// the full evidence record (counts, objectives, constraints, classification,
// strategy, guarantee, cost model, provenance).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');

const { generate, SHAPES, EFFECT_VARIANTS } = await import('./generator.mjs');

function nativeAvailable() {
  const tmp = mkdtempSync(join(tmpdir(), 'eig-probe-'));
  try {
    const f = join(tmp, 'p.es');
    writeFileSync(f, 'fn main { print 1 }\n');
    const out = spawnSync(process.execPath, [CLI, 'compile', f, '--out', join(tmp, 'p')], { encoding: 'utf8' });
    return out.status === 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const fuzzIdx = process.argv.indexOf('--fuzz');
const fuzzSeeds = fuzzIdx > 0 ? Number(process.argv[fuzzIdx + 1] || 200) : 0;
// One seed per shape at least: with `seed % SHAPES.length` the mapping is
// position-based, so a default run that used a fixed count silently stopped
// covering the newest shapes as the list grew (array slice 2 added four).
const defaultSeeds = Array.from({ length: SHAPES.length + 2 }, (_, i) => i + 1);
const seeds = fuzzSeeds > 0
  ? Array.from({ length: fuzzSeeds }, (_, i) => i + 1)
  : defaultSeeds;

test('differential: generated programs behave as the shape declares', () => {
  for (const seed of seeds) {
    const { src, shape, expect } = generate(seed);
    let ast;
    try { ast = parse(src); } catch (e) {
      // A "refused" case that cannot even be parsed is not testing the checker,
      // it is testing nothing: that is a generator bug, and it must fail loudly
      // rather than be skipped (this hole hid an invalid fixture for several
      // seeds).
      assert.fail(`seed ${seed} (${shape}): generated program failed to parse (generator bug): ${e.message}\n${src}`);
    }
    const { errors } = checkProgram(ast);
    if (shape === 'refused') {
      assert.ok(errors.length > 0, `seed ${seed}: expected a refusal, got a clean check\n${src}`);
      assert.ok(errors.some((e) => expect.test(e)), `seed ${seed}: refusal did not match ${expect}\n${errors.join('\n')}`);
      continue;
    }
    assert.deepEqual(errors, [], `seed ${seed} (${shape}): generated program did not check\n${src}\n${errors.join('\n')}`);
    const ir = buildEsir(ast, { checked: true, source: `seed:${seed}` });
    // Every shape that generates a search owes exactly one, and a space with a
    // `layout` dimension is one of them (§1.41), as is a constrained certified
    // search (§1.43).
    const searchShapes = ['search', 'strategy', 'enum_search', 'layout', 'certify_constrained', 'certify_profile_constraint', 'certify_truth'];
    assert.equal(ir.module.searches.length, searchShapes.includes(shape) ? 1 : 0);
  }
});

test('differential: interpreter and native agree, or the native gap is stated', async (t) => {
  if (!nativeAvailable()) {
    t.skip('no Rust toolchain (@rustbin) in this environment; differential half skipped');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'eig-diff-'));
  try {
    for (const seed of seeds) {
      const gen = generate(seed);
      const { src, shape } = gen;
      const file = join(dir, `s${seed}.es`);
      writeFileSync(file, src);
      const bin = join(dir, `s${seed}`);

      if (shape === 'refused') {
        // A refusal must be a refusal in the same place with the same message:
        // compile goes through the same checker, so the messages must match.
        const { errors } = checkProgram(parse(src));
        const compiled = spawnSync(process.execPath, [CLI, 'compile', file, '--out', bin], { encoding: 'utf8' });
        assert.notEqual(compiled.status, 0, `seed ${seed}: compile accepted a refused program (${gen.why})`);
        const printed = `${compiled.stdout}\n${compiled.stderr}`;
        for (const e of errors) {
          assert.ok(printed.includes(e), `seed ${seed}: compile did not report the checker error verbatim\n${e}\n${printed}`);
        }
        continue;
      }

      if (shape === 'effects') {
        // Interpreter-only constructs are checked for the *asymmetry*, not for
        // agreement: the program must compile-fail by name. Handled before the
        // generic compile below, which asserts success.
        compareEffects(seed, gen, file, bin);
        continue;
      }

      const compiled = spawnSync(process.execPath, [CLI, 'compile', file, '--out', bin], { encoding: 'utf8' });
      assert.equal(compiled.status, 0, `seed ${seed} (${shape}): compile failed\n${compiled.stderr}\n${src}`);

      // A layout space is a search like any other, compared through the record:
      // the configurations it returns are the proof that both decoders — and
      // both backends — agree about which position is which.
      if (shape === 'search' || shape === 'strategy' || shape === 'enum_search'
        || shape === 'layout' || shape === 'certify_constrained'
        || shape === 'certify_profile_constraint' || shape === 'certify_truth') {
        await compareSearch(seed, src, file, bin);
        // §1.58: this shape carries its own answer. Parity is checked above;
        // truth is checked here, because two engines can agree on a wrong
        // number (§1.55) and only an independent oracle can tell.
        if (gen.oracle) assertTruth(seed, gen, src);
      } else if (shape === 'memo') {
        await compareMemo(seed, src, file, bin);
      } else {
        compareStdout(seed, shape, file, bin);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The certificate against an oracle the generator computed (docs/ESIR-v0.2.md
 * §1.58). The search's own claim is the stronger one — it bounds the *space* —
 * so the oracle is asked a single question: is the value it returned the optimum?
 */
async function assertTruth(seed, gen, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `seed ${seed}: truth case does not check`);
  const report = await evaluateProgram(ast, { resolution: 16 });
  assert.deepEqual(report.errors, [], `seed ${seed}: truth case errored`);
  const es = report.eigenstates[0];
  const value = es.eigenstates[0].objective;
  assert.equal(es.certified.direction, gen.oracle.direction, `seed ${seed}: direction`);
  assert.equal(es.certified.status, 'certified_optimal', `seed ${seed}: truth case did not certify\n${src}`);
  assert.ok(Math.abs(value - gen.oracle.optimum) <= gen.tolerance,
    `seed ${seed}: certified ${value}, vertex enumeration says ${gen.oracle.optimum} `
    + `(gap ${es.certified.gap}, boxes ${es.certified.boxes})\n${src}`);
  // And the certificate's own claim, checked against the oracle: no point in the
  // space can be better than `value` by more than the gap it printed.
  const margin = gen.oracle.direction === 'maximize'
    ? gen.oracle.optimum - value
    : value - gen.oracle.optimum;
  assert.ok(margin <= es.certified.gap + 1e-9,
    `seed ${seed}: gap ${es.certified.gap} does not cover the ${margin} the oracle found`);
}

async function compareSearch(seed, src, file, bin) {
  const ast = parse(src);
  // Mirror the CLI: check first, then evaluate. (The interpreter must also
  // report correctly on an unchecked AST — solver.mjs resolves the cost model
  // from the runtime registry as a fallback — but the documented entry point
  // is check-then-run.)
  assert.deepEqual(checkProgram(ast).errors, [], `seed ${seed}: check errors`);
  const report = await evaluateProgram(ast, { resolution: 16, source: file });
  const es = report.eigenstates[0];

  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  assert.equal(ran.status, 0, `seed ${seed}: native run failed\n${ran.stderr}`);
  const records = ran.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const nat = records.find((r) => r.space);
  assert.ok(nat, `seed ${seed}: native emitted no search record`);

  // Totals are compared whether or not anything was admissible: "no admissible
  // configuration" is an outcome both engines must agree on.
  if (!es) {
    assert.equal(nat.returned, 0, `seed ${seed}: interpreter returned nothing, native returned ${nat.returned}`);
    assert.equal(report.errors.length, 0, `seed ${seed}: interpreter reported an error instead of a search result: ${report.errors.join('; ')}`);
    return;
  }

  assert.equal(nat.total, es.total, `seed ${seed}: total`);
  assert.equal(nat.admissible, es.admissible, `seed ${seed}: admissible`);
  assert.equal(nat.returned, es.returned, `seed ${seed}: returned`);
  assert.equal(nat.strategy, es.strategy, `seed ${seed}: strategy`);
  assert.equal(nat.considered, es.considered, `seed ${seed}: considered`);
  assert.deepEqual(nat.sample, es.sample, `seed ${seed}: sample budget`);
  assert.equal(nat.guarantee, es.guarantee, `seed ${seed}: guarantee`);
  // A certified search's deliverable is the certificate, not the row: same
  // counts, same proven gap, same status (docs/ESIR-v0.2.md §1.43).
  if (es.strategy === 'certify') {
    assert.deepEqual(nat.certified, es.certified, `seed ${seed}: certified block`);
  }
  assert.deepEqual(nat.cost_model, es.cost_model, `seed ${seed}: cost model`);
  assert.equal(nat.provenance.esir, es.provenance.esir, `seed ${seed}: esir version`);
  assert.equal(nat.provenance.resolution, es.provenance.resolution, `seed ${seed}: resolution`);
  // Lineage is part of the record now (ESIR-v0.2 §1.15): the interpreter
  // computes it from its tree, the binary bakes it in from the IR, and a
  // disagreement here means the two disagree about what the result is a
  // function of — which no number would reveal.
  assert.deepEqual(nat.lineage, es.lineage, `seed ${seed}: declaration lineage`);
  assert.match(String(es.lineage?.key), /^[0-9a-f]{64}$/, `seed ${seed}: lineage key shape`);

  for (let i = 0; i < es.eigenstates.length; i++) {
    const a = es.eigenstates[i];
    const b = nat.eigenstates[i];
    assert.deepEqual(b.config, a.config, `seed ${seed}: eigenstate ${i} config`);
    assert.deepEqual(b.objectives, a.objectives, `seed ${seed}: eigenstate ${i} objectives`);
    assert.deepEqual(b.classification, a.classification, `seed ${seed}: eigenstate ${i} classification`);
    // The whole evidence record must match, not just the booleans: the two
    // engines disagreed on this shape while agreeing on every number, which is
    // exactly the class of divergence this harness exists to catch.
    assert.deepEqual(b.constraint_results, a.evidence.constraint_results,
      `seed ${seed}: eigenstate ${i} constraint results`);
  }
}

/**
 * Memoized programs: stdout must match and so must the per-function hit/miss
 * record. Hit counts are part of the optimisation's evidence, so a program that
 * prints the right numbers while memoizing differently is still a divergence
 * (docs/SYNTAX-v0.2.md §4.1).
 */
async function compareMemo(seed, src, file, bin) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `seed ${seed}: check errors`);
  const report = await evaluateProgram(ast, { source: file });
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  assert.equal(ran.status, 0, `seed ${seed} (memo): native run failed\n${ran.stderr}`);
  const lines = ran.stdout.split('\n');
  const memoLine = lines.find((l) => l.startsWith('{"memo":'));
  assert.ok(memoLine, `seed ${seed} (memo): native emitted no memo record\n${ran.stdout}`);

  const expected = Object.fromEntries(
    Object.entries(report.memo.functions).map(([k, v]) => [k, { hits: v.hits, misses: v.misses }]));
  const actual = JSON.parse(memoLine).memo;
  assert.deepEqual(actual, expected, `seed ${seed} (memo): hit/miss record differs`);

  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  const nativeOut = lines.filter((l) => !l.startsWith('{"memo":')).join('\n');
  assert.equal(nativeOut.trimEnd(), interp.stdout.trimEnd(),
    `seed ${seed} (memo): stdout differs\n--- interpreter ---\n${interp.stdout}\n--- native ---\n${nativeOut}`);
}

/**
 * Interpreter-only constructs. The contract is asymmetric on purpose: the
 * interpreter executes the program, and the native backend refuses to compile
 * it, naming every construct it cannot lower. Both halves matter — a compiler
 * that accepts one of these silently is the H0b defect, and a refusal that
 * stops naming the construct is how such a defect would hide again.
 */
function compareEffects(seed, gen, file, bin) {
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0,
    `seed ${seed} (effects: ${gen.constructs.join(', ')}): interpreter failed\n${interp.stderr}\n${gen.src}`);
  assert.ok(interp.stdout.trim().length > 0, `seed ${seed} (effects): interpreter printed nothing`);

  const compiled = spawnSync(process.execPath, [CLI, 'compile', file, '--out', bin], { encoding: 'utf8' });
  assert.notEqual(compiled.status, 0,
    `seed ${seed} (effects: ${gen.constructs.join(', ')}): native backend accepted a program it cannot lower`);
  const printed = `${compiled.stdout}\n${compiled.stderr}`;
  for (const construct of gen.constructs) {
    assert.ok(printed.includes(construct),
      `seed ${seed}: refusal does not name '${construct}'\n${printed}`);
  }
  assert.match(printed, /does not yet lower/, `seed ${seed}: refusal message changed shape\n${printed}`);
}

function compareStdout(seed, shape, file, bin) {
  const interp = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
  const ran = spawnSync(bin, [], { encoding: 'utf8' });
  assert.equal(interp.status, 0, `seed ${seed} (${shape}): interpreter failed\n${interp.stderr}`);
  assert.equal(ran.status, 0, `seed ${seed} (${shape}): native run failed\n${ran.stderr}`);
  assert.equal(ran.stdout, interp.stdout,
    `seed ${seed} (${shape}): stdout differs\n--- interpreter ---\n${interp.stdout}\n--- native ---\n${ran.stdout}`);
}

test('differential: every shape is actually generated', () => {
  const shapes = new Set();
  for (let s = 1; s <= SHAPES.length * 2; s++) shapes.add(generate(s).shape);
  for (const shape of SHAPES) assert.ok(shapes.has(shape), `shape '${shape}' never generated`);
});

test('differential: every effects variant is actually generated', () => {
  // Each interpreter-only construct needs its own case: a variant that is never
  // generated is a contract that is never checked.
  const seen = new Set();
  for (let s = 1; s <= SHAPES.length * EFFECT_VARIANTS.length * 2; s++) {
    const g = generate(s);
    if (g.shape === 'effects') seen.add(g.constructs.join(','));
  }
  // `admit` is no longer a refusal shape (docs/ESIR-v0.2.md §1.35), and neither
  // is `service` (§1.39): each is compared for *agreement* by its own shape
  // ('admission', 'service'), which `SHAPES` guarantees.
  const required = ['observe', 'fit', 'observe,fit'];
  for (const r of required) {
    assert.ok([...seen].some((k) => k === r), `effects variant '${r}' never generated (saw: ${[...seen].join(' | ')})`);
  }
});

test('differential: the refusal shapes are refused for the stated reason', () => {
  // A refusal that stops being a refusal is a regression even if it is "only"
  // the checker: silently accepting a dimension mismatch is the failure the
  // language exists to prevent.
  let n = 0;
  // The refused shape owns one seed bucket in every `SHAPES.length`, and its
  // cases cycle by `seed % cases.length`, so the sweep has to scale with the shape
  // list or a growing grammar quietly stops exercising refusals (it did: the bound
  // was a fixed 120 and the container slice's shapes cut it from 7 cases to 5).
  for (let s = 1; s <= SHAPES.length * 14; s++) {
    const g = generate(s);
    if (g.shape !== 'refused') continue;
    n++;
    let ast;
    try { ast = parse(g.src); } catch (e) {
      assert.fail(`seed ${s} (${g.why}): refused case does not parse, so it refuses nothing: ${e.message}\n${g.src}`);
    }
    const { errors } = checkProgram(ast);
    assert.ok(errors.some((e) => g.expect.test(e)),
      `seed ${s} (${g.why}): expected a refusal matching ${g.expect}, got:\n${errors.join('\n') || '(none)'}`);
  }
  assert.ok(n >= 7, `expected to exercise every refusal case, saw ${n}`);
});
