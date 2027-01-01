// C backend contract lowering (M4/I1; the C backend's last named refusal).
//
// `contract C for f { requires … ensures … }` has been checked by the
// interpreter and the Rust backend since the I1 slice, and the C backend
// refused it by name ("the C backend checks no clauses"). Refusing is honest,
// but it means the same program is admissible on two backends and inadmissible
// on the third — the support matrix had a row for it and the row was a hole.
//
// The emitted C now mirrors the emitted Rust exactly:
//
//   * the body moves under `eig_fn_<name>__es_inner`;
//   * the wrapper under the plain name checks `requires` before the call and
//     `ensures` on the value the body returned;
//   * a failing clause prints the *shared* sentence (`src/contract.mjs`, the one
//     owner of both) to stderr and exits 1 — the same text, stream and status as
//     the Rust binary, because a string built in two places drifts;
//   * with `@derive Memo` the contract wrapper sits **outermost**, over the memo
//     wrapper, so a cached value still passed its clauses on the call that
//     computed it.
//
// What this does not claim: that a proof replaces a check (`src/discharge.mjs`
// settles some postconditions; the runtime check stays). (Tasks, which this
// comment used to list alongside budgets, lower as of docs/ESIR-v0.2.md §1.30 —
// tests/tasks.test.mjs is where that is claimed.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, describeEsir } from '../src/esir.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';
import { contractMessage } from '../src/contract.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-c-contracts-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const cc = detectCc();
const SKIP = !cc && 'no C compiler found';

const HOLDS = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
fn main { print step(0.25) }
`;

const BREAKS_REQUIRES = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
fn main { print step(0.0 - 1.0) }
`;

const BREAKS_ENSURES = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x - 1.0 }
fn main { print step(0.25) }
`;

const MEMO_HOLDS = `contract positive for area {
  requires r >= 1.0
  ensures result >= 0.0
}
@derive Memo
fn area(r: real) -> real { return r * r }
fn main { print area(2.0); print area(2.0) }
`;

const MEMO_BREAKS = `contract positive for area {
  requires r >= 1.0
  ensures result >= 0.0
}
@derive Memo
fn area(r: real) -> real { return 0.0 - r }
fn main { print area(2.0); print area(2.0) }
`;

function build(name, src) {
  const ast = parse(src);
  const errors = checkProgram(ast).errors;
  assert.deepEqual(errors, [], `${name}: program must check clean`);
  return buildC(compileC(parse(src), { resolution: 8 }), { out: join(work, name) }).binary;
}

function run(name, src) {
  return spawnSync(build(name, src), { encoding: 'utf8' });
}

test('c contracts: the clauses are lowered, and the support record says so', () => {
  // The clauses are attached by the checker, so ESIR must be built from a
  // checked AST — the same order every other backend test uses.
  const ast = parse(HOLDS);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.support.c.refused.contract, undefined);
  assert.ok(ir.support.c.lowered.includes('contract'));
  // `refused` is a list of names here, and it must not contain the contract any
  // more — that is the whole claim of this slice.
  assert.deepEqual(ir.support.c.refused, [], 'nothing else became refused');
  // Inert kinds are the declarations accepted with no codegen effect; a contract
  // must not be one of them.
  // Inert kinds are accepted with no codegen effect (`capability`, `quantity`,
  // `cost`); a contract must not be one of them.
  assert.deepEqual(ir.support.c.inert, ['capability', 'quantity', 'cost']);
  assert.ok(!ir.support.c.inert.includes('contract'), 'a contract is enforced, not inert');
  // The clauses travel with the transform, so the backend cannot enforce one and
  // drop the other.
  const transform = ir.module.transforms.find((t) => t.name === 'step');
  assert.equal(transform.contract.name, 'non_negative');
  assert.equal(transform.contract.requiresText, 'x >= 0');
  assert.equal(transform.contract.ensuresText, 'result >= x');
  assert.match(describeEsir(ir), /1 contract\(s\)/);

  // The generated C keeps the body behind the inner name and checks around it.
  const source = compileC(parse(HOLDS), { resolution: 8 });
  assert.match(source, /static double eig_fn_step__es_inner\(double x\)/);
  assert.match(source, /static double eig_fn_step\(double x\)/);
  assert.match(source, /exit\(1\)/);
});

test('c contracts: a held contract runs and prints like the interpreter', { skip: SKIP }, () => {
  const r = run('holds', HOLDS);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '0.75');
  assert.equal(r.stderr, '');
});

test('c contracts: a false precondition fails with the shared sentence and exit 1', { skip: SKIP }, () => {
  const expected = contractMessage('requires', 'non_negative', 'step', 'x >= 0');
  const r = run('requires', BREAKS_REQUIRES);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), '');
  // Exactly one copy of the sentence, and it is the shared one.
  assert.equal(r.stderr.split(expected).length - 1, 1, r.stderr);
  assert.equal(r.stderr.trim(), expected, 'no prefix, no re-rendering: the same line Rust prints');
});

test('c contracts: a false postcondition fails with the shared sentence and exit 1', { skip: SKIP }, () => {
  const expected = contractMessage('ensures', 'non_negative', 'step', 'result >= x');
  const r = run('ensures', BREAKS_ENSURES);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), '');
  assert.equal(r.stderr.split(expected).length - 1, 1, r.stderr);
  assert.equal(r.stderr.trim(), expected);
});

test('c contracts: the wrapper is outermost over the memo wrapper', { skip: SKIP }, () => {
  // A cache hit must not bypass the clauses: the wrapper that checks them wraps
  // the wrapper that caches. Two identical calls, one miss and one hit, both
  // pass and both print.
  const r = run('memo-holds', MEMO_HOLDS);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['4', '4', '{"memo":{"area":{"hits":1,"misses":1}}}']);

  // And a memoized function whose body breaks its postcondition is refused on
  // the call that computes the value.
  const bad = run('memo-breaks', MEMO_BREAKS);
  assert.equal(bad.status, 1);
  const expected = contractMessage('ensures', 'positive', 'area', 'result >= 0');
  assert.equal(bad.stderr.trim(), expected);
  // No value escapes, and no memo line is printed after the exit.
  assert.equal(bad.stdout.trim(), '');
});

test('c contracts: a called-through contract is checked at every call, not only at the entry point', { skip: SKIP }, () => {
  // The wrapper sits under the plain name, so a call from inside another
  // function is checked — a contract cannot be sidestepped by a caller that
  // never sees it.
  const src = `contract non_negative for step {
  requires x >= 0.0
  ensures result >= x
}
fn step(x: real) -> real { return x + 0.5 }
fn twice(x: real) -> real { return step(x) + step(x) }
fn main { print twice(0.0 - 2.0) }
`;
  const r = run('nested', src);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /requires 'x >= 0' is false at a call to 'step'/);
});
