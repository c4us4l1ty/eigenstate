// ESIR tests (src/esir.mjs): totality, statuses, dependencies, effects,
// obligations, cost-model typing, and the serialised shape.
//
// The point of these tests is the spec's two invariants: construction is
// TOTAL on checked programs (an unmapped kind throws rather than being
// dropped), and every declaration carries an honest status (§2 S1/S2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, serializeEsir, describeEsir, STATUS, ESIR_VERSION, GRAMMAR_KINDS } from '../src/esir.mjs';
import { assertEffectTotality } from '../src/effects.mjs';
import * as solver from '../src/solver.mjs';

const here = new URL('.', import.meta.url).pathname;
const examplesDir = join(here, '..', 'examples');

const esirOf = (src, opts = {}) => {
  const ast = parse(src);
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, [], `expected a clean check: ${errors.join(' | ')}`);
  return buildEsir(ast, { checked: true, ...opts });
};

const exampleFiles = readdirSync(examplesDir).filter((f) => f.endsWith('.es'));

test('esir: construction is total over every accepted example', () => {
  for (const f of exampleFiles) {
    const src = readFileSync(join(examplesDir, f), 'utf8');
    let ast;
    try { ast = parse(src); } catch { continue; } // negative examples are allowed to fail
    const { errors } = checkProgram(ast);
    if (errors.length > 0) continue; // orbital_wrong_units is meant to fail
    const ir = buildEsir(ast, { source: f, checked: true });
    assert.equal(ir.esir, ESIR_VERSION);
    assert.equal(ir.module.transforms.length,
      ast.decls.filter((d) => d.kind === 'Fn' || d.kind === 'Task').length,
      `${f}: every function must appear as a transform`);
  }
});

// F6: construction is total on *kinds*, and it says so before it walks. A kind
// the effect table cannot classify is refused by name there, which is a stricter
// rule than the per-node walk it replaced: the walk only noticed a kind that
// reached a transform body, while the classification also covers a construct the
// grammar gains and no table records (so it cannot be filed as pure by
// omission).
test('esir: an unmapped statement kind throws instead of being dropped', () => {
  const ast = parse(`fn f(x: int) -> int { return x }`);
  checkProgram(ast);
  ast.decls[0].body.push({ kind: 'SomethingNew' });
  assert.throws(() => buildEsir(ast, { checked: true }),
    /unclassified statement kind 'SomethingNew'/);
});

test('esir: an unmapped expression kind throws too', () => {
  const ast = parse(`fn f(x: int) -> int { return x }`);
  checkProgram(ast);
  ast.decls[0].body[0].expr = { kind: 'QuantumLiteral' };
  assert.throws(() => buildEsir(ast, { checked: true }),
    /unclassified expression kind 'QuantumLiteral'/);
});

test('esir: a grammar kind the effect table does not know fails before any program is walked', () => {
  // The rule that makes "a new construct is effectful or explicitly pure" real:
  // the totality check runs over the grammar the IR is built for, so a kind added
  // to GRAMMAR_KINDS without a disposition is refused even by a program that
  // never uses it.
  assert.throws(() => assertEffectTotality({
    ...GRAMMAR_KINDS,
    statements: [...GRAMMAR_KINDS.statements, 'SpawnStmt'],
  }), /statement kind 'SpawnStmt' is in neither/);
});

test('esir: dependency edges follow the call graph', () => {
  const ir = esirOf(`
    fn a(x: int) -> int { return x + 1 }
    fn b(y: int) -> int { return a(y) }
    fn main { print b(1) }
  `);
  const edges = ir.dependencies.map((d) => `${d.from}->${d.to}`).sort();
  assert.deepEqual(edges, ['b->a', 'main->b']);
});

test('esir: effects are recorded per transform, not globally', () => {
  const ir = esirOf(`
    fn quiet(x: int) -> int { return x }
    fn loud(x: int) -> int { print x return x }
    fn main { print loud(quiet(1)) }
  `);
  const byName = Object.fromEntries(ir.module.transforms.map((t) => [t.name, t]));
  assert.deepEqual(byName.quiet.effects, []);
  assert.deepEqual(byName.loud.effects, ['print']);
  assert.deepEqual(byName.main.effects, ['print']);
});

