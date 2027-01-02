// One answer to "which predicates have an inverse rule".
//
// Two encoders decide it: `src/hc4.mjs` (`encodeAstPredicate`, the interpreter's,
// over the parser AST) and `src/codegen/hc4-ir.mjs` (`encodeHc4IrPredicate`, the
// compiled backends', over the checked IR). They were written separately, and
// the *consequences* of disagreement are asymmetric and silent: a predicate the
// interpreter inverts and a backend does not is a box narrowed by one engine and
// split by the other, which is a different certificate under the same name —
// §1.43's whole subject — while a predicate the backend inverts and the
// interpreter does not is the same divergence in the other direction.
//
// So this file checks the two encoders *against each other*, not against a
// golden: same null-ness, and the same node table when both accept. The corpus
// sweep runs every constraint in `examples/`; the generated sweep runs the
// arithmetic subset plus the operators that must be rejected, at random shapes,
// because the subset is a rule about *composition* and a hand-written list would
// only test the cases its author thought of.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { encodeAstPredicate } from '../src/hc4.mjs';
import { encodeHc4IrPredicate } from '../src/codegen/hc4-ir.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

// A space every predicate below is written against: two reals, one integer.
const SPACE = 'space probe { x: real in [0.0, 1.0]  y: real in [0.0, 2.0]  n: int in [0, 8] }';
const DIMS = [{ name: 'x' }, { name: 'y' }, { name: 'n' }];
const DIM_INDEX = new Map(DIMS.map((d, i) => [d.name, i]));

/**
 * Both encodings of one predicate body, from one parsed+checked program.
 *
 * `profileValues` is the fold §1.50 added: a profile field is a compile-time
 * constant, so both encoders are handed its value and both must see a number.
 */
function encodeBoth(body, profileValues = null) {
  const prelude = profileValues ? 'profile p { alpha: real = 0.5  k: int = 3 }\n' : '';
  const clause = profileValues ? ' profile p' : '';
  const src = `${prelude}${SPACE}\nconstraint probe { ${body} }\neigenstate { space probe${clause} minimize cfg.x as err strategy grid mode one }`;
  const ast = parse(src);
  checkProgram(ast);
  const constraint = ast.decls.find((d) => d.kind === 'Constraint');
  const fromAst = encodeAstPredicate(constraint.body[0], DIMS, profileValues);
  const ir = buildEsir(ast);
  const irPred = ir.module.constraints.find((c) => c.name === 'probe')?.predicates?.[0] ?? null;
  const fromIr = irPred ? encodeHc4IrPredicate(irPred, DIM_INDEX, profileValues) : null;
  return { fromAst, fromIr, body };
}

test('hc4 encoders: the interpreter and the compiled backends accept the same predicates', async (t) => {
  const FAMILY = [
    // the arithmetic subset, by composition
    'cfg.x <= 1.0', 'cfg.x >= cfg.y', 'cfg.n == 3', 'cfg.n != 4',
    'cfg.x + cfg.y < 2.0', 'cfg.x - 0.5 > 0.0', 'cfg.x * cfg.y <= 0.5',
    'cfg.x / cfg.y >= 0.25', '-cfg.x <= 0.0', '-(cfg.x - cfg.y) >= 0.0',
    'cfg.x * cfg.x <= 0.5', '(cfg.x + cfg.y) * (cfg.x + cfg.y) >= 0.1',
    'PI * cfg.x >= 0.5', 'cfg.x <= PI', 'cfg.x * 0.5 <= cfg.y',
    '2.0 * cfg.x * cfg.y - cfg.n <= 1.0',
    // and the ones that must be rejected by both
    'sin(cfg.x) >= 0.5', 'cos(cfg.x) <= 0.5', 'abs(cfg.x - 0.5) <= 0.25',
    'sqrt(cfg.x) >= 0.5', 'cfg.x * cfg.x * cfg.x <= 0.5', 'min(cfg.x, cfg.y) >= 0.1',
    'max(cfg.x, cfg.y) <= 1.9', 'pow(cfg.x, 2) <= 0.5', 'cfg.x > 0.0 && cfg.y > 0.0',
    'cfg.x > 0.0 || cfg.y > 0.0', '!(cfg.x > 0.5)',
  ];
  let accepted = 0;
  let rejected = 0;
  for (const body of FAMILY) {
    const { fromAst, fromIr } = encodeBoth(body);
    assert.equal(fromAst === null, fromIr === null,
      `the encoders disagree about '${body}': interpreter ${fromAst ? 'accepts' : 'rejects'}, backends ${fromIr ? 'accept' : 'reject'}`);
    if (fromAst) {
      accepted += 1;
      // Same table, node for node: the two flattens are meant to be the same
      // program written twice, and this is what makes that checkable.
      assert.deepEqual(fromIr.nodes, fromAst.nodes, `the node tables differ for '${body}'`);
      assert.equal(fromIr.op, fromAst.op);
      assert.equal(fromIr.lhs, fromAst.lhs);
      assert.equal(fromIr.rhs, fromAst.rhs);
    } else {
      rejected += 1;
    }
  }
  t.diagnostic(`predicate family: ${accepted} accepted by both encoders, ${rejected} rejected by both`);
  assert.ok(accepted >= 16 && rejected >= 8, 'the family must exercise both answers');
});

