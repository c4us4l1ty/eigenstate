// ESIR expression layer tests (docs/ESIR-v0.2.md §1.12).
//
// ESIR v0.2 gate 1's exit condition is "the Rust backend consumes ESIR
// nodes, not AST nodes, with byte-identical output to today on the existing
// suite". Until the expression layer existed that was half-true: structure and
// metadata came from the IR, expression bodies from the annotated AST. These
// tests are what make the difference checkable rather than asserted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { makeLowering, typeToEsir } from '../src/esir-expr.mjs';
import { compileRust } from '../src/codegen/rust.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOWERING_PROGRAMS = [
  ['examples', 'orbital_design.es'],
  ['examples', 'design_space.es'],
  ['examples', 'pareto_thermal.es'],
  ['tests/fixtures', 'cost_and_strategy.es'],
  ['tests/fixtures', 'capability_gate.es'],
];

function checkedAst(rel, file) {
  const src = readFileSync(join(ROOT, rel, file), 'utf8');
  const ast = parse(src);
  const { errors } = checkProgram(ast);
  assert.deepEqual(errors, [], `${file} must check`);
  return ast;
}

test('IR: the backend compiles from the IR alone', () => {
  // The strong form of the claim. Build the IR, then hand `compileRust` an AST
  // with no declarations at all: if any part of codegen still reached into the
  // AST, the bytes would change or it would throw. This is the check that was
  // impossible before the expression layer existed.
  for (const [dir, file] of LOWERING_PROGRAMS) {
    const ast = checkedAst(dir, file);
    const ir = buildEsir(ast, { checked: true });
    const fromAst = compileRust(ast, { source: file, resolution: 16 });
    const stripped = { kind: 'Program', decls: [] };
    const fromIr = compileRust(stripped, { ir, source: file, resolution: 16 });
    assert.equal(fromIr, fromAst, `${file}: compiling from the IR must emit the same bytes`);
    assert.ok(fromIr.length > 0);
  }
});

test('IR: every construct the language has lowers (totality, ESIR v0.2 totality)', () => {
  // A program that exercises the whole expression and statement surface,
  // including constructs the native backend refuses: ESIR describes the
  // language, not one backend's subset, so those must lower too.
  const src = `
    record Point { x: int, y: real }
    space s {
      kind: enum { fast, exact }
      n: int in [1, 12]
    }
    constraint wide { cfg.n >= 2 && cfg.kind == fast }
    fn work(a: int, b: real, flag: bool, p: Point) -> real {
      let total: real = 0.0
      let text: string = "seed"
      for i in 0..a {
        if flag && i % 2 == 0 {
          total = total + b * (i * 1.0)
        } else {
          total = total - 1.0
        }
        while i < 0 { total = total + 0.5 }
      }
      let squares = pow(b, 2) + sqrt(abs(b)) + floor(b) + ceil(b) + round(b)
      let bounds = min(b, 1.0) + max(b, 2.0) + sin(b) + cos(b) + exp(b) + log(b)
      let enum_value = fast
      let pi = PI
      let rec = Point { x: a, y: b }
      let from_record = rec.x + rec.y
      let promoted = (a * 1.0) + b
      let cmp = (a == 1) || (a != 2) || !flag || -a < 0
      let combined = total + squares + bounds + from_record + promoted + len(text)
      return total
    }
    eigenstate {
      space s
      subject to [wide]
      minimize work(cfg.n, cfg.n * 1.0, true, Point { x: 1, y: 2.0 })
      mode one
      limit 2
      evidence full
    }
    fn main { print work(3, 1.5, true, Point { x: 1, y: 2.0 }) }
  `;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const lower = makeLowering();
  // Lowering each piece directly, so a refusal names the construct rather than
  // failing somewhere downstream with a shape mismatch.
  for (const decl of ast.decls) {
    if (decl.kind === 'Fn' || decl.kind === 'Task') assert.doesNotThrow(() => lower.block(decl.body));
    if (decl.kind === 'Constraint') assert.doesNotThrow(() => lower.exprs(decl.body));
    if (decl.kind === 'Eigenstate') {
      for (const o of decl.objectives || []) assert.doesNotThrow(() => lower.expr(o.expr));
    }
  }
  const ir = buildEsir(ast, { checked: true });
  assert.ok(ir.module.transforms.find((t) => t.name === 'work').body.length > 0);
  assert.ok(ir.module.constraints[0].predicates.length > 0);
  assert.ok(ir.module.searches[0].objectives[0].expr, 'the objective is lowered into the IR');
});

