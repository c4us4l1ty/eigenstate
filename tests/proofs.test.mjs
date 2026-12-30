// The prover, and the three things it must never do.
//
// `docs/ARCHITECTURE-v1.md` §8 I3 is "a prover". What ships here is the honest
// fragment of one: interval arithmetic over the *executed* arithmetic, plus a
// monotone-rounding rule for one-sided domains, plus silence everywhere else.
// The claims that matter are therefore as much about the refusals as about the
// proofs, and every test below is one of them:
//
//   1. it proves what it says it proves (`proved` clauses are witness-checked
//      against the interpreter over the domain);
//   2. it never proves something false (the `open` cases are open because the
//      clause really can fail, or because the fragment excludes the shape);
//   3. it never removes an enforcement (`proved` leaves the runtime check in
//      both engines and the emitted Rust still contains it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { provePostcondition, proveInvariant, METHOD } from '../src/discharge.mjs';
import { compileRust } from '../src/codegen/rust.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-prove-'));

function write(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

function run(file) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
}

/** Prove a postcondition from source, without going through ESIR. */
function prove(src) {
  const ast = parse(src);
  checkProgram(ast);
  const contract = ast.decls.find((d) => d.kind === 'Contract');
  const fn = ast.decls.find((d) => d.name === contract.forFn);
  return provePostcondition(fn, contract);
}

function proveLawIn(src) {
  const ast = parse(src);
  checkProgram(ast);
  const law = ast.decls.find((d) => d.kind === 'Law');
  const spaces = ast.decls.filter((d) => d.kind === 'Space');
  return proveInvariant(law, spaces);
}

const contractOn = (body, ensures, requires = 'x >= 0.0 && x <= 1.0') => `contract c for f {
  requires ${requires}
  ensures ${ensures}
}
fn f(x: real) -> real { ${body} }
fn main { print f(0.5) }
`;

// ---------------------------------------------------------------------------
// 1. What it proves
// ---------------------------------------------------------------------------

test('proof: the monotone rule settles a one-sided domain', () => {
  // `requires x >= 0` has no upper bound, so no interval has a bounded
  // magnitude; the monotone rule is what decides this, and it is what
  // examples/contract_checked.es is built on.
  const r = prove(contractOn('return x + 0.5', 'result >= x', 'x >= 0.0'));
  assert.equal(r.status, 'proved');
  assert.equal(r.method, METHOD);
  assert.equal(r.rule, 'monotone_rounding');
  assert.match(r.because, /round-to-nearest is monotone/);
  assert.equal(r.subject, 'result >= x');
});

test('proof: an exact boundary is decided, not left open', () => {
  // `x + 1.0 <= 2.0` over [0, 1]: the enclosure is exactly [1, 2] because both
  // endpoints are exactly representable, which is only true because the kernel
  // widens by an ulp *when it rounds* rather than always.
  const r = prove(contractOn('return x + 1.0', 'result <= 2.0'));
  assert.equal(r.status, 'proved');
  assert.equal(r.rule, 'interval_enclosure');
  assert.equal(r.margin, 0);

  // Multiplication keeps its exact corners too.
  const m = prove(contractOn('return x * 2.0', 'result <= 2.0'));
  assert.equal(m.status, 'proved');

  // Division by a power of two is exact; by three it is not, and the slack is
  // the difference between a proof and a near miss.
  const d = prove(contractOn('return x / 2.0', 'result <= 0.5'));
  assert.equal(d.status, 'proved');

  // The near miss, kept as a test because it is the honest edge of the kernel:
  // 1 + 0.1 rounds to 1.1000000000000003, above the literal 1.1, so the
  // enclosure straddles the bound by one ulp and the analysis says so instead
  // of proving it.
  const t = prove(contractOn('return x + 0.1', 'result <= 1.1'));
  assert.equal(t.status, 'open');
  assert.match(t.reason, /encloses \[0\.1, 1\.1000000000000003\]/);
});

test('proof: a local variable and arithmetic over it are analysed', () => {
  const r = prove(contractOn('let y: real = x * 0.5 return y + 0.5', 'result <= 1.0'));
  assert.equal(r.status, 'proved');
});

test('proof: a law is proved over the declared box, not the sampled points', () => {
  const r = proveLawIn(`law nonneg { invariant { cfg.x >= 0.0 } }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [nonneg] minimize cfg.x mode one }
fn main { print "m" }`);
  assert.equal(r.status, 'proved');
  assert.match(r.domain, /cfg\.x ∈ \[0, 1\]/);
});

