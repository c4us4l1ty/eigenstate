// The axis rule is measured, not assumed (docs/ESIR-v0.2.md §1.66).
//
// A search's axis choice is invisible in its record — the certificate says how
// many boxes it took, not which coordinate each halving touched — so the way to
// keep a rejected heuristic rejected is to measure it, pin the measurement, and
// make sure no user-facing path can select it by accident.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIXER = readFileSync(join(ROOT, 'examples', 'certified_mixer.es'), 'utf8');

async function certify(src, options = {}) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast, { resolution: 16, ...options });
  assert.deepEqual(report.errors, []);
  return report.eigenstates[0].certified;
}

test('split rule: the default is the widest coordinate, and it is unchanged', async () => {
  // The numbers are the ones §1.59–§1.62 quote; a default that drifted would move
  // every table in the docs at once.
  const c = await certify(MIXER);
  assert.equal(c.boxes, 1453);
  assert.equal(c.gap, 0.00009933256338223728);
  assert.equal(c.status, 'certified_optimal');
});

test('split rule: the bound-flattering rule loses four of five programs', async () => {
  // The measurement behind the rejection. `bound` splits the axis whose children
  // have the smaller bound, which sounds better and is not: on four of five
  // programs it never gets under the tolerance and burns the whole budget.
  const cases = {
    mixer: MIXER,
    skewed: `
      space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      eigenstate {
        space s
        minimize (cfg.a - 0.3) * (cfg.a - 0.3) + 100.0 * (cfg.b - 0.7) * (cfg.b - 0.7) as err
        strategy certify 0.0001 mode one
      }`,
    hyperbola3d: `
      space s { a: real in [0.0, 1.0]  b: real in [0.0, 1.0]  c: real in [0.0, 1.0] }
      constraint purity { cfg.a * cfg.b >= 0.15 }
      eigenstate {
        space s subject to [purity]
        minimize 2.0 * cfg.a + 3.0 * cfg.b + cfg.c as expense
        strategy certify 0.0001 mode one
      }`,
  };
  for (const [name, src] of Object.entries(cases)) {
    const width = await certify(src);
    const bound = await certify(src, { certifySplit: 'bound' });
    assert.equal(width.status, 'certified_optimal', `${name}: the default rule must certify`);
    assert.equal(bound.status, 'certified_gap', `${name}: the rejected rule must not certify`);
    assert.ok(bound.gap > 10 * width.gap, `${name}: gap ${bound.gap} vs ${width.gap}`);
    assert.ok(bound.boxes >= width.boxes, `${name}: boxes ${bound.boxes} vs ${width.boxes}`);
  }
});

test('split rule: the rejected rule wins where the constraint is aligned, and that is pinned too', () => {
  // The honest half of the result: on the beam it takes 29 boxes instead of 55 for
  // the same gap. Pinning the win as well as the losses is what stops the summary
  // ("it is worse") from being a simplification of the data.
  const doc = JSON.parse(execFileSync(process.execPath,
    [join(ROOT, 'bench', 'split_rule.mjs'), '--json'], { encoding: 'utf8' }));
  const beam = doc.rows.find((r) => r.program === 'certified_beam.es');
  assert.ok(beam, 'the bench must measure the beam');
  assert.ok(beam.bound.boxes < beam.width.boxes, `beam: ${beam.bound.boxes} vs ${beam.width.boxes}`);
  assert.equal(beam.bound.gap, beam.width.gap);
  const mixer = doc.rows.find((r) => r.program === 'certified_mixer.es');
  assert.equal(mixer.width.boxes, 1453);
  assert.equal(mixer.bound.status, 'certified_gap');
});

test('split rule: no user-facing path can select the rejected rule', () => {
  // An option that changes a certificate must not be reachable from the CLI or
  // baked into either backend: the certificate a program reports has to be a
  // function of the program. The CLI refuses the flag by name (§1.67) — before
  // §1.67 it ran the program and ignored the flag, which is the same failure as
  // honouring it.
  const refused = spawnSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'run', join(ROOT, 'examples', 'certified_mixer.es'), '--certify-split', 'bound'],
    { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /unknown option '--certify-split'/);
  assert.doesNotMatch(refused.stdout, /Eigenstates/, 'the program must not run with the flag set');
  const c = execFileSync(process.execPath,
    [join(ROOT, 'bin', 'eigenstate.mjs'), 'compile', join(ROOT, 'examples', 'certified_mixer.es'), '--backend', 'c'],
    { encoding: 'utf8' });
  assert.ok(!/certifySplit|splitRule/.test(c), 'the C backend must not carry the option');
});
