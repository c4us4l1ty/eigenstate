// Eigenstate test suite (node:test, zero dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { tokenize, TT } from '../src/lexer.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { solveEigenstate, enumerateSpace, indexSpace, strategyOf } from '../src/solver.mjs';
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
test('capabilities: a gated service runs where its capability is declared', async () => {
  const report = await evaluateProgram(parse(`
    capability net { connect(url) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    fn main { print db.get(4) }
  `));
  assert.deepEqual(report.errors, []);
  assert.equal(report.returns[0].value, undefined);
});

test('capabilities: the runtime refuses a gated call the checker would refuse', async () => {
  // No `checkProgram` here on purpose: `evaluateProgram` is a public entry
  // point, and skipping the checker must not grant authority the program never
  // declared. `requires []` is the explicit "holds nothing" form (an absent
  // clause inherits the program's authority), so this body reaches `db.get`
  // with no capability at all.
  const report = await evaluateProgram(parse(`
    capability net { connect(url) }
    service db requires [net] { get(k: int) -> int { return k * 2 } }
    fn narrow(k: int) requires [] -> int { return db.get(k) }
    fn main { print narrow(2) }
  `));
  assert.ok(report.errors.some((e) => /service 'db' requires capability 'net', which is not held here/.test(e)),
    report.errors.join(' | '));
});

test('capabilities: the runtime also refuses handing authority up to a callee', async () => {
  // Same rule as the checker's: a body holding nothing may not enter a function
  // that declares a capability, or `requires` would manufacture authority.
  const report = await evaluateProgram(parse(`
    capability net { connect(url) }
    fn gated(k: int) -> int requires [net] { return k }
    fn main requires [] { print gated(1) }
  `));
  assert.ok(report.errors.some((e) => /function 'gated' requires capability 'net', which is not held here/.test(e)),
    report.errors.join(' | '));
});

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

