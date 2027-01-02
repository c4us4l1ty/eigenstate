// Certified-search parity: the emitted binary must prove the *same* bound the
// interpreter proves.
//
// Every other parity test compares a choice among sampled points, where a
// different tie-break shows up as a different row. Here the row is nearly
// incidental: the deliverable is the certificate — the status, the gap, the
// number of boxes, the claim sentence. Those numbers come out of a best-first
// search whose every ordering decision (which axis to split, which box pops
// first, when the incumbent updates, how the sample points are spread) has to
// match, or the two engines report two different proven gaps and both call them
// proven. So this suite compares the certificate field by field, and it treats a
// missing rustc as a failure rather than a skip: the claim under test *is* the
// native one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { compileNative, detectRustc } from '../src/codegen/native.mjs';
import { backendRefusals } from '../src/esir.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-certify-parity-'));
process.on('exit', () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ } });
const toolchain = detectRustc();

let counter = 0;
function build(src) {
  const name = `c${counter++}`;
  const rust = compileRust(parse(src), { source: `${name}.es`, resolution: 16 });
  return compileNative(rust, { out: join(workDir, name) }).binary;
}

function nativeRecord(binary) {
  const out = execFileSync(binary, { encoding: 'utf8' });
  const records = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.equal(records.length, 1, `expected one record, got:\n${out}`);
  return records[0];
}

/** The parts of a search record both engines must agree on, exactly. */
function shared(record) {
  return {
    total: record.total,
    considered: record.considered,
    admissible: record.admissible,
    returned: record.returned,
    strategy: record.strategy,
    guarantee: record.guarantee,
    sample: record.sample,
    certified: record.certified,
    config: record.eigenstates.length ? record.eigenstates[0].config : null,
    objective: record.eigenstates.length ? record.eigenstates[0].objective : null,
    constraint_results: record.eigenstates.length
      ? record.eigenstates[0].constraint_results ?? record.eigenstates[0].evidence?.constraint_results
      : null,
  };
}

async function both(src) {
  const report = await evaluateProgram(parse(src), { resolution: 16 });
  assert.deepEqual(report.errors, [], 'the interpreter must accept the program');
  // Through JSON, because that is the artifact both engines produce: an
  // infinite gap is `null` in the record the interpreter prints, and the
  // comparison has to be against the record rather than the object behind it.
  const interp = JSON.parse(JSON.stringify(report.eigenstates[0]));
  const native = nativeRecord(build(src));
  return { interp, native };
}