test('proof: a law relating two fields is proved from their boxes', () => {
  const r = proveLawIn(`law ordered { invariant { cfg.y >= cfg.x } }
space s { x: real in [0.0, 1.0] y: real in [2.0, 3.0] }
eigenstate { space s subject to [ordered] minimize cfg.x mode one }
fn main { print "m" }`);
  assert.equal(r.status, 'proved');
});

// ---------------------------------------------------------------------------
// 2. What it refuses, and why the refusal is correct
// ---------------------------------------------------------------------------

test('proof: each construct outside the fragment is refused by name', () => {
  const loop = prove(`contract c for f { requires x >= 0.0 ensures result >= x }
fn f(x: real) -> real { let y: real = x while y > 1.0 { y = y - 1.0 } return y }
fn main { print f(0.5) }`);
  assert.equal(loop.status, 'open');
  assert.match(loop.reason, /the body loops/);

  // A builtin outside the fragment is refused by name, not approximated.
  const sqrt = prove(contractOn('return sqrt(x)', 'result >= 0.0'));
  assert.equal(sqrt.status, 'open');
  assert.match(sqrt.reason, /calls 'sqrt'/);

  // `max` *is* in the fragment, but it is not tight enough to decide this:
  // max(x, 0.5) equals x for x >= 0.5 and exceeds it below, so the clause
  // holds and no enclosure of the two operands can see that.
  const max = prove(contractOn('return max(x, 0.5)', 'result >= x'));
  assert.equal(max.status, 'open');
  assert.match(max.reason, /not enough to decide/);
});

test('proof: a branched body is proved path by path, with branch refinement load-bearing', () => {
  // Without refinement the then-branch is analysed over all of x >= -10 and
  // `return x` cannot be shown <= 100; the branch condition is what decides it.
  const refined = prove(contractOn(
    'if x <= 100.0 { return x } return 50.0', 'result <= 100.0', 'x >= -10.0'));
  assert.equal(refined.status, 'proved', refined.reason);
  assert.equal(refined.paths, 2);

  // A body that returns on both arms of an if/else.
  const bothArms = prove(contractOn(
    'if x > 0.5 { return x + 1.0 } else { return x + 0.25 }', 'result >= x'));
  assert.equal(bothArms.status, 'proved', bothArms.reason);
  assert.equal(bothArms.paths, 2);

  // Fallthrough joins by hull: after the if, y is 100.0 on one path and x
  // (refined to x <= 10.0) on the other; the hull is <= 100.0.
  const joined = prove(contractOn(
    'let y: real = x if x > 10.0 { y = 100.0 } return y', 'result <= 100.0', 'x >= -10.0 && x <= 200.0'));
  assert.equal(joined.status, 'proved', joined.reason);

  // An empty refined domain prunes the branch: `x > 10.0` inside `x <= 5.0`
  // is unreachable, so its `return 0.0` cannot block the proof.
  const pruned = prove(contractOn(
    'if x <= 5.0 { if x > 10.0 { return 0.0 } return x } return x', 'result >= x', 'x >= 0.0'));
  assert.equal(pruned.status, 'proved', pruned.reason);

  // A condition the enclosure decides outright prunes the other arm.
  const decided = prove(contractOn(
    'if x >= 0.0 { return x + 1.0 } else { return 0.0 }', 'result >= x', 'x >= 0.0 && x <= 1.0'));
  assert.equal(decided.status, 'proved', decided.reason);
  assert.equal(decided.paths, 1);
});

test('proof: a clause true on one path and false on another is open, never proved or refuted', () => {
  const mixed = prove(contractOn(
    'if x > 0.5 { return 0.0 } return x', 'result >= x', 'x >= 0.0 && x <= 1.0'));
  assert.equal(mixed.status, 'open');
  assert.match(mixed.reason, /some paths/);
  assert.equal(mixed.paths, 2);
});

