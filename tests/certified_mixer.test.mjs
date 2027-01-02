// The §1.54 example, measured: a linear recipe cost on a hyperbolic purity floor.
//
// The number this file exists for is not one of the counters — it is
// `1.8973665961…`, the closed form `2·sqrt(0.225) + 0.45/sqrt(0.225)` at
// `(sqrt(0.225), 0.15/sqrt(0.225))`. An irrational optimum is the cheapest way
// to tell a proof from a sample: no sample lands on it, so a search that reports
// it has genuinely bounded the square, and a search that reports `1.9` (the
// corner, before §1.55) has not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileC as buildC } from '../src/codegen/native.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EXAMPLE = join(ROOT, 'examples', 'certified_mixer.es');
const OPTIMUM = 2 * Math.sqrt(0.225) + 0.45 / Math.sqrt(0.225);
const DIR = mkdtempSync(join(tmpdir(), 'es-mixer-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const program = (constraint, tolerance) => `
  profile grade_b { min_product: real = 0.15 }
  space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
  constraint purity { ${constraint} }
  eigenstate {
    space mix profile grade_b subject to [purity]
    minimize 2.0 * cfg.a + 3.0 * cfg.b as expense
    strategy certify ${tolerance} mode one
  }`;

async function measure(src) {
  const ast = parse(src);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, []);
  const report = await evaluateProgram(ast, { resolution: 16 });
  assert.deepEqual(report.errors, []);
  return report.eigenstates[0];
}

test('certified_mixer: the example certifies the closed-form optimum', async () => {
  const src = readFileSync(EXAMPLE, 'utf8');
  const es = await measure(src);
  const c = es.certified;
  assert.equal(c.status, 'certified_optimal');
  assert.equal(c.tolerance, 0.0001);
  // The proof is a bound on the whole square, so the gap is a real number in
  // cost units and the returned point is inside it.
  assert.ok(Math.abs(es.eigenstates[0].objective - OPTIMUM) <= c.tolerance,
    `objective ${es.eigenstates[0].objective} is not within ${c.tolerance} of ${OPTIMUM}`);
  assert.ok(c.gap >= 0 && c.gap <= c.tolerance, `gap ${c.gap} outside [0, ${c.tolerance}]`);
  // `gap` is the bound the search can defend, not a decoration: it must not be
  // smaller than the distance from the returned point to the optimum.
  assert.ok(Math.abs(es.eigenstates[0].objective - OPTIMUM) <= c.gap + 1e-12,
    `gap ${c.gap} does not cover the ${Math.abs(es.eigenstates[0].objective - OPTIMUM)} error`);
});

test('certified_mixer: a lower tolerance buys a smaller gap, at a price in boxes', async () => {
  const coarse = await measure(program('cfg.a * cfg.b >= profile.min_product', '0.0001'));
  const fine = await measure(program('cfg.a * cfg.b >= profile.min_product', '0.000001'));
  assert.equal(coarse.certified.status, 'certified_optimal');
  assert.equal(fine.certified.status, 'certified_optimal');
  // Two orders of magnitude on the tolerance, and the gap follows it down while
  // the bill for it goes up. Both numbers are measurements, not targets.
  assert.ok(fine.certified.gap < coarse.certified.gap / 10,
    `gap did not follow the tolerance: ${fine.certified.gap} vs ${coarse.certified.gap}`);
  assert.ok(fine.certified.boxes > 5 * coarse.certified.boxes,
    `boxes did not grow with the tolerance: ${fine.certified.boxes} vs ${coarse.certified.boxes}`);
  assert.ok(Math.abs(fine.eigenstates[0].objective - OPTIMUM) <= 1e-6);
});

test('certified_mixer: the folding profile constraint is what buys the inverse rule', async () => {
  const folded = await measure(program('cfg.a * cfg.b >= profile.min_product', '0.0001'));
  assert.deepEqual(folded.certified.narrowing, [{ constraint: 'purity', method: 'inverse_rules' }]);
  assert.ok(folded.certified.revised > 0, 'an inverse rule must revise boxes, not merely claim to');
  // The same predicate written in the form the HC4 subset does *not* recognise
  // (a negated comparison) certifies the same optimum by bisection alone. That
  // pair is the proof that the `inverse_rules` claim is about the rule and not
  // about this program passing through the pass either way.
  const negated = await measure(program('!(cfg.a * cfg.b < profile.min_product)', '0.0001'));
  assert.deepEqual(negated.certified.narrowing, [{ constraint: 'purity', method: 'bisection_only' }]);
  assert.equal(negated.certified.revised, 0);
  assert.equal(negated.certified.status, 'certified_optimal');
  assert.ok(Math.abs(negated.eigenstates[0].objective - OPTIMUM) <= 0.0001);
  assert.ok(negated.certified.boxes > folded.certified.boxes,
    'without the inverse rule the search has to bisect past the same corners');
});

test('certified_mixer: the C binary certifies the same point and the same gap', async () => {
  const src = program('cfg.a * cfg.b >= profile.min_product', '0.0001');
  const ast = parse(src);
  checkProgram(ast);
  const build = buildC(compileC(ast, { resolution: 16 }), { out: join(DIR, 'mixer') });
  const out = execFileSync(build.binary, { encoding: 'utf8' });
  const record = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).pop());
  const interp = (await evaluateProgram(ast, { resolution: 16 })).eigenstates[0];
  assert.equal(JSON.stringify(record.certified), JSON.stringify(interp.certified),
    'the C record must carry the interpreter’s certificate, field for field');
  assert.ok(Math.abs(record.eigenstates[0].objective - OPTIMUM) <= record.certified.tolerance);
});

test('certified_mixer: the report prints the bound the gap implies (ESIR §1.59)', async () => {
  // A gap is a distance; the claim is a bound. `gap 9.9e-5` leaves the reader to
  // subtract it from the answer, and readers do not — they read "optimal" and
  // stop. The report now prints the number the certificate actually establishes.
  const out = execFileSync(process.execPath, [join(ROOT, 'bin', 'eigenstate.mjs'), 'run', EXAMPLE], { encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.trim().startsWith('bound:'));
  assert.ok(line, `the report printed no bound line:\n${out}`);
  const m = line.match(/no configuration is below ([0-9.eE+-]+) \((\d+) box\(es\) still open\)/);
  assert.ok(m, `unparseable bound line: ${line}`);
  const bound = Number(m[1]);
  const remaining = Number(m[2]);
  // The bound is *below* the answer and *at or below* the true optimum: that is
  // the whole content of "proven gap", stated as an inequality instead of a
  // distance. Measured, not assumed: the search's own record must agree with the
  // sentence the report printed.
  const es = await measure(readFileSync(EXAMPLE, 'utf8'));
  assert.ok(bound <= es.eigenstates[0].objective, `bound ${bound} above the answer ${es.eigenstates[0].objective}`);
  assert.ok(bound <= OPTIMUM + 1e-12, `bound ${bound} does not hold at the true optimum ${OPTIMUM}`);
  assert.ok(OPTIMUM - bound <= es.certified.tolerance, 'the bound is further from the optimum than the tolerance allows');
  assert.ok(Math.abs((es.eigenstates[0].objective - bound) - es.certified.gap) <= 1e-12,
    'the printed bound and the recorded gap disagree');
  assert.equal(remaining, es.certified.remaining, 'the open-box count on the line is not the record’s');
});
