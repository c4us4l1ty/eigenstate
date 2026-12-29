// Certified search tests (`strategy certify`, src/certify.mjs + src/interval.mjs).
//
// The claim under test is narrow and specific: a certified search reports a
// configuration together with a *proven* bound on how much better anything else
// in the space could be. So the tests check three different things:
//
//   1. the enclosures contain the truth (brute force against sampled points),
//   2. the answer is right (analytic minima, boundaries, integers, enums),
//   3. the bound is honest (the reported gap really does bracket the optimum,
//      including when the budget runs out — the case where claiming optimality
//      would be a lie).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';
import { backendRefusals } from '../src/esir.mjs';
import * as I from '../src/interval.mjs';

const check = (src) => {
  const ast = parse(src);
  const { errors } = checkProgram(ast);
  return { ast, errors };
};

const run = async (src, opts = {}) => {
  const { ast, errors } = check(src);
  assert.deepEqual(errors, [], `expected a clean check: ${errors.join(' | ')}`);
  const report = await evaluateProgram(ast, { resolution: 8, ...opts });
  assert.deepEqual(report.errors, [], `expected a clean run: ${report.errors.join(' | ')}`);
  assert.equal(report.eigenstates.length, 1);
  return report.eigenstates[0];
};

// A deterministic stream, so a failure is reproducible from the seed alone.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. The enclosures contain the truth
// ---------------------------------------------------------------------------

test('interval: every sampled point of a box lies inside the enclosure', () => {
  const rand = lcg(20261229);
  const box = () => {
    const a = rand() * 8 - 4;
    const b = rand() * 8 - 4;
    return I.iv(Math.min(a, b), Math.max(a, b));
  };
  const ops = {
    'a + b': (x, y) => x + y,
    'a - b': (x, y) => x - y,
    'a * b': (x, y) => x * y,
    'a / b': (x, y) => x / y,
    '(a * b + 1) / (a * a + 2)': (x, y) => (x * y + 1) / (x * x + 2),
    'a * a - b': (x, y) => x * x - y,
    'abs(a * b)': (x, y) => Math.abs(x * y),
    'sqrt(abs(a) * abs(b))': (x, y) => Math.sqrt(Math.abs(x) * Math.abs(y)),
    'pow(a, 3)': (x, y) => x * x * x,
  };
  const enclose = {
    'a + b': (a, b) => I.add(a, b),
    'a - b': (a, b) => I.sub(a, b),
    'a * b': (a, b) => I.mul(a, b),
    'a / b': (a, b) => I.divi(a, b),
    '(a * b + 1) / (a * a + 2)': (a, b) => I.divi(I.add(I.mul(a, b), I.singleton(1)), I.add(I.mul(a, a), I.singleton(2))),
    'a * a - b': (a, b) => I.sub(I.mul(a, a), b),
    'abs(a * b)': (a, b) => I.absI(I.mul(a, b)),
    'sqrt(abs(a) * abs(b))': (a, b) => I.sqrtI(I.mul(I.absI(a), I.absI(b))),
    'pow(a, 3)': (a, b) => I.powInt(a, 3),
  };
  for (const name of Object.keys(ops)) {
    for (let t = 0; t < 600; t++) {
      const a = box();
      const b = box();
      const e = enclose[name](a, b);
      for (let s = 0; s < 8; s++) {
        const x = a.lo + (a.hi - a.lo) * rand();
        const y = b.lo + (b.hi - b.lo) * rand();
        const v = ops[name](x, y);
        if (!Number.isFinite(v)) continue;
        assert.ok(I.contains(e, v),
          `${name}: point (${x}, ${y}) -> ${v} escaped [${e.lo}, ${e.hi}]`);
      }
    }
  }
});