test('IR: the language kinds that only the interpreter runs still lower', () => {
  // observe/fit have no backend lowering, but ESIR must be able to describe
  // them (a backend decision is not a language decision). A service call was in
  // this list too until docs/ESIR-v0.2.md §1.39: it lowers to `svcmethod` and
  // both backends now emit it, so the method call is the *positive* half here.
  const ast = parse(`
    service db { get(k: int) -> int { return k } }
    fn main {
      let v = db.get(2)
      admit fact = 1 + 1
      observe run1: sample = v
      print v
    }
  `);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  const body = ir.module.transforms[0].body;
  const kinds = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (typeof n.k === 'string') kinds.add(n.k);
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(body);
  assert.ok(kinds.has('svcmethod'), `service call must lower to svcmethod, saw ${[...kinds].join(', ')}`);
  assert.ok(kinds.has('admit') || kinds.has('observe') || kinds.has('print'));

  // And the backend still refuses the program by name, from the IR's own table —
  // by the statement it cannot lower, not by the service: the service is tasked
  // out of the way, and `observe` is what is left (§1.39 lowered the former).
  assert.throws(() => compileRust(ast, { ir, source: 'svc' }),
    /does not yet lower: .*observe/);
  // Take the `observe` away and the same method call is emitted by both
  // backends: the IR node above is not a description of something neither
  // engine runs. The emission itself is tests/service_lowering.test.mjs.
  const plain = parse(`service db { get(k: int) -> int { return k } }\nfn main { print db.get(2) }`);
  assert.deepEqual(checkProgram(plain).errors, []);
  const plainIr = buildEsir(plain, { checked: true });
  assert.doesNotThrow(() => compileRust(plain, { ir: plainIr, source: 'svc' }));
});

test('IR: nodes are plain data, not AST nodes', () => {
  // Two properties that matter beyond tidiness: the IR must survive
  // JSON.stringify (it is what `eigenstate esir --json` prints) and it must not
  // alias anything the parser or checker annotates, or a later annotation would
  // silently mutate a "finished" IR.
  const ast = checkedAst('examples', 'orbital_design.es');
  const ir = buildEsir(ast, { checked: true });
  const body = ir.module.transforms.find((t) => t.name === 'rk4_state').body;
  assert.deepEqual(JSON.parse(JSON.stringify(body)), body, 'the IR body round-trips through JSON');
  assert.ok(!('_type' in body[0]), 'no checker annotations leak into the IR');
  const kinds = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (typeof n.k === 'string') {
      kinds.add(n.k);
      assert.ok(!('kind' in n), `IR node ${n.k} must not carry the AST 'kind' field`);
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(body);
  assert.ok(kinds.size > 2, `expected a real expression tree, saw ${[...kinds].join(', ')}`);
});

test('IR: an unlifted construct throws by name rather than being guessed', () => {
  const lower = makeLowering();
  assert.throws(() => lower.expr({ kind: 'Mystery' }), /IR: cannot lower expression kind 'Mystery'/);
  assert.throws(() => lower.stmt({ kind: 'Mystery' }), /IR: cannot lower statement kind 'Mystery'/);
  // A call on something that is not a name or a service is refused too.
  assert.throws(
    () => lower.expr({ kind: 'Call', callee: { kind: 'Call', callee: { kind: 'Ident', name: 'f' }, args: [] }, args: [] }),
    /IR: cannot lower a call whose target is 'Call'/,
  );
});

test('IR: types are carried as data, dimensionality included', () => {
  // A `real<km>` is an f64 in Rust either way, but the IR keeps the unit so a
  // reader (or a future backend with unit support) is not left guessing.
  assert.deepEqual(typeToEsir(null), { base: 'void', dimension: '1' });
  assert.deepEqual(typeToEsir({ base: 'int' }), { base: 'int', dimension: '1' });
  assert.deepEqual(typeToEsir({ base: 'record', record: 'point' }), { base: 'record', name: 'point' });
  const km = new Map([['L', 1]]);
  assert.deepEqual(typeToEsir({ base: 'real', dim: km }), { base: 'real', dimension: 'L' });
});