test('solver: indexSpace decodes exactly what enumerateSpace materialises', () => {
  // The whole point of decoding instead of enumerating is that the two agree on
  // order and content — including the object's key order, because the evidence
  // record serialises configurations with JSON.stringify and both engines must
  // produce the same bytes.
  const space = {
    dims: [
      { name: 'b', type: 'bool', bounds: {} },
      { name: 'kind', type: { enum: ['fast', 'exact', 'auto'] }, bounds: {} },
      { name: 'i', type: 'int', bounds: { lo: { kind: 'Number', value: 0 }, hi: { kind: 'Number', value: 99 } } },
      { name: 'x', type: 'real', bounds: { lo: { kind: 'Number', value: 0 }, hi: { kind: 'Number', value: 1 } } },
    ],
  };
  const grid = indexSpace(space, 4);
  const all = enumerateSpace(space, 4);
  assert.equal(grid.total, all.length);
  assert.equal(new Set(all.map((c) => JSON.stringify(c))).size, all.length, 'no duplicate configurations');
  all.forEach((config, i) => {
    const decoded = grid.configAt(i);
    assert.deepEqual(decoded, config);
    assert.equal(JSON.stringify(decoded), JSON.stringify(config), 'identical serialisation, key order included');
  });
  assert.throws(() => grid.configAt(grid.total), /outside \[0, /);
  assert.throws(() => grid.configAt(-1), /outside \[0, /);
});

test('solver: an unchecked AST still runs the strategy it declared', async () => {
  // `checkProgram` annotates `decl.strategy`; without it the solver used to fall
  // back to `grid`, i.e. silently exhaustive. On this space that is not a slow
  // path but a several-gigabyte abort, so the fallback was invisible until the
  // space got big. Found by writing the test above without checking first.
  const src = `
    space s {
      ${['a', 'b', 'c', 'd', 'e', 'f'].map((d) => `${d}: real in [0, 1]`).join('\n      ')}
    }
    eigenstate { space s strategy subsample 4 minimize cfg.a as o mode one limit 1 }
  `;
  const report = await evaluateProgram(parse(src), { resolution: 16 });
  assert.deepEqual(report.errors, []);
  assert.equal(report.eigenstates[0].strategy, 'subsample');
  assert.equal(report.eigenstates[0].considered, 4);
  assert.equal(report.eigenstates[0].total, 17 ** 6);
});

test('solver: an unchecked AST refuses what the checker would refuse', () => {
  // The same three refusals the checker produces, from the solver's own reading
  // of the declaration — so a caller that skips `checkProgram` gets an error,
  // not a different search.
  const decl = (strategyName, strategyCount = null) => ({ strategyName, strategyCount });
  assert.throws(() => strategyOf(decl('anneal')), /unknown search strategy 'anneal'/);
  assert.throws(() => strategyOf(decl('grid', { kind: 'Number', value: 8 })), /takes no sample count/);
  assert.throws(() => strategyOf(decl('subsample')), /needs a sample count/);
  assert.throws(() => strategyOf(decl('subsample', { kind: 'Number', value: 1.5 })), /positive integer/);
  assert.deepEqual(strategyOf(decl('subsample', { kind: 'Number', value: 8 })), { name: 'subsample', k: 8 });
  assert.deepEqual(strategyOf({}), { name: 'grid', k: null });
});

test('solver: subsample does not materialise the space (7e9 configurations)', async () => {
  // 8 real dimensions at resolution 16 enumerate to 17^8 = 6,975,757,441
  // configurations. No array of that size can exist, so this program can only
  // pass if the strategy decodes the positions it drew instead of building the
  // space first — it used to hang here, and it never was O(k).
  const dims = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const src = `
    space big {
      ${dims.map((d) => `${d}: real in [0, 1]`).join('\n      ')}
    }
    eigenstate {
      space big
      strategy subsample 3
      minimize cfg.a * 1.0 as spend
      mode one
      limit 1
      evidence full
    }
  `;
  const report = await evaluateProgram(parse(src), { resolution: 16 });
  assert.deepEqual(report.errors, []);
  const search = report.eigenstates[0];
  assert.equal(search.total, 17 ** 8);
  assert.equal(search.considered, 3);
  assert.equal(search.admissible, 3);
  assert.equal(search.returned, 1);
  assert.equal(search.strategy, 'subsample');
  assert.deepEqual(search.sample, { k: 3 });
  assert.equal(search.guarantee, 'best_of_k_sampled_points');
  // `index` names a position in the enumerated space, not in the draw.
  assert.ok(search.eigenstates[0].index >= 0 && search.eigenstates[0].index < 17 ** 8);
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
  assert.ok(es.eigenstates[0].evidence.constraint_results.length > 0);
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
  // A contract names the function it constrains (I1). The clauses are checked
  // where the function runs: `requires` at the call, `ensures` on the value
  // returned (docs/SYNTAX-v0.2.md §4.9).
  const src = `
    contract Adder for add {
        requires a >= 0.0
        ensures result >= a
    }
    fn add(a: real) -> real { return a + 1.0 }
    fn main { print add(1.0) }
  `;
  const report = await evaluateProgram(parse(src));
  assert.equal(report.errors.length, 0);
  assert.equal(report.returns.main, undefined);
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

// ---- profiles + multi-objective Pareto ----

test('pareto: multi-objective search returns the non-dominated front and no dominated point', async () => {
  const rep = await evaluateProgram(parse(`
    space thermal {
        conductivity: real in [0.1, 2.0]
        thickness: real in [0.01, 0.5]
        area: real in [0.5, 4.0]
    }
    profile phone { max_resistance: real = 2.0 }
    constraint reasonable { cfg.thickness / (cfg.conductivity * cfg.area) <= profile.max_resistance }
    constraint positive { cfg.conductivity > 0 && cfg.thickness > 0 && cfg.area > 0 }
    eigenstate {
        space thermal
        profile phone
        subject to [reasonable, positive]
        minimize cfg.thickness / (cfg.conductivity * cfg.area) as resistance
        minimize cfg.area as material
        mode pareto
        limit 32
        evidence full
    }
    fn main { print "x" }
  `), { resolution: 8 });
  assert.deepEqual(rep.errors, []);
  const es = rep.eigenstates[0];
  assert.equal(es.total, 729);
  assert.equal(es.admissible, 705);
  assert.equal(es.returned, 9);
  assert.equal(es.profile, 'phone');
  assert.deepEqual(es.eigenstates[0].evidence.objectives.map((o) => ({ name: o.name, dir: o.dir })), [{ name: 'resistance', dir: 'minimize' }, { name: 'material', dir: 'minimize' }]);
  // the front: one point per sampled area, all at max conductivity / min thickness,
  // resistance rising strictly as area falls — a genuine tradeoff curve
  const areas = es.eigenstates.map((e) => e.config.area);
  assert.deepEqual(areas, [4, 3.5625, 3.125, 2.6875, 2.25, 1.8125, 1.375, 0.9375, 0.5]);
  for (const e of es.eigenstates) {
    assert.equal(e.config.conductivity, 2);
    assert.equal(e.config.thickness, 0.01);
    assert.equal(e.objectives.resistance, e.config.thickness / (2 * e.config.area));
    assert.equal(e.objectives.material, e.config.area);
  }
  // non-domination: no front point beats another on both axes
  for (let i = 0; i < es.eigenstates.length; i++) {
    for (let j = 0; j < es.eigenstates.length; j++) {
      if (i === j) continue;
      const a = es.eigenstates[i].objectives, b = es.eigenstates[j].objectives;
      assert.ok(!(a.resistance <= b.resistance && a.material <= b.material && (a.resistance < b.resistance || a.material < b.material)),
        `point ${i} dominates point ${j}`);
    }
  }
});

test('profile: a profile bound excludes configurations regardless of their objective rank', async () => {
  // maximize x over [0,4] with profile max_x = 2.0 — the bound must
  // exclude every configuration with x > 2.0, so the winner is 2.0.
  const rep = await evaluateProgram(parse(`
    space s { x: real in [0.0, 4.0], y: real in [0.0, 1.0] }
    profile phone { max_x: real = 2.0 }
    constraint fits { cfg.x <= profile.max_x }
    eigenstate { space s profile phone subject to [fits] maximize cfg.x as x mode one limit 4 evidence full }
    fn main { print "x" }
  `), { resolution: 4 });
  assert.deepEqual(rep.errors, []);
  const es = rep.eigenstates[0];
  assert.equal(es.profile, 'phone');
  assert.equal(es.eigenstates[0].config.x, 2.0);
  assert.equal(es.eigenstates[0].objectives.x, 2.0);
});

test('profile: no admissible candidate is returned as-is, never by weakening a constraint', async () => {
  const rep = await evaluateProgram(parse(`
    space s { x: real in [0.0, 4.0] }
    constraint impossible { cfg.x <= -1.0 }
    eigenstate { space s subject to [impossible] minimize cfg.x as x mode one evidence full }
    fn main { print "x" }
  `), { resolution: 4 });
  const es = rep.eigenstates[0];
  assert.equal(es.admissible, 0);
  assert.equal(es.returned, 0);
});

// ---- non-finite objective values are refused, not ranked (H0) ----
//
// NaN and +/-Infinity cannot be ordered in a way the evidence can represent,
// and JSON has no representation for either. The previous policy (NaN ranks
// worst, infinity may win) let a candidate be selected on a score that the
// report serialized as null. A search whose selection is not representable is
// now a search error naming the objective and the configuration index. The
// message is shared byte-for-byte with the native backend so parity is
// checkable (tests/native_parity.test.mjs).

const NONFINITE_MSG = /non-finite objective value for objective 'r' at configuration index 0; search refused/;

test('nonfinite: a NaN objective refuses the search under minimize', async () => {
  const rep = await evaluateProgram(parse(`
    space s { x: real in [-1.0, 4.0] }
    constraint any { cfg.x >= -1.0 }
    eigenstate { space s subject to [any] minimize sqrt(cfg.x) as r mode one evidence full }
    fn main { print "x" }
  `), { resolution: 8 });
  // the first sampled point (x = -1) scores sqrt(-1) = NaN
  assert.equal(rep.eigenstates.length, 0, 'no winner is reported for a refused search');
  assert.equal(rep.errors.length, 1);
  assert.match(rep.errors[0], NONFINITE_MSG);
});

test('nonfinite: a NaN objective refuses the search under maximize too', async () => {
  const rep = await evaluateProgram(parse(`
    space s { x: real in [-1.0, 4.0] }
    constraint any { cfg.x >= -1.0 }
    eigenstate { space s subject to [any] maximize sqrt(cfg.x) as r mode one evidence full }
    fn main { print "x" }
  `), { resolution: 8 });
  assert.equal(rep.eigenstates.length, 0);
  assert.match(rep.errors[0], NONFINITE_MSG);
});

test('nonfinite: infinity cannot win a maximize objective', async () => {
  // 1/(k-1) is +Infinity at k = 1. Before H0 this candidate won and the
  // report printed "objective": null for the winner.
  const rep = await evaluateProgram(parse(`
    space s { k: int in [1, 2] }
    eigenstate { space s maximize 1.0 / (cfg.k - 1) as r mode one evidence full }
    fn main { print "x" }
  `), { resolution: 4 });
  assert.equal(rep.eigenstates.length, 0);
  assert.equal(rep.errors.length, 1);
  assert.match(rep.errors[0], NONFINITE_MSG);
});

test('nonfinite: a pareto search refuses non-finite objectives as well', async () => {
  const rep = await evaluateProgram(parse(`
    space s { x: real in [-4.0, -1.0] y: real in [0.0, 1.0] }
    constraint any { cfg.x <= -1.0 }
    eigenstate { space s subject to [any] minimize sqrt(cfg.x) as r minimize cfg.y as m mode pareto evidence full }
    fn main { print "x" }
  `), { resolution: 4 });
  assert.equal(rep.eigenstates.length, 0);
  assert.match(rep.errors[0], NONFINITE_MSG);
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

// ---- H0b: bug-hunt regressions ----

test('print: floating-point output uses Rust Display semantics', async () => {
  const { formatNumber } = await import('../src/runtime.mjs');
  // JavaScript's String() differs from Rust's Display in exactly these cases.
  const cases = [
    [1, '1'], [2.5, '2.5'], [0.1 + 0.2, '0.30000000000000004'],
    [1e21, '1000000000000000000000'], [1e-7, '0.0000001'],
    [0.001, '0.001'], [100, '100'], [1.5e-10, '0.00000000015'],
    [-0, '-0'], [Infinity, 'inf'], [-Infinity, '-inf'], [NaN, 'NaN'],
    [1e308, '1' + '0'.repeat(308)],
  ];
  for (const [v, want] of cases) assert.equal(formatNumber(v), want, `formatNumber(${v})`);
});

test('runtime: integer modulo by zero raises instead of yielding NaN', async () => {
  const rep = await evaluateProgram(parse(`
    fn f(d: int) -> int { return 5 % d }
    fn main { print f(0) }
  `));
  assert.equal(rep.errors.length, 1);
  assert.match(rep.errors[0], /integer modulo by zero/);
});

test('runtime: integer zero has no signed zero (Rust i64 parity)', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    // Check first, like the CLI: the integer/real distinction that decides
    // whether zero keeps a sign comes from the checker's annotations.
    const ast = parse(`fn main { print -((0 % 7) % 7) print 0.0 * -1.0 }`);
    const { checkProgram } = await import('../src/check.mjs');
    assert.deepEqual(checkProgram(ast).errors, []);
    await evaluateProgram(ast);
  } finally { console.log = orig; }
  // i64 has no -0; a real zero does keep its sign in both engines.
  assert.deepEqual(lines, ['0', '-0']);
});

// ---- services: callable in the interpreter (ungated) ----
test('services: a method call resolves and runs', async () => {
  const src = `
    service db {
        get(k: int) -> int { return k * 2 }
    }
    fn main { print db.get(3) }
  `;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast);
  assert.deepEqual(report.errors, []);
});

test('services: a method may call its siblings', async () => {
  const src = `
    service db {
        get(k: int) -> int { return k * 2 }
        twice(k: int) -> int { return get(k) + get(k) }
    }
    fn main { print db.twice(2) }
  `;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const report = await evaluateProgram(ast);
  assert.deepEqual(report.errors, []);
});

test('services: a method body is type-checked like a function body', () => {
  const ast = parse(`
    service db {
        get(k: int) -> int { return "not an int" }
    }
    fn main { print db.get(1) }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /return value of 'db.get': expected int, got string/.test(e)),
    errors.join(' | '));
});
