// Erasure accounting on a declared-width calibration
// (src/thermo.mjs, ARCHITECTURE-v1 §12; M0/M4 evidence rows).
//
// The runtime has always carried a Landauer floor — `minimum_heat_J = bits ×
// k_B T ln 2` — and until now the `bits` were close to a fiction: `admit` and
// `refuse` charged one bit each, every other destructive write charged nothing,
// and the one function that claimed to derive a width from a value
// (`eraseBitsFor`) returned `ceil(log2(|value| + 2))`, was never called, and is
// wrong in ways this file pins:
//
//   * erasing 3.0 and erasing 4.0 both counted 3 bits;
//   * erasing 1e-9 counted 1 bit, as if a double were a small integer;
//   * an `int` erased fewer bits than a `real` holding the same number, although
//     every emitted engine stores both in 64 bits.
//
// What replaced it is derived from the *declared type*, at the site that
// destroys storage, with the widths the emitters actually use (`double` /
// `int64_t`), and a named calibration so a reader knows what the number means.
// A site whose width cannot be derived is counted as unaccounted with zero bits
// — reported, never guessed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import * as thermo from '../src/thermo.mjs';
import {
  BIT_WIDTHS, ERASURE_CALIBRATION, bitsForType, landauerMinHeat, thermoReport,
} from '../src/thermo.mjs';

const RECORDS = new Map([
  ['P', { fields: [{ name: 'x', type: 'int' }, { name: 'y', type: 'real' }] }],
  ['Q', { fields: [{ name: 'flag', type: 'bool' }, { name: 'p', _type: { base: 'record', record: 'P' } }] }],
]);

/** Evaluate a program through the checker, as the CLI does. */
async function runChecked(source) {
  const ast = parse(source);
  assert.deepEqual(checkProgram(ast).errors, [], source);
  const report = await evaluateProgram(ast, {});
  assert.deepEqual(report.errors, [], source);
  return report;
}

test('erasure: widths come from the declared type, and the emitters\u2019 storage', () => {
  assert.deepEqual({ ...BIT_WIDTHS }, { int: 64, real: 64, bool: 1 });
  assert.equal(ERASURE_CALIBRATION, 'declared-width');

  assert.equal(bitsForType('int'), 64);
  assert.equal(bitsForType('real'), 64);
  assert.equal(bitsForType('bool'), 1);
  assert.equal(bitsForType('void'), 0);
  // A dimension annotation is units, not storage.
  assert.equal(bitsForType({ base: 'real', unit: 'km' }), 64);
  assert.equal(bitsForType({ base: 'real', dim: { length: 1 }, unit: 'km', scale: 1000 }), 64);

  // Arrays are size × element width, and they nest.
  assert.equal(bitsForType({ array: { elem: 'int', size: 4 } }), 256);
  assert.equal(bitsForType({ array: { elem: { base: 'real', unit: 'km' }, size: 2 } }), 128);
  assert.equal(bitsForType({ array: { elem: { array: { elem: 'int', size: 2 } }, size: 3 } }), 384);

  // Records are the sum of their declared fields, through both type forms the
  // checker produces (a name, and `{base:'record', record:'P'}`).
  assert.equal(bitsForType('P', RECORDS), 128);
  assert.equal(bitsForType({ base: 'record', record: 'P' }, RECORDS), 128);
  assert.equal(bitsForType('Q', RECORDS), 129);

  // An enum is charged its tag, not a payload.
  assert.equal(bitsForType({ base: 'enum', variants: ['a', 'b', 'c'] }), 2);
});

test('erasure: an untyped or unknown type is refused, not guessed', () => {
  assert.throws(() => bitsForType(undefined), /untyped binding/);
  // A bare identifier in type position is a record name; an undeclared one is
  // refused by name rather than charged a scalar width.
  assert.throws(() => bitsForType('str'), /record type 'str': not declared/);
  assert.throws(() => bitsForType('NotDeclared', RECORDS), /not declared/);
  assert.throws(() => bitsForType({ base: 'mystery' }), /cannot account an erasure/);
  assert.throws(() => bitsForType({ array: { elem: 'int', size: 'x' } }), /no usable size/);
});

test('erasure: the old value-magnitude heuristic is gone, and its falsifiers hold', async () => {
  // The function that used to encode `ceil(log2(|value| + 2))` must not exist:
  // a width derived from a value cannot agree with a typed slot.
  assert.equal('eraseBitsFor' in thermo, false);

  // The three cases the heuristic got wrong, now each one slot wide.
  const sameWidth = await runChecked(`fn main {
  let a: real = 3.0
  let b: real = 4.0
  a = 1.0
  b = 1.0
  print a + b
}`);
  assert.equal(sameWidth.thermo.bits_erased, 128, 'two reals: two 64-bit slots, whatever the values were');

  const tiny = await runChecked(`fn main {
  let d: real = 0.000000001
  d = 2.0
  print d
}`);
  assert.equal(tiny.thermo.bits_erased, 64, 'a small magnitude is not a small slot');

  const intAndReal = await runChecked(`fn main {
  let i: int = 7
  i = 8
  let r: real = 7.0
  r = 8.0
  print r
}`);
  assert.equal(intAndReal.thermo.bits_erased, 128, 'int and real are both 64-bit storage');
});