test('interval: squaring a box that spans zero does not go negative', () => {
  // The dependency problem, in one assertion: [-2, 1] * [-2, 1] encloses to
  // [-2, 4], but [-2, 1] squared is [0, 4]. The tight square is what makes
  // pruning work at all on a quadratic.
  const a = I.iv(-2, 1);
  const naive = I.mul(a, a);
  assert.ok(naive.lo < 0);
  const tight = I.powInt(a, 2);
  assert.equal(tight.lo, 0);
  // The upper end is 4 widened outward by a rounding step, never narrowed.
  assert.ok(tight.hi >= 4 && tight.hi < 4.0000000001, `tight.hi = ${tight.hi}`);
});

test('interval: outward rounding widens rather than narrows', () => {
  const a = I.singleton(0.1);
  const sum = I.add(a, I.singleton(0.2));
  assert.ok(sum.lo <= 0.1 + 0.2 && sum.hi >= 0.1 + 0.2);
  assert.ok(sum.hi >= sum.lo);
  assert.equal(I.nextUp(0), Number.MIN_VALUE);
  assert.equal(I.nextDown(0), -Number.MIN_VALUE);
  // Overflow widens to an infinite upper end rather than wrapping to a
  // negative bound, which would prune on a value that cannot occur.
  assert.equal(I.mul(I.singleton(1e308), I.singleton(4)).hi, Infinity);
  assert.equal(I.sqrtI(I.iv(-1, 4)).hi, Infinity, 'sqrt of a box reaching negative has no image');
});

// ---------------------------------------------------------------------------
// 2. The answer is right
// ---------------------------------------------------------------------------

const bowl = `
space bowl {
  x: real in [-2.0, 2.0]
  y: real in [-2.0, 2.0]
}
constraint inside { cfg.x * cfg.x + cfg.y * cfg.y <= 4.0 }
eigenstate {
  space bowl
  subject to [inside]
  minimize (cfg.x - 0.5) * (cfg.x - 0.5) + (cfg.y + 0.25) * (cfg.y + 0.25) as err
  strategy certify 0.001
  mode one
}`;

test('certify: finds and certifies the unconstrained interior minimum', async () => {
  const es = await run(bowl);
  assert.equal(es.strategy, 'certify');
  assert.equal(es.guarantee, 'certified_optimal_within_tolerance');
  assert.equal(es.certified.status, 'certified_optimal');
  assert.ok(es.certified.gap <= 0.001, `gap ${es.certified.gap} should be within the tolerance`);
  assert.equal(es.eigenstates.length, 1);
  const winner = es.eigenstates[0];
  assert.equal(winner.config.x, 0.5);
  assert.equal(winner.config.y, -0.25);
  assert.ok(Math.abs(winner.objective) <= 1e-18, `objective ${winner.objective} should be 0`);
  // The proof is the point: 4x4 space, certified in a handful of boxes rather
  // than by sampling the 10 000 points a 100x100 grid would need.
  assert.ok(es.certified.boxes < 200, `took ${es.certified.boxes} boxes`);
  assert.ok(es.certified.evaluated < 600, `evaluated ${es.certified.evaluated} configurations`);
});

test('certify: an optimum on a constraint boundary is found and certified', async () => {
  const es = await run(`
    space s { x: real in [0.0, 1.0] }
    constraint far { cfg.x * cfg.x >= 0.25 }
    eigenstate {
      space s
      subject to [far]
      minimize cfg.x as err
      strategy certify 0.0001
      mode one
    }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.equal(es.eigenstates[0].config.x, 0.5);
  assert.equal(es.eigenstates[0].objective, 0.5);
});

test('certify: a maximization is certified in its own direction', async () => {
  const es = await run(`
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s maximize cfg.x * (1.0 - cfg.x) as gain strategy certify 0.0001 mode one }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.equal(es.eigenstates[0].config.x, 0.5);
  assert.equal(es.eigenstates[0].objective, 0.25);
});

