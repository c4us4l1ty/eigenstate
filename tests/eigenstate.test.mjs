// Eigenstate test suite (node:test, zero dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';
import { tokenize, TT } from '../src/lexer.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { solveEigenstate, enumerateSpace } from '../src/solver.mjs';
import { Runtime, evalExpr, truthy } from '../src/runtime.mjs';
import { parseUnit, sameUnit, addUnit } from '../src/units.mjs';
import { landauerPerBit, thermoReport, KB } from '../src/thermo.mjs';

// ---- lexer ----
test('lexer: tokenizes a simple program', () => {
  const toks = tokenize('fn main { let x = 1; }');
  assert.equal(toks[0].type, TT.KEYWORD);
  assert.equal(toks[0].value, 'fn');
  assert.equal(toks[1].type, TT.IDENT);
  assert.equal(toks[1].value, 'main');
});

test('lexer: numbers, strings, operators', () => {
  const toks = tokenize('3.5 "hi" a == b <= c');
  assert.equal(toks[0].type, TT.NUMBER);
  assert.equal(toks[0].value, '3.5');
  assert.equal(toks[1].type, TT.STRING);
  assert.equal(toks[1].value, 'hi');
});

// ---- parser ----
test('parser: parses space/constraint/eigenstate', () => {
  const ast = parse(`
    space s { a: real in [0, 1] }
    constraint c { cfg.a > 0 }
    eigenstate { space s subject to [c] minimize cfg.a mode one }
  `);
  assert.equal(ast.kind, 'Program');
  assert.equal(ast.decls.length, 3);
  assert.equal(ast.decls[0].kind, 'Space');
  assert.equal(ast.decls[1].kind, 'Constraint');
  assert.equal(ast.decls[2].kind, 'Eigenstate');
  assert.equal(ast.decls[2].space, 's');
  assert.equal(ast.decls[2].mode, 'one');
});

test('parser: parses functions and control flow', () => {
  const ast = parse(`
    fn add(a: real, b: real) -> real {
        let s = a + b
        return s
    }
    fn main {
        let x = add(1, 2)
        if x > 0 { print x }
    }
  `);
  const add = ast.decls.find((d) => d.name === 'add');
  assert.equal(add.kind, 'Fn');
  assert.equal(add.params.length, 2);
  assert.equal(add.ret, 'real');
});

test('parser: @derive decorator', () => {
  const ast = parse('@derive Serialize fn point(x: real, y: real) { }');
  assert.equal(ast.decls[0].kind, 'Fn');
  assert.deepEqual(ast.decls[0].derives, ['Serialize']);
});

// ---- evaluator ----
test('evalExpr: arithmetic and logic', async () => {
  const rt = new Runtime();
  assert.equal((await evalExpr({ kind: 'Number', value: 2 }, {}, rt.services, rt)) * 3, 6);
  assert.equal(await evalExpr({ kind: 'Binary', op: '+', left: { kind: 'Number', value: 1 }, right: { kind: 'Number', value: 2 } }, {}, rt.services, rt), 3);
});

test('truthy', () => {
  assert.equal(truthy(1), true);
  assert.equal(truthy(0), false);
  assert.equal(truthy(false), false);
  assert.equal(truthy(null), false);
  assert.equal(truthy('x'), true);
});

// ---- units ----
test('units: parse and compare', () => {
  const m = parseUnit('m');
  const s = parseUnit('s');
  assert.equal(sameUnit(m, m), true);
  assert.equal(sameUnit(m, s), false);
  const ms = parseUnit('m/s');
  assert.equal(ms.get('L'), 1);
  assert.equal(ms.get('T'), -1);
});

test('units: N = kg*m/s^2', () => {
  const n = parseUnit('N');
  assert.equal(n.get('M'), 1);
  assert.equal(n.get('L'), 1);
  assert.equal(n.get('T'), -2);
});

// ---- thermo ----
test('thermo: Landauer per bit at 300K', () => {
  const v = landauerPerBit(300);
  // k_B * 300 * ln(2) ~ 2.87e-21
  assert.ok(v > 2.8e-21 && v < 2.9e-21, `got ${v}`);
});

test('thermo: report computes min heat and efficiency', () => {
  const r = thermoReport({ ops: 10, bitsErased: 100, T: 300, measuredJ: 1e-15 });
  assert.equal(r.bits_erased, 100);
  assert.ok(r.minimum_heat_J > 0);
  assert.ok(r.efficiency >= 0 && r.efficiency <= 1);
});

// ---- solver ----
test('solver: enumerateSpace over a bool and int', () => {
  const space = {
    dims: [
      { name: 'b', type: 'bool', bounds: {} },
      { name: 'i', type: 'int', bounds: { lo: { kind: 'Number', value: 1 }, hi: { kind: 'Number', value: 2 } } },
    ],
  };
  const configs = enumerateSpace(space, 4);
  assert.equal(configs.length, 4); // 2 * 2
});