test('erasure: a fresh binding is free, a destroyed one is charged at its width', async () => {
  const fresh = await runChecked(`fn main {
  let a: int = 1
  let b: int = 2
  print a + b
}`);
  assert.equal(fresh.thermo.bits_erased, 0, 'declaring storage destroys nothing');
  assert.deepEqual(fresh.thermo.erasure_sites, {
    rebind: 0, element: 0, field: 0, loop_let: 0, admit: 0, refuse: 0, unaccounted: 0,
  });

  const rebind = await runChecked(`fn main {
  let x: int = 1
  x = 2
  x = 3
  print x
}`);
  assert.equal(rebind.thermo.bits_erased, 128);
  assert.equal(rebind.thermo.erasure_sites.rebind, 2);

  // A `let` inside a loop body reuses the same slot each iteration, so the site
  // is charged at its width on every execution. The rule is *syntactic* (loop
  // depth), not dynamic ("was this name already bound?"): only the syntactic
  // rule is implementable at each site of an emitted binary, and two engines
  // that disagree about this number are worse than one that reports a bounded
  // over-count. The first execution of a loop-body `let` destroys nothing, so
  // the number is one slot per loop-body entry site too high; that caveat is
  // stated in docs/ARCHITECTURE-v1.md §12 and pinned by
  // tests/erasure_parity.test.mjs, which holds the emitted binaries to it.
  const loopLet = await runChecked(`fn main {
  let i: int = 0
  while i < 3 {
    let q: int = i
    i = i + 1
  }
  print i
}`);
  assert.equal(loopLet.thermo.erasure_sites.rebind, 3, 'three rebindings of i');
  assert.equal(loopLet.thermo.erasure_sites.loop_let, 3, 'three executions of the body `let q`');
  assert.equal(loopLet.thermo.bits_erased, 6 * 64);
});

test('erasure: bool, arrays, records and quantities are charged their own widths', async () => {
  const bool = await runChecked(`fn main {
  let b: bool = true
  b = false
  print 1
}`);
  assert.equal(bool.thermo.bits_erased, 1);

  const element = await runChecked(`fn main {
  let a: [int; 4] = [0, 0, 0, 0]
  a[1] = 7
  print a[1]
}`);
  // Writing one element destroys one element's bits — not the whole array, and
  // not nothing.
  assert.equal(element.thermo.bits_erased, 64);

  const record = await runChecked(`record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 2.0 }
  p = P { x: 3, y: 4.0 }
  print p.x
}`);
  assert.equal(record.thermo.bits_erased, 128, 'int + real fields');

  const quantity = await runChecked(`fn main {
  let d: real<km> = 1.0
  d = 2.0
  print d
}`);
  assert.equal(quantity.thermo.bits_erased, 64);
});

test('erasure: a site that cannot be typed is reported as unaccounted, not guessed', async () => {
  // An unchecked AST carries no type annotations. The interpreter still runs it
  // (that is what an unchecked run means), and the accounting says so instead of
  // inventing a width.
  const source = `fn main {
  let x: int = 1
  x = 2
  print x
}`;
  const unchecked = await evaluateProgram(parse(source), {});
  assert.deepEqual(unchecked.errors, []);
  assert.equal(unchecked.thermo.bits_erased, 0);
  assert.equal(unchecked.thermo.erasure_sites.unaccounted, 1);
  assert.equal(unchecked.thermo.unaccounted_erasures, 1);

  // The same program, checked first, accounts the site.
  const checked = await runChecked(source);
  assert.equal(checked.thermo.bits_erased, 64);
  assert.equal(checked.thermo.unaccounted_erasures, 0);
});

test('erasure: the report says what the bits mean and derives the floor from them', async () => {
  const report = await runChecked(`fn main {
  let x: int = 1
  x = 2
  print x
}`);
  const t = report.thermo;
  assert.equal(t.calibration, 'declared-width');
  assert.deepEqual(t.bit_widths, { ...BIT_WIDTHS });
  assert.equal(t.bits_erased, 64);
  assert.equal(t.operations, 1);
  // The floor is arithmetic on the counted bits, at the declared temperature.
  assert.equal(t.minimum_heat_J, landauerMinHeat(64, t.temperature_K));
  assert.equal(t.efficiency, null, 'no measured energy, so no efficiency claim');

  const accounted = thermoReport({
    ops: 1, bitsErased: 64, T: 300, measuredJ: 1e-19,
    sites: { rebind: 1, admit: 0, refuse: 0, unaccounted: 0 }, unaccounted: 0,
  });
  assert.equal(accounted.calibration, 'declared-width');
  assert.ok(accounted.efficiency > 0 && accounted.efficiency <= 1);
  assert.equal(accounted.gap_factor, 1 / accounted.efficiency);
});

test('erasure: erasing more state never counts fewer bits', async () => {
  const bitsFor = async (writes) => {
    const body = Array.from({ length: writes }, (_, k) => `  x = ${k + 2}`).join('\n');
    const report = await runChecked(`fn main {\n  let x: int = 1\n${body}\n  print x\n}`);
    return report.thermo.bits_erased;
  };
  const counts = await Promise.all([0, 1, 2, 4, 8].map(bitsFor));
  assert.deepEqual(counts, [0, 64, 128, 256, 512]);
});