test('esir F6: effect closure is transitive over the call graph', () => {
  const ir = esirOf(`
    capability net { connect(url) }
    service db requires [net] {
      fn get(k: int) -> int { return k * 2 }
    }
    fn inner(x: int) requires [net] -> int { print db.get(x) return x }
    fn outer(y: int) requires [net] -> int { return inner(y) }
    fn main { print 0 }
  `);
  const byName = Object.fromEntries(ir.module.transforms.map((t) => [t.name, t]));
  // Own-body facts stay own-body facts...
  assert.deepEqual(byName.outer.effects, []);
  assert.deepEqual(byName.outer.serviceCalls, []);
  // ...but the closure reaches what the callee reaches: a caller cannot hide
  // an effect behind a calm-looking call graph.
  assert.deepEqual(byName.outer.effectsClosure, ['print']);
  assert.deepEqual(byName.outer.serviceCallsClosure, ['db.get']);
  assert.deepEqual(byName.inner.effectsClosure, ['print']);
  assert.ok(ir.summary.transitiveEffectClosures >= 1,
    'summary counts transforms whose closure exceeds their own effects');
});

test('esir F6: replay in expression position is an effect', () => {
  const ir = esirOf(`
    store log chained { record boot = 1 }
    fn probe() -> int { let h = replay log return h }
    fn main { print probe() }
  `);
  const byName = Object.fromEntries(ir.module.transforms.map((t) => [t.name, t]));
  assert.ok(byName.probe.effects.includes('replay'),
    `expression-position replay must be recorded, got ${JSON.stringify(byName.probe.effects)}`);
  assert.ok(byName.main.effectsClosure.includes('replay'),
    'the closure carries replay to the caller');
});

test('esir: cfg and profile reads are attributed to the constraint', () => {
  const ir = esirOf(`
    space s { x: real in [0.0, 1.0] }
    profile p { bound: real = 0.5 }
    constraint c { cfg.x <= profile.bound }
    eigenstate { space s profile p subject to [c] minimize cfg.x as o mode all }
    fn main { print "m" }
  `);
  const c = ir.module.constraints[0];
  assert.deepEqual(c.cfgReads, ['x']);
  assert.deepEqual(c.profileReads, ['bound']);
  assert.equal(c.status, STATUS.RUNTIME_CHECKED);
});