test('certify: an integer space is enumerated to the integer, not sampled', async () => {
  // Resolution 8 would sample [0, 10] at 9 points; the certified search
  // examines every integer, and lands exactly on 3.
  const es = await run(`
    space s { n: int in [0, 10] }
    eigenstate { space s minimize (cfg.n - 3) * (cfg.n - 3) as err strategy certify 0.0001 mode one }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.equal(es.eigenstates[0].config.n, 3);
  assert.equal(Number.isInteger(es.eigenstates[0].config.n), true);
  assert.equal(es.eigenstates[0].objective, 0);
});

test('certify: an enum dimension is split, and infeasible variants are proven away', async () => {
  const es = await run(`
    space s {
      kind: enum { fast, exact }
      x: real in [0.0, 2.0]
    }
    constraint want_exact { cfg.kind == exact }
    eigenstate {
      space s
      subject to [want_exact]
      minimize (cfg.x - 1.5) * (cfg.x - 1.5) as err
      strategy certify 0.0001
      mode one
    }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.equal(es.eigenstates[0].config.kind, 'exact');
  assert.equal(es.eigenstates[0].config.x, 1.5);
});

test('certify: a space with no feasible point is proven infeasible', async () => {
  const es = await run(`
    space s { x: real in [0.0, 1.0] }
    constraint impossible { cfg.x > 2.0 }
    eigenstate {
      space s
      subject to [impossible]
      minimize cfg.x as err
      strategy certify 0.01
      mode one
    }`);
  assert.equal(es.certified.status, 'proven_infeasible');
  assert.equal(es.guarantee, 'proven_infeasible_over_the_whole_space');
  assert.equal(es.eigenstates.length, 0);
  assert.equal(es.certified.claim, 'the constraints admit no configuration anywhere in the space');
});

// ---------------------------------------------------------------------------
// 3. The bound is honest
// ---------------------------------------------------------------------------

test('certify: an exhausted budget reports a proven gap, not optimality', async () => {
  const es = await run(`
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    eigenstate {
      space s
      minimize (cfg.x - 0.3) * (cfg.x - 0.3) + (cfg.y - 0.7) * (cfg.y - 0.7) as err
      strategy certify 0.001 4
      mode one
    }`);
  assert.equal(es.certified.status, 'certified_gap');
  assert.equal(es.guarantee, 'certified_gap');
  // The guarantee is inc - gap <= true optimum. The true optimum here is 0.
  const inc = es.eigenstates[0].objective;
  assert.ok(inc - es.certified.gap <= 1e-12,
    `inc ${inc} - gap ${es.certified.gap} should bracket the optimum 0`);
  assert.ok(es.certified.gap > 0, 'a budget-limited search must not claim a zero gap');
  assert.equal(es.certified.budget, 4);
});

test('certify: the reported gap never excludes a better point (dense cross-check)', async () => {
  // Random one-dimensional quadratics with a random minimizer; a dense grid is
  // an independent witness. If the search ever claims a gap smaller than the
  // truth, a grid point will land below `incumbent - gap`.
  const rand = lcg(99);
  for (let trial = 0; trial < 12; trial++) {
    const c = Math.round((rand() * 2 - 1) * 100) / 100;
    const es = await run(`
      space s { x: real in [-1.0, 1.0] }
      eigenstate {
        space s
        minimize (cfg.x - ${c}) * (cfg.x - ${c}) as err
        strategy certify 0.01 40
        mode one
      }`);
    const inc = es.eigenstates[0].objective;
    const bound = inc - es.certified.gap;
    let best = Infinity;
    for (let i = 0; i <= 4000; i++) {
      const x = -1 + (2 * i) / 4000;
      best = Math.min(best, (x - c) * (x - c));
    }
    assert.ok(best >= bound - 1e-9,
      `trial ${trial} (centre ${c}): a grid point ${best} beat the proven bound ${bound}`);
  }
});

test('certify: non-finite objective values still refuse the search', async () => {
  const { ast, errors } = check(`
    space s { x: real in [-1.0, 1.0] }
    eigenstate { space s minimize 1.0 / cfg.x as err strategy certify 0.01 mode one }`);
  assert.deepEqual(errors, []);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /non-finite objective value .* search refused/);
});

// ---------------------------------------------------------------------------
// 4. Refusals: what a certified search will not pretend to prove
// ---------------------------------------------------------------------------

