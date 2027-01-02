// The record's method list must describe the code that was emitted with it.
//
// `certified.narrowing` says, per constraint, whether the search narrows it by
// inverse rules or by bisection only (docs/ESIR-v0.2.md §1.48). That statement is
// derived from a static predicate encoding, so it is checkable *against the
// artifact* rather than only against the interpreter: an `inverse_rules` entry
// obliges the emitter to have produced an `eig_hc4_ck_<idx>_<ci>_<k>` function for
// that constraint, and a `bisection_only` entry obliges it not to.
//
// This is the audit that keeps §1.48's field from becoming decoration: a list
// computed from one code path and printed by another is a claim about the emitted
// program, and the emitted program is right there to be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileNative, compileC as buildC } from '../src/codegen/native.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';

const RESOLUTION = 16;
const DIR = mkdtempSync(join(tmpdir(), 'es-record-code-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

function record(src, lang) {
  const ast = parse(src);
  checkProgram(ast);
  const text = lang === 'rust' ? compileRust(ast, { resolution: RESOLUTION }) : compileC(ast, { resolution: RESOLUTION });
  const bin = lang === 'rust'
    ? compileNative(text, { out: join(DIR, 'r') }).binary
    : buildC(text, { out: join(DIR, 'c') }).binary;
  const line = execFileSync(bin, { encoding: 'utf8' }).split('\n').filter((l) => l.startsWith('{')).pop();
  return { text, record: JSON.parse(line) };
}

const MIXED = `
  space s { x: real in [0.5, 2.0]  y: real in [1.0, 4.0] }
  constraint half { cfg.x / cfg.y <= 0.5 }
  constraint ring { cfg.x * cfg.x + cfg.y * cfg.y <= 3.0 }
  constraint either { cfg.x <= 0.75 || cfg.y >= 3.0 }
  constraint outside { !(cfg.x > 1.4 && cfg.y < 2.0) }
  constraint sines { sin(cfg.x) >= 0.0 }
  eigenstate {
    space s subject to [half, ring, either, outside, sines]
    minimize abs(cfg.x - 1.0) + abs(cfg.y - 2.0) as err
    strategy certify 0.001
    mode one
  }`;

for (const lang of ['rust', 'c']) {
  test(`record vs code (${lang}): every inverse_rules entry has a rule and every bisection_only entry has none`, () => {
    const { text, record: rec } = record(MIXED, lang);
    const list = rec.certified.narrowing;
    assert.deepEqual(list.map((e) => e.constraint), ['half', 'ring', 'either', 'outside', 'sines']);
    assert.deepEqual(list.map((e) => e.method),
      ['inverse_rules', 'inverse_rules', 'bisection_only', 'bisection_only', 'bisection_only']);
    // The emitted names carry the constraint's own index, so the check is exact
    // rather than a search for the word.
    list.forEach((entry, ci) => {
      const pattern = new RegExp(`eig_hc4_ck_0_${ci}_\\d+`);
      const found = pattern.test(text);
      if (entry.method === 'inverse_rules') {
        assert.equal(found, true, `${lang}: '${entry.constraint}' is listed as inverse_rules but no rule was emitted`);
      } else {
        assert.equal(found, false, `${lang}: '${entry.constraint}' is listed as bisection_only but a rule was emitted`);
      }
    });
  });
}

test('record vs code: an unconstrained certificate emits no rule at all', () => {
  const src = `
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`;
  for (const lang of ['rust', 'c']) {
    const { text, record: rec } = record(src, lang);
    assert.deepEqual(rec.certified.narrowing, []);
    assert.equal(/eig_hc4_ck_0_/.test(text), false, `${lang}: an unconstrained certificate emitted a rule`);
  }
});

test('record vs code: the IR, the interpreter and both backends agree on the method list', async () => {
  // Three answers to one question (docs/ESIR-v0.2.md §1.48–§1.50): the IR's,
  // computed from the program before any toolchain exists; the interpreter's,
  // computed when it narrows; and each backend's, computed from its own encoder.
  // They are compared here as *lists*, in declaration order.
  const cases = {
    mixed: MIXED,
    profile: `
      profile p { alpha: real = 0.5 }
      space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
      constraint foldable { profile.alpha * (cfg.x + cfg.y) >= 0.6 }
      constraint notFoldable { sin(cfg.x) >= 0.0 }
      eigenstate {
        space s profile p subject to [foldable, notFoldable]
        minimize cfg.x as err
        strategy certify 0.001
        mode one
      }`,
    unconstrained: `
      space s { x: real in [0.0, 1.0] }
      eigenstate { space s minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`,
  };
  for (const [name, src] of Object.entries(cases)) {
    const ast = parse(src);
    checkProgram(ast);
    const ir = buildEsir(ast).module.searches[0];
    const interp = (await evaluateProgram(ast, { resolution: RESOLUTION })).eigenstates[0].certified;
    assert.deepEqual(ir.narrowing, interp.narrowing, `the IR and the interpreter disagree for ${name}`);
    for (const lang of ['rust', 'c']) {
      const { record: rec } = record(src, lang);
      assert.deepEqual(rec.certified.narrowing, ir.narrowing, `${lang} disagrees with the IR for ${name}`);
    }
  }
  // The profile case is the one §1.50 changed: the foldable constraint carries an
  // inverse rule, the sine does not, and that is visible before compiling.
  const ast = parse(cases.profile);
  checkProgram(ast);
  assert.deepEqual(buildEsir(ast).module.searches[0].narrowing,
    [{ constraint: 'foldable', method: 'inverse_rules' }, { constraint: 'notFoldable', method: 'bisection_only' }]);
});