test('esir: a budget is enforced at run time, not registered', () => {
  const ir = esirOf(`
    budget small = 5
    space s { x: int in [1, 2] }
    eigenstate { space s minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  assert.equal(ir.status['budget:small'], STATUS.RUNTIME_CHECKED);
  assert.ok(!ir.module.inert.some((i) => i.kind === 'budget'), 'a budget lowers to a counter');
  assert.deepEqual(ir.module.budgets, [{ name: 'small', limit: 5, status: STATUS.RUNTIME_CHECKED }]);
});

test('esir: inert declarations are registered, never claimed as checked', () => {
  const ir = esirOf(`
    capability net { connect(url) }
    space s { x: int in [1, 2] }
    eigenstate { space s minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  assert.equal(ir.status['capability:net'], STATUS.REGISTERED);
  const ob = ir.obligations.find((o) => o.kind === 'declared_semantics' && /net/.test(o.subject));
  assert.ok(ob, 'an unenforced declaration must produce a declared_semantics obligation');
  assert.equal(ob.status, STATUS.REGISTERED);
  assert.equal(ob.discharger, 'none');
  assert.match(ob.note, /not enforced/);
});

test('esir: a law is a named predicate the engines discharge, with a proof left open', () => {
  // `cfg.x <= 1` over int [1, 3] holds for some configurations and not others:
  // a genuine open proof. (`<= 2` would be *refuted* — 3 is in the box — and
  // the record would say so; tests/proofs.test.mjs covers that case.)
  const ir = esirOf(`
    law bounded { invariant { cfg.x <= 1 } }
    space s { x: int in [1, 3] }
    eigenstate { space s subject to [bounded] minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  assert.equal(ir.status['law:bounded'], STATUS.RUNTIME_CHECKED);
  assert.ok(!ir.module.inert.some((i) => i.kind === 'law'), 'a law is not inert: both engines evaluate it');
  assert.deepEqual(ir.module.laws.map((l) => l.name), ['bounded']);
  assert.deepEqual(ir.module.laws[0].namedBy, ['s']);
  // One shape for predicates: the law appears in module.constraints with its
  // origin recorded, which is why the native backend needs no law-specific path.
  const asPredicate = ir.module.constraints.find((c) => c.name === 'bounded');
  assert.equal(asPredicate.origin, 'law');
  const inv = ir.obligations.find((o) => o.kind === 'law_invariant');
  assert.equal(inv.discharger, 'both_engines');
  assert.equal(inv.status, STATUS.RUNTIME_CHECKED);
  const proof = ir.obligations.find((o) => o.kind === 'proof');
  assert.equal(proof.status, STATUS.REGISTERED);
  assert.equal(proof.discharger, 'none');
  assert.match(proof.note, /not proved: /);
  assert.deepEqual(ir.support.native.inert.includes('law'), false);
  assert.deepEqual(ir.support.native.lowered.includes('law'), true);
});

test('esir: search records strategy, guarantee and uncalibrated cost by default', () => {
  const ir = esirOf(`
    space s { x: int in [1, 3] }
    eigenstate { space s minimize cfg.x as work mode one }
    fn main { print "m" }
  `);
  const s = ir.module.searches[0];
  assert.equal(s.strategy, 'grid');
  assert.equal(s.guarantee, 'optimal_over_sampled_points');
  assert.equal(s.objectives[0].calibration, 'none');
  assert.equal(s.objectives[0].unit, 'uncalibrated');
  const ob = ir.obligations.find((o) => o.kind === 'optimality_scope');
  assert.ok(ob, 'the sampled-optimality boundary must be an obligation');
});

test('esir: a declared cost model is carried onto the objective', () => {
  const ir = esirOf(`
    space s { x: int in [1, 3] }
    cost work_model { unit: "iterations" calibration: "measured_on_x86_64" measured_on: "x86_64 test bench" method: "affine fit" samples: 12 uncertainty: 0.25 }
    eigenstate { space s cost work_model minimize cfg.x as work mode one }
    fn main { print "m" }
  `);
  const o = ir.module.searches[0].objectives[0];
  assert.equal(o.costModel, 'work_model');
  assert.equal(o.unit, 'iterations');
  assert.equal(o.calibration, 'measured_on_x86_64');
  assert.equal(o.measuredOn, 'x86_64 test bench');
  assert.equal(o.method, 'affine fit');
  assert.equal(o.samples, 12);
  assert.equal(o.uncertainty, 0.25);
  assert.deepEqual(ir.module.costModels[0], {
    name: 'work_model', unit: 'iterations', calibration: 'measured_on_x86_64',
    measuredOn: 'x86_64 test bench', method: 'affine fit', samples: 12, uncertainty: 0.25,
  });
  assert.equal(ir.status['cost:work_model'], STATUS.REGISTERED);
});

test('esir: purity obligation exists only for memoized transforms', () => {
  const ir = esirOf(`
    @derive Memo fn m(x: int) -> int { return x }
    fn plain(x: int) -> int { return x }
    fn main { print m(1) + plain(2) }
  `);
  const purity = ir.obligations.filter((o) => o.kind === 'purity').map((o) => o.subject);
  assert.deepEqual(purity, ['m']);
});

test('esir: serialisation is stable JSON with a summary', () => {
  const ir = esirOf(`
    space s { x: int in [1, 2] }
    eigenstate { space s minimize cfg.x as o mode one }
    fn main { print "m" }
  `, { source: 'inline' });
  const text = serializeEsir(ir);
  const back = JSON.parse(text);
  assert.equal(back.esir, ESIR_VERSION);
  assert.equal(back.source, 'inline');
  assert.equal(typeof back.summary.obligations, 'number');
  // keys are sorted in the status index so serialisation is deterministic
  assert.deepEqual(Object.keys(back.status), [...Object.keys(back.status)].sort());
  assert.match(describeEsir(ir), /ESIR v0\.2\.0/);
});

test('esir: the flagship example exposes its cost model and sampled guarantee', () => {
  const src = readFileSync(join(examplesDir, 'orbital_design.es'), 'utf8');
  const ir = esirOf(src, { source: 'orbital_design.es' });
  const s = ir.module.searches[0];
  assert.equal(s.objectives[0].costModel, 'work_model');
  // The flagship's work_model is calibrated against measured wall time
  // (provenance pinned in tests/cost_calibration.test.mjs).
  assert.equal(s.objectives[0].calibration, 'affine-held-out');
  assert.equal(s.objectives[0].samples, 297);
  assert.equal(s.guarantee, 'optimal_over_sampled_points');
  assert.equal(ir.status['cost:work_model'], STATUS.REGISTERED);
  // the propagator stack is memoized and purity-checked
  const memo = ir.module.transforms.filter((t) => t.memoized).map((t) => t.name).sort();
  assert.deepEqual(memo, ['analytic_state', 'energy_drift_relative', 'final_state',
    'kepler_solve', 'position_agreement_km', 'rk4_state']);
});

test('cost model: an undeclared model is refused, not ignored', () => {
  const ast = parse(`
    space s { x: int in [1, 2] }
    eigenstate { space s cost missing_model minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /unknown cost model 'missing_model'/.test(e)), errors.join(' | '));
});

test('cost model: empty unit or calibration is refused', () => {
  for (const bad of [
    'cost m { unit: "" calibration: "none" }',
    'cost m { unit: "counts" calibration: "" }',
  ]) {
    const ast = parse(`${bad}
      fn main { print "m" }`);
    const { errors } = checkProgram(ast);
    assert.ok(errors.length > 0, `expected a refusal for: ${bad}`);
    assert.ok(errors.some((e) => /cost model 'm'/.test(e)), errors.join(' | '));
  }
});

test('check CLI prints a status per declaration and marks inert ones registered', () => {
  const src = `
    capability net { connect(url) }
    space s { x: int in [1, 2] }
    eigenstate { space s minimize cfg.x as o mode one }
    fn main { print "m" }
  `;
  const { ast } = { ast: parse(src) };
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, []);
  const ir = buildEsir(ast, { checked: true });
  assert.equal(ir.status['capability:net'], 'registered');
  assert.equal(ir.status['space:s'], 'statically_checked');
  const text = describeEsir(ir);
  assert.match(text, /registered but unenforced: capability net/);
});

test('strategy: subsample records its budget and a weaker guarantee', () => {
  const ir = esirOf(`
    space s { x: int in [1, 40] }
    eigenstate { space s strategy subsample 7 minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  const s = ir.module.searches[0];
  assert.equal(s.strategy, 'subsample');
  assert.equal(s.sampleBudget, 7);
  assert.equal(s.guarantee, 'best_of_k_sampled_points');
  const ob = ir.obligations.find((o) => o.kind === 'optimality_scope');
  assert.match(ob.note, /best of 7 seeded points/);
  assert.doesNotMatch(ob.note, /optimal/);
});

test('strategy: subsampling is deterministic and picks k distinct points', () => {
  const { subsampleIndices } = solver;
  const a = subsampleIndices(1000, 16);
  assert.equal(a.length, 16, 'k distinct indices');
  assert.equal(new Set(a).size, 16, 'no duplicates');
  assert.deepEqual([...a].sort((x, y) => x - y), a, 'sorted, so draw order cannot leak');
  assert.deepEqual(a, subsampleIndices(1000, 16), 'same (total, k) gives the same sample');
  assert.notDeepEqual(a, subsampleIndices(1000, 15), 'a different k is a different sample');
  assert.ok(a.every((i) => i >= 0 && i < 1000));
  // k >= total degrades to the whole space rather than breaking
  assert.deepEqual(subsampleIndices(3, 10), [0, 1, 2]);
  assert.throws(() => subsampleIndices(10, 0), /positive integer/);
});

test('strategy: an unknown name is refused', () => {
  const ast = parse(`
    space s { x: int in [1, 2] }
    eigenstate { space s strategy gradient minimize cfg.x as o mode one }
    fn main { print "m" }
  `);
  const { errors } = checkProgram(ast);
  assert.ok(errors.some((e) => /unknown search strategy 'gradient'/.test(e)), errors.join(' | '));
});

test('strategy: subsample without a count, and grid with one, are both refused', () => {
  const cases = [
    ['strategy subsample', /needs a sample count/],
    ['strategy grid 10', /takes no sample count/],
    ['strategy subsample 0', /positive integer/],
    ['strategy subsample 1.5', /positive integer/],
  ];
  for (const [clause, re] of cases) {
    const ast = parse(`
      space s { x: int in [1, 2] }
      eigenstate { space s ${clause} minimize cfg.x as o mode one }
      fn main { print "m" }
    `);
    const { errors } = checkProgram(ast);
    assert.ok(errors.some((e) => re.test(e)), `${clause}: ${errors.join(' | ') || '(no error)'}`);
  }
});

test('esir: a service is a module entry with runtime-checked methods', () => {
  const ir = esirOf(`
    service db {
        get(k: int) -> int { return k * 2 }
    }
    fn main { print db.get(3) }
  `);
  assert.equal(ir.module.services.length, 1);
  const svc = ir.module.services[0];
  assert.equal(svc.name, 'db');
  assert.equal(svc.methods[0].name, 'get');
  assert.deepEqual(svc.methods[0].parameters.map((p) => p.name), ['k']);
  assert.equal(svc.methods[0].returns.base, 'int');
  assert.equal(ir.status['service:db'], STATUS.RUNTIME_CHECKED);
  // A service that requires nothing is ungated, and the IR says so rather than
  // leaving it to be inferred from silence.
  assert.deepEqual(svc.capabilities, []);
  const gating = ir.obligations.find((o) => o.kind === 'capability_gating');
  assert.ok(gating, 'service calls must carry a capability_gating obligation');
  assert.equal(gating.status, STATUS.REGISTERED);
  assert.equal(gating.discharger, 'none');
});

test('esir: a gated service discharges capability_gating through the checker', () => {
  const ir = esirOf(`
    capability net { connect(url) }
    service db requires [net] {
        get(k: int) -> int { return k * 2 }
    }
    fn call_it(k: int) requires [net] -> int { return db.get(k) }
    fn main { print call_it(3) }
  `);
  const svc = ir.module.services[0];
  assert.deepEqual(svc.capabilities, ['net']);
  const gating = ir.obligations.find((o) => o.kind === 'capability_gating');
  assert.equal(gating.status, STATUS.STATICALLY_CHECKED);
  assert.equal(gating.discharger, 'checker');
  assert.match(gating.note, /callers must hold \[net\]/);
  // The capability declaration itself stays registered: the *name* gates calls,
  // its grants are still unenforced, and the record distinguishes them.
  const cap = ir.module.inert.find((i) => i.kind === 'capability' && i.name === 'net');
  assert.ok(cap, 'the capability declaration must still be recorded');
  assert.equal(cap.status, STATUS.REGISTERED);
  assert.match(cap.note, /grants are recorded, not enforced/);
});

test('esir: a scope block is checked and narrows authority', () => {
  const ast = parse(`
    capability net { io }
    capability io { emit(x) }
    scope sandbox {
        capability io
        print "inside"
    }
    fn main { print "outside" }
  `);
  // A scope is checked, not refused: `sandbox` grants `io`, which is all its
  // body uses, so the declaration is accepted (the interpreter executes it,
  // src/program.mjs).
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, [], errors.join(' | '));

  // The IR carries the grant and says the body is statically checked: the
  // checker type-checked it with `held` narrowed to the grant, so the report
  // must not read as "parsed and ignored" (`registered`), which is what the
  // old refusal-shaped status would have meant.
  const ir = buildEsir(ast, { source: 'scope.es', checked: true });
  // F6: the body's effects are on the scope node. A scope has no transform to
  // hold them, so before this the IR said nothing at all about what the body
  // does — the sweep (bench/effects_sweep.mjs) found the gap.
  // The body is in the IR as statements, not only as a count (docs/ESIR-v0.2.md
  // §1.40): a backend emits from here, so a scope that says `statements: 1` and
  // carries nothing to emit would be the shape this repository keeps refusing.
  assert.deepEqual(ir.module.scopes, [
    {
      name: 'sandbox',
      capabilities: ['io'],
      statements: 1,
      body: [
        { k: 'print', e: { k: 'str', v: 'inside', t: { base: 'string' } }, t: { base: 'string' } },
      ],
      effects: ['print', 'scope'],
      effectsClosure: ['print', 'scope'],
      serviceCalls: [],
      serviceCallsClosure: [],
      status: STATUS.STATICALLY_CHECKED,
    },
  ]);
  assert.equal(ir.status['scope:sandbox'], STATUS.STATICALLY_CHECKED);
});