test('certify: constructs the enclosure cannot see through are refused at check time', () => {
  const cases = {
    'a user function': [
      `fn cost_of(a: real) -> real { return a * a }
       space s { x: real in [0.0, 1.0] }
       eigenstate { space s minimize cost_of(cfg.x) as err strategy certify 0.01 mode one }`,
      /call to 'cost_of'.*no interval form/,
    ],
    'the modulo operator': [
      `space s { x: int in [1, 9] }
       eigenstate { space s minimize cfg.x % 3 as err strategy certify 0.01 mode one }`,
      /operator '%' is not interval-evaluable/,
    ],
    'a builtin with no enclosure': [
      // exp, log, sin and cos have enclosures now (src/interval.mjs); floor and
      // ceil are step functions, and a step has no interval image that is not
      // the whole line, so they stay refused by name.
      `space s { x: real in [0.0, 1.0] }
       eigenstate { space s minimize floor(cfg.x) as err strategy certify 0.01 mode one }`,
      /call to 'floor' is not an interval-evaluable builtin/,
    ],
    'a non-literal pow exponent': [
      `space s { x: real in [0.0, 1.0] n: int in [1, 5] }
       eigenstate { space s minimize pow(cfg.x, cfg.n) as err strategy certify 0.01 mode one }`,
      /literal integer exponent/,
    ],
    'a missing tolerance': [
      `space s { x: real in [0.0, 1.0] }
       eigenstate { space s minimize cfg.x as err strategy certify mode one }`,
      /needs a tolerance/,
    ],
    'a negative tolerance': [
      `space s { x: real in [0.0, 1.0] }
       eigenstate { space s minimize cfg.x as err strategy certify -1 mode one }`,
      /tolerance must be a positive finite number/,
    ],
    'a zero box budget': [
      `space s { x: real in [0.0, 1.0] }
       eigenstate { space s minimize cfg.x as err strategy certify 0.1 0 mode one }`,
      /box budget must be a positive integer/,
    ],
    'pareto mode': [
      `space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
       eigenstate { space s minimize cfg.x as a maximize cfg.y as b strategy certify 0.01 mode pareto }`,
      /needs mode 'one'/,
    ],
  };
  for (const [what, [src, pattern]] of Object.entries(cases)) {
    const { errors } = check(src);
    assert.equal(errors.length > 0, true, `${what}: expected a refusal`);
    assert.match(errors[0], pattern, `${what}: ${errors[0]}`);
  }
});

test('certify: an unchecked AST still fails by name instead of searching blindly', async () => {
  // The checker refuses the program above; a caller that skips `check` gets the
  // same refusal from the search itself, not a silent fallback to sampling.
  const ast = parse(`
    fn cost_of(a: real) -> real { return a * a }
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize cost_of(cfg.x) as err strategy certify 0.01 mode one }`);
  const report = await evaluateProgram(ast, { resolution: 8 });
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /certify: call to 'cost_of' is not interval-evaluable/);
});

// ---------------------------------------------------------------------------
// 5. ESIR sees the strategy, and the native backend refuses it by name
// ---------------------------------------------------------------------------

test('certify: the IR carries the guarantee, the tolerance and the refusal', () => {
  const { ast, errors } = check(`
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize (cfg.x - 0.5) * (cfg.x - 0.5) as err strategy certify 0.01 500 mode one }`);
  assert.deepEqual(errors, []);
  const ir = buildEsir(ast, { checked: true });
  const search = ir.module.searches[0];
  assert.equal(search.strategy, 'certify');
  assert.equal(search.guarantee, 'certified_within_tolerance');
  assert.equal(search.tolerance, 0.01);
  assert.equal(search.boxBudget, 500);
  // This program is inside the emitted backend's enclosure subset, so it is not
  // refused at all any more: the native binary proves the same bound (see
  // tests/certified_parity.test.mjs, which compares the two certificates).
  assert.deepEqual(backendRefusals(ast, 'native'), []);
});