test('proof: rebinding a captured variable cannot shrink a copy\'s enclosure', () => {
  // `let y = x + 1.0` copies a value. Reassigning x (or a local x was bound
  // through, or x on both arms of a branch) afterwards must not retroactively
  // claim the copy is small. The first and third bodies return 1.5 at
  // x = 0.5 (their result ranges straddle the clause → open); the second
  // returns values in [2, 12] (the clause is false everywhere → refuted).
  // Either way `proved` would be unsound. (Found by review after S3: the
  // remembered defining expression was re-evaluated under the rebound
  // binding, enclosing the copy by the *new* value's range.)
  const paramRebound = prove(contractOn(
    'let y = x + 1.0 x = 0.0 return y', 'result <= 1.0', 'x >= 0.0 && x <= 10.0'));
  assert.equal(paramRebound.status, 'open', paramRebound.reason);

  const localRebound = prove(contractOn(
    'let x1 = x + 1.0 let y = x1 + 1.0 x1 = 0.0 return y', 'result <= 1.0', 'x >= 0.0 && x <= 10.0'));
  assert.equal(localRebound.status, 'refuted', localRebound.reason);

  const bothArmsRebound = prove(contractOn(
    'let y = x + 1.0 if x <= 2.0 { x = 0.0 } else { x = 0.0 } return y', 'result <= 1.0', 'x >= 0.0 && x <= 10.0'));
  assert.equal(bothArmsRebound.status, 'open', bothArmsRebound.reason);

  // The legitimate reach of refinement still proves: an input that is only
  // refined (never rebound) on the path still narrows the captured local.
  const refinedCapture = prove(contractOn(
    'let y = x + 1.0 if x <= 2.0 { return y } return 3.0', 'result <= 3.0', 'x >= 0.0 && x <= 10.0'));
  assert.equal(refinedCapture.status, 'proved', refinedCapture.reason);
  assert.equal(refinedCapture.paths, 2);

  // And the runtime agrees the clause really can fail: the guard the proof
  // declined to discharge is the one standing between the call and a lie.
  const src = `contract c for f {
  requires x >= 0.0 && x <= 10.0
  ensures result <= 1.0
}
fn f(x: real) -> real {
  let y = x + 1.0
  x = 0.0
  return y
}
fn main { print f(5.0) }
`;
  const out = run(write('rebound-capture', src));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /ensures 'result <= 1' is false/);
});

test('proof: a clause false on every path of a branched body is refuted', () => {
  const refuted = prove(contractOn(
    'if x > 0.5 { return x - 1.0 } return x - 2.0', 'result >= x', 'x >= 0.0 && x <= 1.0'));
  assert.equal(refuted.status, 'refuted', refuted.reason);
  assert.equal(refuted.paths, 2);
});

test('proof: an unanalysable call is refused, and the reason names it', () => {
  const src = `contract c for g { requires x >= 0.0 ensures result >= x }
fn inner(x: real) -> real { return x + 1.0 }
fn g(x: real) -> real { return inner(x) }
fn main { print g(0.5) }`;
  const ast = parse(src);
  checkProgram(ast);
  const r = provePostcondition(ast.decls.find((d) => d.name === 'g'), ast.decls[0]);
  assert.equal(r.status, 'open');
  assert.match(r.reason, /calls 'inner'/);
});

test('proof: a clause that can fail is not proved, and the failure is real', () => {
  // `x / 2.0 >= x` is false for every positive x. The analysis must not prove
  // it, must not refute it either (x = 0 satisfies it), and the interpreter must
  // fail the way the refusal implies.
  const src = contractOn('return x / 2.0', 'result >= x');
  const r = prove(src);
  assert.equal(r.status, 'open');
  assert.match(r.reason, /not enough to decide/);
  const out = run(write('halve', src));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /ensures 'result >= x' is false/);
});

test('proof: an array is outside the fragment, and the reason says so', () => {
  const r = prove(`contract c for f { requires x >= 0.0 ensures result >= 0.0 }
fn f(x: real) -> real {
  let a: [real; 2] = [x, 0.0]
  return a[0]
}
fn main { print f(0.5) }`);
  assert.equal(r.status, 'open');
  assert.match(r.reason, /indexes an array|builds an array/);
});

// ---------------------------------------------------------------------------
// 3. Refutation is a result, and a warning
// ---------------------------------------------------------------------------

test('proof: a postcondition false for the whole domain is refuted and warned', () => {
  const src = contractOn('return x + 1.0', 'result >= 100.0');
  const r = prove(src);
  assert.equal(r.status, 'refuted');
  const { warnings } = checkProgram(parse(src));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ES0406 contract 'c'/);
  assert.match(warnings[0], /false for every input in the analysed domain/);
});

