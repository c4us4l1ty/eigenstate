// I5 (ARCHITECTURE-v1 §8): a calibrated cost model carries its measurement
// provenance, or the checker refuses the claim.
//
// The canonical flagship `examples/orbital_design.es` carries the real
// calibration below in its `work_model` declaration: `npm run
// calibrate:orbital -- --runs 9` on 2026-12-30 (linux x64, Intel Xeon @
// 2.60GHz, node v22.22.3, rustc 1.88.0 via @rustbin, opt-level=2) fitted
// `median_ms ≈ 0.0015302610689053725 + 0.000012562108286281833 ·
// logical_work` (r² ≈ 0.9505) on 23 calibration candidates and checked the
// ranking on 10 disjoint held-out candidates over later rounds: 32 pairwise
// agreements, 0 contradictions, 3 uncertainty ties
// (`calibrated_ranking_consistent_on_held_out`). Those numbers are true of
// that machine and method, which is exactly what `measured_on`/`method`
// record. This suite pins the flagship declaration to those numbers,
// derives an uncalibrated variant in-memory for the refusal cases, and
// holds every engine to the same evidence record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { fixFrom } from '../src/diagnostics.mjs';
import { buildEsir, describeEsir } from '../src/esir.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import { BACKENDS } from '../src/codegen/backend.mjs'; // §7 descriptors (S2)
import { codeFor } from '../src/diagnostics.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORBITAL = readFileSync(join(ROOT, 'examples/orbital_design.es'), 'utf8');

const MEASURED_ON = 'linux x64, Intel Xeon(R) Processor @ 2.60GHz, node v22.22.3, rustc 1.88.0 via @rustbin opt-level=2 (bench/orbital_calibration.mjs, 9 rounds)';
const METHOD = 'affine logical_work -> median_ms (slope 0.000012562108286281833, intercept 0.0015302610689053725, r_squared 0.950516217930236) fitted on calibration candidates; ranking checked on disjoint held-out candidates and later rounds (32 agreements, 0 contradictions)';
const SAMPLES = 297; // 9 rounds x 33 candidates of per-configuration timing samples
const UNCERTAINTY = 0.015907380566953677; // residual standard deviation, ms

const CALIBRATED_BLOCK = `calibration: "affine-held-out"\n    measured_on: "${MEASURED_ON}"\n    method: "${METHOD}"\n    samples: ${SAMPLES}\n    uncertainty: ${UNCERTAINTY}`;

/** The flagship source as shipped — its cost block carries the calibration. */
function calibratedVariant() {
  assert.ok(ORBITAL.includes(CALIBRATED_BLOCK), 'flagship calibrated cost block changed; update this test');
  return ORBITAL;
}

/** The flagship source with the calibration claim removed (refusal cases). */
function uncalibratedVariant() {
  calibratedVariant();
  return ORBITAL.replace(CALIBRATED_BLOCK, 'calibration: "none"');
}

const META = { measuredOn: MEASURED_ON, method: METHOD, samples: SAMPLES, uncertainty: UNCERTAINTY };

test('cost I5: a calibrated flagship checks clean and carries provenance in ESIR', () => {
  const ast = parse(calibratedVariant());
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, []);
  const ir = buildEsir(ast, { checked: true, source: 'orbital-calibrated' });
  assert.deepEqual(ir.module.costModels, [{
    name: 'work_model',
    unit: 'newton_iteration_equivalent',
    calibration: 'affine-held-out',
    ...META,
  }]);
  const objective = ir.module.searches[0].objectives[0];
  assert.equal(objective.calibration, 'affine-held-out');
  assert.equal(objective.measuredOn, MEASURED_ON);
  assert.equal(objective.samples, SAMPLES);
  assert.equal(objective.uncertainty, UNCERTAINTY);
  assert.match(describeEsir(ir), /measured_on "linux x64/);
});

test('cost I5: the interpreter evidence record carries the full provenance', async () => {
  const ast = parse(calibratedVariant());
  checkProgram(ast);
  const report = await evaluateProgram(ast, { resolution: 4 });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.eigenstates[0].cost_model, {
    name: 'work_model',
    unit: 'newton_iteration_equivalent',
    calibration: 'affine-held-out',
    ...META,
  });
});

test('cost I5: an uncalibrated model\'s evidence is unchanged (no metadata keys)', async () => {
  const ast = parse(uncalibratedVariant());
  checkProgram(ast);
  const report = await evaluateProgram(ast, { resolution: 4 });
  assert.deepEqual(report.eigenstates[0].cost_model, {
    name: 'work_model',
    unit: 'newton_iteration_equivalent',
    calibration: 'none',
  });
});

test('cost I5: a measured claim without provenance is refused (ES0408), field by field', () => {
  const cases = [
    [/calibration: "none"/, 'calibration: "affine-held-out"', /must declare measured_on/],
    [/calibration: "none"/, `calibration: "affine-held-out" measured_on: "x"`, /must declare method/],
    [/calibration: "none"/, `calibration: "affine-held-out" measured_on: "x" method: "y"`, /must declare samples/],
    [/calibration: "none"/, `calibration: "affine-held-out" measured_on: "x" method: "y" samples: 3`, /must declare uncertainty/],
    [/calibration: "none"/, `calibration: "affine-held-out" measured_on: "x" method: "y" samples: 0 uncertainty: 0.1`, /'samples' must be a positive integer/],
    [/calibration: "none"/, `calibration: "affine-held-out" measured_on: "x" method: "y" samples: 3 uncertainty: 0.1 extra: "z"`, null], // parse error, handled below
  ];
  for (const [find, replacement, pattern] of cases) {
    const src = uncalibratedVariant().replace(find, replacement);
    if (!pattern) {
      // An unknown field is a parse error (ES0100), before the checker runs.
      assert.throws(() => parse(src), /unknown cost-model field 'extra'/);
      continue;
    }
    const { errors } = checkProgram(parse(src));
    assert.ok(errors.length > 0, `expected refusal for: ${replacement.slice(0, 60)}`);
    assert.ok(errors.some((e) => pattern.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => codeFor(e) === 'ES0408'), errors.join('\n'));
  }
});