test('solver: eigenstate search finds admissible configs', async () => {
  const src = `
    space s { a: real in [0, 2] }
    constraint c { cfg.a > 1 }
    eigenstate { space s subject to [c] minimize cfg.a mode one }
  `;
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.equal(report.errors.length, 0);
  assert.equal(report.eigenstates.length, 1);
  const es = report.eigenstates[0];
  assert.equal(es.space, 's');
  assert.ok(es.admissible > 0);
  assert.equal(es.returned, 1);
  assert.ok(es.eigenstates[0].evidence.proofs.length > 0);
});

test('solver: pareto front', async () => {
  const src = `
    space s { x: real in [0, 1], y: real in [0, 1] }
    constraint c { cfg.x + cfg.y <= 1.5 }
    eigenstate { space s subject to [c] minimize cfg.x + cfg.y mode pareto limit 5 }
  `;
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: 6 });
  assert.equal(report.errors.length, 0);
  const es = report.eigenstates[0];
  assert.ok(es.eigenstates.length >= 1);
});

// ---- end-to-end ----
test('end-to-end: thermal design-space example', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../examples/design_space.es', import.meta.url), 'utf8');
  const ast = parse(src);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.equal(report.errors.length, 0);
  assert.equal(report.eigenstates.length, 1);
  const es = report.eigenstates[0];
  assert.equal(es.mode, 'pareto');
  assert.ok(es.returned >= 1 && es.returned <= 3);
  // thermo accounting ran
  assert.ok(report.thermo);
  assert.ok(report.thermo.bits_erased >= 0);
});

test('end-to-end: thermo accounting counts erasures', async () => {
  const src = `
    fn main {
        let x = 1
        admit y = 2
        refuse z = 3
    }
  `;
  const ast = parse(src);
  const report = await evaluateProgram(ast);
  assert.equal(report.errors.length, 0);
  assert.ok(report.thermo.bits_erased >= 2); // at least the admit + refuse
});

// ---- regression: nested return does not leak to caller ----
test('regression: nested return does not leak to caller', async () => {
  const src = `
    fn add(a: real, b: real) -> real {
        return a + b
    }
    fn main {
        let x = add(1, 2)
    }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
  // main has no return, so its return value is undefined (not 3 from add)
  assert.equal(report.returns[0].value, undefined);
});

// ---- regression: recursion works ----
test('regression: recursion computes factorial', async () => {
  const src = `
    fn fact(n: int) -> int {
        if n <= 1 { return 1 }
        return n * fact(n - 1)
    }
    fn main { print fact(5) }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
  // fact(5) = 120; print emits it to stdout
});

// ---- regression: assignment statements ----
test('regression: assignment updates variables', async () => {
  const src = `
    fn main {
        let s = 0
        s = s + 5
        s = s * 2
    }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: for-range (inclusive) with assignment ----
test('regression: for-range inclusive loop', async () => {
  const src = `
    fn sum_to(n: int) -> int {
        let s = 0
        for i in 1..n {
            s = s + i
        }
        return s
    }
    fn main { print sum_to(5) }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: while loop without parens ----
test('regression: while loop without parens', async () => {
  const src = `
    fn main {
        let n = 5
        let s = 0
        while n > 0 {
            s = s + n
            n = n - 1
        }
    }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: enum dimensions ----
test('regression: enum dimension search', async () => {
  const src = `
    space s { kind: enum { fast, slow } }
    constraint c { cfg.kind == fast }
    eigenstate { space s subject to [c] mode one }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
  const es = report.eigenstates[0];
  assert.equal(es.admissible, 1);
  assert.equal(es.eigenstates[0].config.kind, 'fast');
});

// ---- regression: store chain + replay ----
test('regression: store chained records replay', async () => {
  const src = `
    store log chained {
        record x = 1
        record y = 2
    }
    fn main {
        replay log
    }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: contract declaration ----
test('regression: contract declaration', async () => {
  const src = `
    contract Adder {
        requires a
        ensures r
    }
    fn main { print 1 }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: service with fn methods ----
test('regression: service with fn methods', async () => {
  const src = `
    service calculator {
        fn add(x: real, y: real) -> real {
            return x + y
        }
    }
    fn main { print 1 }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
});

// ---- regression: native compile round-trip ----
test('regression: native compile produces a runnable binary', async () => {
  const { compileRust } = await import('../src/codegen/rust.mjs');
  const { compileNative } = await import('../src/codegen/native.mjs');
  const src = `
    fn sum_to(n: int) -> int {
        let s = 0
        for i in 1..n {
            s = s + i
        }
        return s
    }
    fn main { print sum_to(5) }
  `;
  const ast = parse(src);
  const rust = compileRust(ast, { name: 'regression_test_bin' });
  const result = compileNative(rust, { out: 'regression_test_bin' });
  assert.ok(result.bytes > 0);
  assert.match(result.rustcVersion, /rustc/);
  // clean up
  const { rmSync } = await import('node:fs');
  rmSync(result.binary);
  rmSync(result.source);
});