test('proof: a law false for the whole box is refuted and warned', () => {
  const src = `law impossible { invariant { cfg.x >= 2.0 } }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [impossible] minimize cfg.x mode one }
fn main { print "m" }`;
  const r = proveLawIn(src);
  assert.equal(r.status, 'refuted');
  const { warnings } = checkProgram(parse(src));
  assert.ok(warnings.some((w) => /ES0406 law 'impossible'/.test(w)), JSON.stringify(warnings));
});

test('proof: an unsatisfiable precondition is refused, not proved from', () => {
  // The analysis proves `requires => ensures`. When `requires` itself admits
  // nothing, the implication is vacuous and a proof would be a lie the author
  // cannot see; the checker already refuses the call site, so the record says
  // so instead.
  const r = prove(`contract c for f { requires x >= 5.0 && x <= 1.0 ensures result >= x }
fn f(x: real) -> real { return x + 1.0 }
fn main { print f(0.5) }`);
  assert.equal(r.status, 'open');
});

// ---------------------------------------------------------------------------
// 4. The claim survives its own witness: `proved` implies the clause holds
// ---------------------------------------------------------------------------

const SAMPLES = [
  '0.0', '0.0000001', '0.1', '0.25', '0.3333333333333333', '0.5', '0.75',
  '0.9', '0.9999999999999999', '1.0',
];

test('proof: every proved contract survives a witness run over its domain', () => {
  const cases = [
    ['return x + 0.5', 'result >= x', 'x >= 0.0'],
    ['return x + 1.0', 'result <= 2.0', 'x >= 0.0 && x <= 1.0'],
    ['return x * 2.0', 'result <= 2.0', 'x >= 0.0 && x <= 1.0'],
    ['return x / 2.0', 'result <= 0.5', 'x >= 0.0 && x <= 1.0'],
    ['let y: real = x * 0.5 return y + 0.5', 'result <= 1.0', 'x >= 0.0 && x <= 1.0'],
    ['return x - 0.25', 'result <= x', 'x >= 0.0 && x <= 1.0'],
  ];
  cases.forEach(([body, ensures, requires], i) => {
    const calls = SAMPLES.map((v) => `print f(${v})`).join(' ');
    const src = `contract c for f {
  requires ${requires}
  ensures ${ensures}
}
fn f(x: real) -> real { ${body} }
fn main { ${calls} }
`;
    const r = prove(src);
    assert.equal(r.status, 'proved', `${body} / ${ensures} / ${requires}: ${r.reason}`);
    const out = run(write(`witness-${i}`, src));
    assert.equal(out.status, 0, `${body} proves ${ensures} but a witness failed:\n${out.stderr}`);
    assert.doesNotMatch(out.stderr, /ensures/);
  });
});

test('proof: every proved law admits every configuration the search visits', () => {
  const src = `law upper { invariant { cfg.x <= 1.0 } }
law lower { invariant { cfg.x >= 0.0 } }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [upper, lower] minimize cfg.x mode one }
fn main { print "m" }`;
  const r = proveLawIn(src);
  assert.equal(r.status, 'proved');
  const solved = spawnSync(process.execPath, [CLI, 'solve', write('law-witness', src), '--resolution', '33'], { encoding: 'utf8' });
  assert.equal(solved.status, 0, solved.stderr);
  assert.match(solved.stdout, /space: 34 configs, admissible: 34/);
});

// ---------------------------------------------------------------------------
// 5. A proof never removes enforcement
// ---------------------------------------------------------------------------

test('proof: the emitted Rust still contains the runtime check', () => {
  const src = `contract c for f { requires x >= 0.0 ensures result >= x }
fn f(x: real) -> real { return x + 0.5 }
fn main { print f(0.5) }`;
  const ast = parse(src);
  checkProgram(ast);
  const rust = compileRust(ast, { source: 'p.es' });
  assert.match(rust, /eprintln!\("contract 'c': ensures 'result >= x' is false for the value 'f' returned"\)/);
  // And the proof is in the IR the backend was given, not in its output: a
  // proof informs a reader, it does not license a silent change of behaviour.
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.module.contracts[0].proof.status, 'proved');
  assert.match(ir.obligations.find((o) => o.kind === 'postcondition').note, /checked on every value/);
});