test('cost I5: measurement metadata beside calibration "none" is refused (ES0408)', () => {
  const src = uncalibratedVariant().replace('calibration: "none"',
    'calibration: "none" measured_on: "x" method: "y" samples: 3 uncertainty: 0.1');
  const { errors } = checkProgram(parse(src));
  assert.ok(errors.some((e) => /declares measurement metadata/.test(e) && codeFor(e) === 'ES0408'),
    errors.join('\n'));
});

test('cost I5: the native binary\'s evidence record carries the same provenance', async () => {
  assert.ok(detectRustc(), 'rustc required (npm ci installs @rustbin)');
  const src = calibratedVariant();
  const ast = parse(src);
  checkProgram(ast);
  const interp = await evaluateProgram(parse(src), { resolution: 4 });
  const work = mkdtempSync(join(tmpdir(), 'es-cost-cal-'));
  try {
    const rust = compileRust(parse(src), { resolution: 4, source: 'orbital-calibrated' });
    const built = compileNative(rust, { out: join(work, 'orbital_cal') });
    const stdout = execFileSync(built.binary, { encoding: 'utf8' });
    const record = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l)).find((r) => r.space);
    assert.ok(record, 'native binary emitted no search record');
    assert.deepEqual(record.cost_model, interp.eigenstates[0].cost_model);
    assert.deepEqual(record.cost_model, {
      name: 'work_model',
      unit: 'newton_iteration_equivalent',
      calibration: 'affine-held-out',
      ...META,
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('cost I5: the C backend\'s evidence record carries the same provenance', () => {
  // The flagship names `fn`s, which the C backend refuses by design, so this
  // uses a minimal fn-free program through the §7 descriptor — the same
  // descriptor the CLI and the conformance kit consume.
  const cBackend = BACKENDS.c;
  assert.ok(cBackend.detect(), 'a C compiler is required');
  const src = `cost m {
  unit: "iter"
  calibration: "affine-held-out"
  measured_on: "${MEASURED_ON}"
  method: "${METHOD}"
  samples: ${SAMPLES}
  uncertainty: ${UNCERTAINTY}
}
space s { x: real in [0.0, 1.0] }
eigenstate { space s cost m minimize cfg.x as err strategy grid mode one }
`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const work = mkdtempSync(join(tmpdir(), 'es-cost-cal-c-'));
  try {
    const cSrc = cBackend.emit(parse(src), { resolution: 4, source: 'c-calibrated' });
    const built = cBackend.build(cSrc, { out: join(work, 'c_cal') });
    const stdout = execFileSync(built.binary, { encoding: 'utf8' });
    const record = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l)).find((r) => r.space);
    assert.ok(record, 'C binary emitted no search record');
    assert.deepEqual(record.cost_model, {
      name: 'm',
      unit: 'iter',
      calibration: 'affine-held-out',
      ...META,
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// I5's other half: an objective named `energy` has no calibrated model in
// v0.2. Energy is *measured*, never declared, and the repository ships no
// energy measurement profile (`src/measure.mjs` deliberately emits none), so
// the checker refuses the objective by name with the fix — rather than letting
// it surface as a bare "unbound identifier 'energy'" that reads like a typo.
test('I5: `minimize energy` is refused by name, with the fix', () => {
  const src = `
    cost ops { unit: "abstract_ops" calibration: "none" }
    space s { x: real in [0.0, 1.0] }
    eigenstate {
        space s
        cost ops
        minimize energy as e
        strategy grid
        mode one
    }`;
  const result = checkProgram(parse(src));
  assert.equal(result.errors.length, 1, `expected one refusal, got ${JSON.stringify(result.errors)}`);
  const message = typeof result.errors[0] === 'string' ? result.errors[0] : result.errors[0].message;
  assert.match(message, /objective 'energy' has no calibrated model/);
  assert.match(message, /measured, not declared/);
  assert.match(message, /measured per run/, 'the refusal says why energy cannot be an objective');
  assert.match(message, /measure <file> --energy|measure `--energy`/,
    'the refusal names the command that does measure energy');
  assert.match(message, /ARCH §8 I5/, 'the refusal must name the decision it enforces');
  assert.match(message, /logical-work cost/, 'the refusal must say what to do instead');
  assert.equal(codeFor(message), 'ES0409');
  assert.match(fixFrom(message), /cost ops \{/,
    'the machine-readable fix must be the declaration the author can paste');

  // The same program with a declared logical-work objective checks cleanly:
  // the refusal is about the objective, not about the search.
  const ok = src.replace('minimize energy as e', 'minimize cfg.x as e');
  assert.deepEqual(checkProgram(parse(ok)).errors, []);
});