test('hc4 encoders: a profile read is the constant it holds, in both encoders', async (t) => {
  const values = new Map([['alpha', 0.5], ['k', 3]]);
  // Each pair is the same predicate twice: through the profile, and with the
  // literal a reader would have written (docs/ESIR-v0.2.md §1.50). Both
  // encoders must accept both spellings and produce the *same* node table —
  // otherwise the record's method list would depend on how the constant was
  // spelled, which is exactly the divergence the field is meant to expose.
  const PAIRS = [
    ['profile.alpha * (cfg.x + cfg.y) >= 0.6', '0.5 * (cfg.x + cfg.y) >= 0.6'],
    ['cfg.x / profile.alpha <= 1.0', 'cfg.x / 0.5 <= 1.0'],
    ['cfg.n == profile.k', 'cfg.n == 3'],
    ['-(profile.alpha - cfg.x) <= 0.25', '-(0.5 - cfg.x) <= 0.25'],
  ];
  for (const [viaProfile, viaLiteral] of PAIRS) {
    const a = encodeBoth(viaProfile, values);
    const b = encodeBoth(viaLiteral);
    assert.equal(a.fromAst === null, a.fromIr === null, `the encoders disagree about '${viaProfile}'`);
    assert.ok(a.fromAst, `the encoder rejected '${viaProfile}'`);
    assert.deepEqual(a.fromIr.nodes, a.fromAst.nodes, `the node tables differ for '${viaProfile}'`);
    assert.deepEqual(a.fromAst.nodes, b.fromAst.nodes,
      `'${viaProfile}' and '${viaLiteral}' encode to different trees`);
  }
  // And a profile field with no value in hand is still rejected by both, so a
  // caller that forgets the fold gets a refusal rather than a wrong number.
  const unbound = encodeBoth('profile.alpha * cfg.x >= 0.6');
  assert.equal(unbound.fromAst, null);
  assert.equal(unbound.fromIr, null);
  t.diagnostic(`profile fold: ${PAIRS.length} pairs identical, unbound profile refused by both`);
});

test('hc4 encoders: a generated sweep over the arithmetic subset and its edges', async (t) => {
  // Deterministic linear congruential generator: a sweep that cannot be
  // reproduced is a sweep nobody can check.
  let seed = 0x5eed;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const LEAF = ['cfg.x', 'cfg.y', 'cfg.n', '0.0', '0.5', '1.0', '2.5', 'PI'];
  const OP = [' + ', ' - ', ' * ', ' / '];
  const REL = ['<=', '>=', '<', '>', '==', '!='];
  const genExpr = (depth) => {
    if (depth <= 0) return pick(LEAF);
    const r = rnd();
    if (r < 0.1) return `-${genExpr(depth - 1)}`;
    if (r < 0.18) {
      const fn = pick(['sin', 'abs', 'sqrt']);
      return `${fn}(${genExpr(depth - 1)})`;
    }
    if (r < 0.24) return `min(${genExpr(depth - 1)}, ${genExpr(depth - 1)})`;
    const wrap = (e) => `(${e})`;
    return `${wrap(genExpr(depth - 1))}${pick(OP)}${wrap(genExpr(depth - 1))}`;
  };
  let agree = 0;
  let both = 0;
  for (let i = 0; i < 60; i += 1) {
    const body = `${genExpr(1 + (i % 3))} ${pick(REL)} ${genExpr(1 + (i % 2))}`;
    const { fromAst, fromIr } = encodeBoth(body);
    assert.equal(fromAst === null, fromIr === null,
      `the encoders disagree about '${body}'`);
    if (fromAst) {
      both += 1;
      assert.deepEqual(fromIr.nodes, fromAst.nodes, `the node tables differ for '${body}'`);
    }
    agree += 1;
  }
  t.diagnostic(`generated sweep: ${agree} predicates, ${both} accepted by both, 0 disagreements`);
});

test('hc4 encoders: every constraint in examples/ encodes the same way in both', async (t) => {
  const files = readdirSync(join(ROOT, 'examples')).filter((f) => f.endsWith('.es'));
  let constraints = 0;
  let predicates = 0;
  for (const file of files) {
    const src = readFileSync(join(ROOT, 'examples', file), 'utf8');
    let ast;
    try { ast = parse(src); checkProgram(ast); } catch { continue; }
    const dimsBySpace = new Map();
    for (const d of ast.decls) {
      if (d.kind === 'Space') dimsBySpace.set(d.name, d.dims);
    }
    const ir = buildEsir(ast);
    for (const d of ast.decls) {
      if (d.kind !== 'Constraint') continue;
      constraints += 1;
      // A constraint is written against `cfg` only, so every space it is used
      // in must encode its lines the same way; here the encoding is checked
      // against *any* space that carries all its fields.
      const names = new Set();
      const walk = (n) => {
        if (!n || typeof n !== 'object') return;
        if (n.kind === 'Field' && n.object?.kind === 'Ident' && n.object.name === 'cfg') names.add(n.field);
        for (const v of Object.values(n)) walk(v);
      };
      walk(d.body);
      const space = [...dimsBySpace.values()].find((ds) => [...names].every((n) => ds.some((x) => x.name === n)));
      if (!space) continue;
      const dimIndex = new Map(space.map((x, i) => [x.name, i]));
      // the same predicates as the compiled path sees them
      const irConstraint = ir.module.constraints.find((x) => x.name === d.name)?.predicates ?? [];
      d.body.forEach((line, k) => {
        predicates += 1;
        const fromAst = encodeAstPredicate(line, space);
        const irPred = irConstraint[k] ?? null;
        const fromIr = irPred ? encodeHc4IrPredicate(irPred, dimIndex) : null;
        assert.equal(fromAst === null, fromIr === null,
          `${file}: constraint '${d.name}' line ${k + 1} encodes differently in the two encoders`);
        if (fromAst) assert.deepEqual(fromIr.nodes, fromAst.nodes, `${file}: '${d.name}' line ${k + 1} node tables differ`);
      });
    }
  }
  t.diagnostic(`corpus sweep: ${constraints} constraints, ${predicates} predicates, 0 disagreements`);
});