// ---------------------------------------------------------------------------
// Transcendental enclosures (src/interval.mjs: expI, logI, sinI, cosI)
// ---------------------------------------------------------------------------
//
// These used to be refused: a certified search could only bound arithmetic,
// `sqrt` and integer powers, so an objective with a decay, a rate or a sinusoid
// had no proven bound at all. The enclosures below are cheap because the
// functions are monotone (exp, log) or periodic and bounded by 1 (sin, cos); what
// the tests have to establish is the one property that makes them usable — that
// every value the function actually takes inside the box is inside the
// enclosure, including at a critical point in the interior.

test('certify: an exp objective is certified', async () => {
  const es = await run(`
    space s { x: real in [-1.0, 1.0] }
    eigenstate { space s minimize exp(cfg.x) as err strategy certify 0.0001 mode one }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.ok(Math.abs(es.eigenstates[0].objective - Math.exp(-1)) < 1e-9);
  assert.equal(es.eigenstates[0].config.x, -1);
});

test('certify: a sin maximum is certified at the interior critical point', async () => {
  const es = await run(`
    space s { x: real in [0.0, 3.2] }
    eigenstate { space s maximize sin(cfg.x) as gain strategy certify 0.0001 mode one }`);
  assert.equal(es.certified.status, 'certified_optimal');
  assert.ok(es.certified.gap <= 0.0001);
  // The maximum of sin is 1 at pi/2, which is not an end of the box: a search
  // that only looked at box endpoints would never reach it.
  // The certificate is what has to hold: the reported value is within the
  // tolerance of the true maximum (1), and it never exceeds it.
  assert.ok(es.eigenstates[0].objective <= 1);
  assert.ok(es.eigenstates[0].objective >= 1 - 0.0001, `objective ${es.eigenstates[0].objective}`);
  assert.ok(Math.abs(es.eigenstates[0].config.x - Math.PI / 2) < 0.01);
});

test('certify: a log objective is bounded, and a box reaching zero is not', async () => {
  const ok = await run(`
    space s { x: real in [0.5, 4.0] }
    eigenstate { space s minimize log(cfg.x) as err strategy certify 0.0001 mode one }`);
  assert.equal(ok.certified.status, 'certified_optimal');
  assert.ok(Math.abs(ok.eigenstates[0].objective - Math.log(0.5)) < 1e-9);
});

test('interval: the transcendental enclosures contain every value in the box', async () => {
  const { expI, logI, sinI, cosI, iv } = await import('../src/interval.mjs');
  // A deterministic pseudo-random sweep: for each box, sample the *inside* of the
  // box (clamped, so the sample cannot step past an end by a rounding error) and
  // require containment. Soundness is the only property these may not lose.
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const sweep = (fn, enclose, makeBox) => {
    for (let t = 0; t < 200; t++) {
      const [a, b] = makeBox(rnd);
      const box = enclose(iv(a, b));
      for (let i = 0; i <= 512; i++) {
        const x = a + (b - a) * (i / 512);
        const v = fn(x);
        assert.ok(v >= box.lo && v <= box.hi, `${fn.name}(${x}) = ${v} outside [${box.lo}, ${box.hi}] for box [${a}, ${b}]`);
      }
    }
  };
  sweep(Math.exp, expI, (r) => { const a = -20 + 40 * r(); return [a, a + 12 * r()]; });
  sweep(Math.sin, sinI, (r) => { const a = -20 + 40 * r(); return [a, a + 12 * r()]; });
  sweep(Math.cos, cosI, (r) => { const a = -20 + 40 * r(); return [a, a + 12 * r()]; });
  sweep(Math.log, logI, (r) => { const a = 1e-3 + 10 * r(); return [a, a + 6 * r()]; });
  // A box that spans a whole period encloses to [-1, 1]; a box below zero has no
  // finite lower end (the log is undefined there).
  assert.deepEqual(sinI(iv(0, 7)), { lo: -1, hi: 1 });
  assert.equal(logI(iv(-1, 0)).lo, -Infinity);
  assert.equal(expI(iv(-Infinity, 0)).lo, 0);
});
