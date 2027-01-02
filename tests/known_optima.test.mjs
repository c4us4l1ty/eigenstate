// A certificate is checked against the answer, not only against the other engines.
//
// Every other certified-search test in this repository compares three engines to
// each other, and that is exactly the shape of test that cannot catch a *shared*
// error: if the interpreter and both backends prune the same box, they agree, and
// agreement is all the parity suites ask for. §1.55 was such an error — the
// pruning rule compared the *worst* score in a box to the incumbent instead of the
// best, so a box whose every point was better than the incumbent was thrown away,
// and the search then certified a gap computed from the boxes that survived.
//
// The only way to notice is to ask what the right answer is. Every program here
// has a closed-form optimum, and the assertion is that the returned value is
// within the tolerance of it — not that the engines agree about it.
//
// The second assertion is a brute-force one: a dense feasible grid must not
// contain any point better than the certified value by more than the tolerance.
// That is the claim the certificate makes, checked by sampling the space
// independently of the search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileNative, compileC as buildC } from '../src/codegen/native.mjs';

const DIR = mkdtempSync(join(tmpdir(), 'es-known-optima-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const SQRT = Math.sqrt(0.225);
const CASES = {
  // A hyperbola constraint and a linear objective: the optimum is irrational and
  // sits on the constraint, which no sample lands on.
  'a linear cost on a hyperbola': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint purity { cfg.a * cfg.b >= 0.15 }
      eigenstate { space mix subject to [purity] minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 2 * SQRT + 0.45 / SQRT,
    feasible: (a, b) => a * b >= 0.15,
    objective: (a, b) => 2 * a + 3 * b,
  },
  // The same hyperbola with a radial objective: the optimum is at a = b.
  'a radial cost on a hyperbola': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint purity { cfg.a * cfg.b >= 0.15 }
      eigenstate { space mix subject to [purity] minimize cfg.a * cfg.a + cfg.b * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 0.3,
    feasible: (a, b) => a * b >= 0.15,
    objective: (a, b) => a * a + b * b,
  },
  // A half-plane whose optimum is on the boundary at a non-sample point.
  'a linear cost on a half-plane': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      constraint load { cfg.a + cfg.b >= 0.7 }
      eigenstate { space mix subject to [load] minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 1.4,
    feasible: (a, b) => a + b >= 0.7,
    objective: (a, b) => 2 * a + 3 * b,
  },
  // No constraints at all: the pruning rule is the whole search.
  'a linear cost with no constraints': {
    src: `
      space mix { a: real in [0.0, 1.0]  b: real in [0.0, 1.0] }
      eigenstate { space mix minimize 2.0 * cfg.a + 3.0 * cfg.b as expense strategy certify 0.0001 mode one }`,
    optimum: 0,
    feasible: () => true,
    objective: (a, b) => 2 * a + 3 * b,
  },
};

function binaryFor(src, lang) {
  const ast = parse(src);
  checkProgram(ast);
  const text = lang === 'rust' ? compileRust(ast, { resolution: 16 }) : compileC(ast, { resolution: 16 });
  return lang === 'rust'
    ? compileNative(text, { out: join(DIR, 'r') }).binary
    : buildC(text, { out: join(DIR, 'c') }).binary;
}

for (const [name, c] of Object.entries(CASES)) {
  test(`known optima: ${name}`, async () => {
    const ast = parse(c.src);
    assert.deepEqual(checkProgram(ast).errors, []);
    const report = await evaluateProgram(ast, { resolution: 16 });
    assert.deepEqual(report.errors, []);
    const es = report.eigenstates[0];
    const certificate = es.certified;
    const tolerance = certificate.tolerance;
    const value = es.eigenstates[0].objective;
    // 1. The answer is the closed-form optimum, inside the tolerance the program
    //    asked for, and the status says so.
    assert.equal(certificate.status, 'certified_optimal', `${name}: status`);
    assert.ok(Math.abs(value - c.optimum) <= tolerance,
      `${name}: returned ${value}, closed form ${c.optimum}, tolerance ${tolerance}`);
    // 2. The brute-force check of the claim itself: no feasible point on a dense
    //    grid beats the certified value by more than the tolerance.
    let best = Infinity;
    const N = 200;
    for (let i = 0; i <= N; i += 1) {
      for (let j = 0; j <= N; j += 1) {
        const a = i / N;
        const b = j / N;
        if (!c.feasible(a, b)) continue;
        best = Math.min(best, c.objective(a, b));
      }
    }
    assert.ok(value - best <= tolerance + 1e-12,
      `${name}: the certificate claims ${value} but a grid point reaches ${best}`);
  });
}

test('known optima: the same closed forms hold in both compiled backends', () => {
  // The bug §1.55 fixed lived in all three engines — it was a faithful port of a
  // wrong rule — so the closed-form check is asked of the binaries too. They are
  // the artifacts a user runs.
  for (const [name, c] of Object.entries(CASES)) {
    for (const lang of ['rust', 'c']) {
      const out = execFileSync(binaryFor(c.src, lang), { encoding: 'utf8' });
      const record = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).pop());
      const value = record.eigenstates[0].objective;
      assert.equal(record.certified.status, 'certified_optimal', `${name} (${lang}): status`);
      assert.ok(Math.abs(value - c.optimum) <= record.certified.tolerance,
        `${name} (${lang}): returned ${value}, closed form ${c.optimum}, tolerance ${record.certified.tolerance}`);
    }
  }
});