const PROGRAMS = {
  'an optimum on a constraint boundary': `
    space s { x: real in [0.0, 1.0] }
    constraint far { cfg.x * cfg.x >= 0.25 }
    eigenstate {
      space s
      subject to [far]
      minimize cfg.x as err
      strategy certify 0.0001
      mode one
    }`,
  'a concave maximum in the interior': `
    space s { x: real in [0.0, 1.0] }
    eigenstate {
      space s
      maximize cfg.x * (1.0 - cfg.x) as gain
      strategy certify 0.0001
      mode one
    }`,
  'an integer space enumerated to the integer': `
    space s { n: int in [0, 10] }
    eigenstate {
      space s
      minimize (cfg.n - 3) * (cfg.n - 3) as err
      strategy certify 0.0001
      mode one
    }`,
  'two dimensions, an interior optimum and a feasible region': `
    space bowl { x: real in [-2.0, 2.0] y: real in [-2.0, 2.0] }
    constraint inside { cfg.x * cfg.x + cfg.y * cfg.y <= 4.0 }
    eigenstate {
      space bowl
      subject to [inside]
      minimize (cfg.x - 0.5) * (cfg.x - 0.5) + (cfg.y + 0.25) * (cfg.y + 0.25) as err
      strategy certify 0.001
      mode one
    }`,
  'a constraint that no configuration satisfies': `
    space s { x: real in [0.0, 1.0] }
    constraint impossible { cfg.x > 2.0 }
    eigenstate {
      space s
      subject to [impossible]
      minimize cfg.x as err
      strategy certify 0.01
      mode one
    }`,
  'a budget too small to close the gap': `
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    eigenstate {
      space s
      minimize (cfg.x - 0.3) * (cfg.x - 0.3) + (cfg.y - 0.7) * (cfg.y - 0.7) as err
      strategy certify 0.001 4
      mode one
    }`,
  'a budget too small to find any feasible point': `
    space s { x: real in [0.0, 1.0] }
    constraint narrow { cfg.x > 0.999 && cfg.x < 1.0 }
    eigenstate {
      space s
      subject to [narrow]
      minimize cfg.x as err
      strategy certify 1.0 1
      mode one
    }`,
  'a mixed integer and real search': `
    space s { n: int in [1, 6] x: real in [0.0, 2.0] }
    constraint keeps_n { cfg.n >= 2 }
    eigenstate {
      space s
      subject to [keeps_n]
      minimize (cfg.x - 1.5) * (cfg.x - 1.5) + abs(cfg.n - 3) as err
      strategy certify 0.0001
      mode one
    }`,
  'a search that reads a profile': `
    profile bench { slack: real = 0.5 }
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    constraint roomy { cfg.y >= profile.slack }
    eigenstate {
      space s
      profile bench
      subject to [roomy]
      minimize (cfg.x - 0.75) * (cfg.x - 0.75) + (cfg.y - 0.6) * (cfg.y - 0.6) as err
      strategy certify 0.0001
      mode one
    }`,
  // A square written across two lines: the enclosure tightens `x * x` to a
  // square, and that must not depend on how the source is wrapped (the
  // interpreter used to compare source positions, the backend cannot).
  'a square split across two lines': `
    space s { x: real in [-2.0, 1.5] }
    eigenstate {
      space s
      minimize cfg.x *
               cfg.x + 0.1 * cfg.x as err
      strategy certify 0.001
      mode one
    }`,
  'enclosures built from min, max, sqrt and a power': `
    space s { x: real in [0.1, 3.0] y: real in [0.1, 3.0] }
    constraint bounded { max(cfg.x, cfg.y) <= 2.5 }
    eigenstate {
      space s
      subject to [bounded]
      minimize sqrt(cfg.x) + pow(cfg.y, 2) + min(cfg.x, cfg.y) as err
      strategy certify 0.001
      mode one
    }`,
  // These include the historical one-ulp Rust-std differences at exp(-3.2)
  // and cos(0.1), as well as an interior sine maximum and a logarithmic box.
  'exp scalar evaluation and enclosure': `
    space s { x: real in [-3.2, -3.2] }
    eigenstate { space s minimize exp(cfg.x) as err strategy certify 0.0001 mode one }`,
  'log scalar evaluation and enclosure': `
    space s { x: real in [0.5, 4.0] }
    eigenstate { space s minimize log(cfg.x) as err strategy certify 0.0001 mode one }`,
  'sin scalar evaluation and interior critical point': `
    space s { x: real in [0.0, 3.2] }
    eigenstate { space s maximize sin(cfg.x) as gain strategy certify 0.0001 mode one }`,
  'cos scalar evaluation and enclosure': `
    space s { x: real in [0.1, 0.1] }
    eigenstate { space s maximize cos(cfg.x) as gain strategy certify 0.0001 mode one }`,
  'transcendental constraint uses the same forward enclosure': `
    space s { x: real in [0.0, 3.2] }
    constraint wave { sin(cfg.x) >= 0.5 }
    eigenstate { space s subject to [wave] minimize cfg.x as err strategy certify 0.0001 mode one }`,
  // Three constraints whose walking order matters, and whose narrowing gives out
  // halfway on some boxes. `revised` is the counter that disagreed here: both
  // compiled backends used to commit a partial tightening count where the
  // reference drops it, so they reported one more revision than the interpreter
  // on the boxes where narrowing fails — a counter, not a certificate, but the
  // counter is part of the record this suite compares field for field
  // (docs/ESIR-v0.2.md §1.43).
  'a chain of three constraints that narrows partway': `
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint a { cfg.x + cfg.y >= 1.1 }
    constraint b { cfg.x * cfg.y >= 0.05 }
    constraint c { cfg.x - cfg.y >= 0.3 }
    eigenstate { space s subject to [a, b, c] minimize cfg.x * cfg.x + cfg.y * cfg.y as err strategy certify 0.001 mode one }`,
};

for (const [name, src] of Object.entries(PROGRAMS)) {
  test(`certify parity: ${name}`, async () => {
    assert.ok(toolchain, 'no rustc found: the native certificate cannot be checked');
    const { interp, native } = await both(src);
    assert.deepEqual(shared(native), shared(interp));
    // The claim is the deliverable: not just the numbers, the sentence.
    assert.equal(native.certified.claim, interp.certified.claim);
    assert.equal(native.lineage?.key, interp.lineage?.key);
  });
}

test('certify parity: the native inverse pass is emitted only when a search has constraints', async () => {
  assert.ok(toolchain, 'no rustc found');
  const unconstrained = `
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`;
  const constrained = `
    space s { x: real in [0.0, 1.0] }
    constraint c { cfg.x >= 0.5 }
    eigenstate { space s subject to [c] minimize (cfg.x - 0.3) * (cfg.x - 0.3) as err strategy certify 0.0001 mode one }`;
  const plain = compileRust(parse(unconstrained), { source: 'u.es', resolution: 16 });
  const bound = compileRust(parse(constrained), { source: 'c.es', resolution: 16 });
  assert.equal(plain.includes('enum EigHc4Node'), false);
  assert.equal(bound.includes('enum EigHc4Node'), true);
  // The gate is about emitted text, never about the certificate: both programs
  // still prove the interpreter's bound.
  for (const src of [unconstrained, constrained]) {
    const { interp, native } = await both(src);
    assert.deepEqual(shared(native), shared(interp));
  }
});