test('proof: a proved clause still stops the run when it is violated', () => {
  // The proof is about the domain the *precondition* allows. A call outside it
  // is refused by `requires` — the runtime check is the thing standing between
  // a proof and a wrong program, so it is exercised here directly.
  const src = `contract c for f { requires x >= 0.0 && x <= 1.0 ensures result <= 2.0 }
fn f(x: real) -> real { return x + 1.0 }
fn main { print f(5.0) }
`;
  const out = run(write('outside-domain', src));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /requires 'x >= 0 && x <= 1'/);
});

// ---------------------------------------------------------------------------
// 6. Shape and stability of the records
// ---------------------------------------------------------------------------

test('proof: the records are plane data and rebuilding is idempotent', () => {
  const src = readFileSync(join(ROOT, 'examples', 'contract_checked.es'), 'utf8');
  const ast = parse(src);
  checkProgram(ast);
  const a = buildEsir(ast, { checked: true });
  const b = buildEsir(ast, { checked: true });
  assert.deepEqual(b.module.proofs, a.module.proofs);
  assert.deepEqual(b.module.contracts[0].proof, a.module.contracts[0].proof);
  const p = a.module.contracts[0].proof;
  assert.equal(typeof p.status, 'string');
  assert.equal(typeof p.subject, 'string');
  assert.equal(typeof p.domain, 'string');
  assert.equal(typeof p.method, 'string');
  assert.equal(JSON.parse(JSON.stringify(p)).status, p.status, 'the record survives a JSON round trip');
});

test('proof: analysis is total — no example throws, and every record has a reason', () => {
  const dir = join(ROOT, 'examples');
  let proved = 0;
  let open = 0;
  let analysed = 0;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.es'))) {
    const src = readFileSync(join(dir, name), 'utf8');
    let ast;
    try {
      ast = parse(src);
    } catch (e) {
      // The `.es` reservation makes every file under examples/ a v0.2 program.
      // Never silently skip one: that would make proof coverage look total when
      // a second dialect or a parser regression had slipped in.
      assert.fail(`${name} under examples/ must parse as v0.2: ${e.message}`);
    }
    analysed += 1;
    checkProgram(ast);
    const ir = buildEsir(ast, { checked: true });
    for (const rec of [...ir.module.contracts.map((c) => c.proof), ...ir.module.laws.map((l) => l.proof)]) {
      assert.ok(rec && typeof rec.status === 'string', `${name}: no record`);
      if (rec.status === 'proved') proved += 1;
      if (rec.status === 'open') {
        open += 1;
        assert.ok(rec.reason && rec.reason.length > 10, `${name}: an open proof must say why`);
      }
    }
  }
  // `examples/law_invariant.es` has a provable invariant, so the corpus is not
  // vacuous: the analysis proves something without being asked twice.
  assert.ok(analysed >= 6, `expected the example corpus to be analysed, saw ${analysed}`);
  assert.ok(proved >= 1, 'expected at least one proved obligation in examples/');
  void open;
});

// ---------------------------------------------------------------------------
// 7. The CLI carries the answer
// ---------------------------------------------------------------------------

test('proof: check prints what was proved, and --json carries the records', () => {
  const file = write('cli', `contract c for f { requires x >= 0.0 ensures result >= x }
law l { invariant { cfg.x >= 0.0 } }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [l] minimize cfg.x mode one }
fn f(x: real) -> real { return x + 0.5 }
fn main { print f(0.25) }
`);
  const out = spawnSync(process.execPath, [CLI, 'check', file], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /proofs: 2 proved/);
  assert.match(out.stdout, /contract 'c': 'result >= x' proved — x ∈ \[0, ∞\]/);
  assert.match(out.stdout, /law 'l': 'cfg\.x >= 0' proved/);

  const json = spawnSync(process.execPath, [CLI, 'check', file, '--json'], { encoding: 'utf8' });
  const payload = JSON.parse(json.stdout);
  assert.deepEqual(payload.proofs.summary, { proved: 2, refuted: 0, open: 0, total: 2 });
  assert.equal(payload.proofs.records.length, 2);
  assert.equal(payload.proofs.records[0].method, METHOD);
});

test('proof: an open proof is not an error', () => {
  const file = write('open', `contract c for f { requires x >= 0.0 ensures result >= x }
fn f(x: real) -> real { return x / 3.0 }
fn main { print f(1.0) }
`);
  const out = spawnSync(process.execPath, [CLI, 'check', file], { encoding: 'utf8' });
  assert.equal(out.status, 0);
  assert.match(out.stdout, /proofs: 1 open/);
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

test('proof: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