test('certify parity: a partial narrowing contributes nothing to the counters', async () => {
  assert.ok(toolchain, 'no rustc found');
  // The program `a chain of three constraints` above is the one that found this,
  // so the rule is also asserted directly: the committed count equals the number
  // of tightenings on boxes that survived narrowing, never the ones abandoned
  // with a box.
  const src = `
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint a { cfg.x + cfg.y >= 1.1 }
    constraint b { cfg.x * cfg.y >= 0.05 }
    constraint c { cfg.x - cfg.y >= 0.3 }
    eigenstate { space s subject to [a, b, c] minimize cfg.x * cfg.x + cfg.y * cfg.y as err strategy certify 0.001 mode one }`;
  const { interp, native } = await both(src);
  assert.equal(interp.certified.revised, 16, 'the interpreter revises 16 coordinates here');
  assert.deepEqual(shared(native), shared(interp));
});

test('certify parity: HC4 inverse propagation is active in both engines', async () => {
  assert.ok(toolchain, 'no rustc found');
  const src = `
    space s { x: real in [0.0, 1.0] }
    constraint lower { 2.0 * cfg.x >= 1.0 }
    eigenstate {
      space s subject to [lower]
      minimize cfg.x as value
      strategy certify 0.0001
      mode one
    }`;
  const { interp, native } = await both(src);
  assert.ok(interp.certified.revised > 0, 'the interpreter inverse pass must fire');
  assert.ok(native.certified.revised > 0, 'the native inverse pass must fire');
  assert.deepEqual(shared(native), shared(interp));
});

test('certify parity: a non-finite objective refuses the search on both engines', async () => {
  assert.ok(toolchain, 'no rustc found');
  const src = `
    space s { x: real in [-1.0, 1.0] }
    eigenstate { space s minimize 1.0 / cfg.x as err strategy certify 0.01 mode one }`;
  const report = await evaluateProgram(parse(src), { resolution: 16 });
  assert.match(report.errors[0], /non-finite objective value .* search refused/);
  const out = await new Promise((resolve) => {
    try {
      execFileSync(build(src), { encoding: 'utf8' });
      resolve({ code: 0, stdout: '' });
    } catch (e) {
      resolve({ code: e.status, stdout: String(e.stdout || '') });
    }
  });
  assert.equal(out.code, 1, 'the binary must exit nonzero rather than report a winner');
  const record = out.stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))[0];
  assert.match(record.error, /non-finite objective value .* search refused/);
});

test('certify parity: the flagship example certifies the same bound on both engines', async () => {
  assert.ok(toolchain, 'no rustc found');
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../examples/certified_beam.es', import.meta.url), 'utf8');
  const { interp, native } = await both(src);
  assert.equal(native.certified.status, 'certified_optimal');
  assert.deepEqual(native.certified, interp.certified);
  assert.deepEqual(native.eigenstates[0].config, interp.eigenstates[0].config);
  assert.equal(native.eigenstates[0].objective, interp.eigenstates[0].objective);
});

test('certify: what the native backend cannot enclose, it refuses by name', () => {
  const enumSpace = `
    space s { kind: enum { fast, exact } x: real in [0.0, 2.0] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.0001 mode one }`;
  const r = backendRefusals(parse(enumSpace));
  assert.equal(r.length, 1);
  assert.match(r[0], /search strategy 'certify': dimension 'kind' of space 's' is enum/);

  const call = `
    space s { x: real in [0.0, 2.0] }
    fn f(a: real) -> real { return exp(a) }
    eigenstate { space s minimize f(cfg.x) as err strategy certify 0.0001 mode one }`;
  assert.match(backendRefusals(parse(call))[0], /search strategy 'certify': f\(\.\.\.\)/);

  const transcendental = `
    space s { x: real in [0.0, 2.0] }
    eigenstate { space s minimize exp(cfg.x) as err strategy certify 0.0001 mode one }`;
  assert.deepEqual(backendRefusals(parse(transcendental)), []);

  const two = `
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    eigenstate { space s minimize cfg.x + cfg.y as err maximize cfg.x as gain strategy certify 0.01 mode one }`;
  assert.match(backendRefusals(parse(two))[0], /2 objectives/);

  // The same program under any other strategy is lowered as before: the
  // refusal is specific to what a proof needs, not to the program.
  const grid = `
    space s { kind: enum { fast, exact } x: real in [0.0, 2.0] }
    eigenstate { space s minimize cfg.x as err strategy grid mode one }`;
  assert.deepEqual(backendRefusals(parse(grid)), []);
});
