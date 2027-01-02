// Declared effects: `fn f(x: int) -> int ! {print}` (docs/ESIR-v0.2.md §1.38).
//
// F6 built an effect *derivation*: the IR walks each body through the closed
// tables in src/effects.mjs and folds the call graph, and the sweep compares the
// derivation against what the engine did. This slice is the other direction —
// the author writes the set in the signature and the checker holds the body to
// it — which is `f : A → B ! ℰ` as something programs are *refused* over,
// instead of a notation in a proposals appendix.
//
// The rules, and why each is a test below:
//
//   1. A declaration is a promise: `! {}` on a body that prints is ES0801, with
//      the effect and the fix named. A *superset* is allowed — declaring an
//      effect the body does not currently perform is an honest widening, and
//      callers are checked against it (rule 2).
//   2. A declaration is *used*, not merely checked: a caller folds the callee's
//      declared set, not the callee's body. That is what makes a declaration an
//      interface. It is also the rule that makes a body's effects disappear from
//      a caller's closure if you implement it wrong, which claim 4 pins down
//      with a three-hop chain and no annotations anywhere.
//   3. An unannotated function is *inferred*, never assumed pure — `null` and
//      `! {}` are different claims and the AST keeps them apart.
//   4. Service methods are part of the fold. They never declared anything until
//      §1.38, and their effects were absent from every caller's closure: a body
//      could print through `db.get()` while the derivation said it could not.
//      `bench/workloads/effect_vocabulary.es` performs `observe` *only* inside a
//      service method so the corpus exercises the fold.
//   5. The annotation is erased. Both native backends emit the same bytes with
//      and without it, and all three engines print the same program — a checked
//      claim that changes nothing at run time.
//
// The derivation lives in `src/effectcheck.mjs` and is a second implementation
// of the fold ESIR performs (the checker has to answer before IR construction
// runs). Claim 6 is the cross-check: over the whole corpus, the two derivations
// agree unit for unit. A shared helper would make that test vacuous, which is
// the reason it is written twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';
import { EFFECTS } from '../src/effects.mjs';
import { deriveEffects } from '../src/effectcheck.mjs';
import { buildLineage, canonical } from '../src/lineage.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import {
  compileC as buildC, compileNative, detectCc, detectRustc,
} from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-effects-decl-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const RUST = detectRustc();
const CC = detectCc();
const SKIP = (!RUST || !CC) && 'needs both a Rust compiler and a C compiler';

const check = (src) => checkProgram(parse(src));
const messages = (src) => check(src).errors;
const codes = (src) => check(src).diagnostics.map((d) => d.code);
const cli = (args, opts = {}) => execFileSync(process.execPath,
  [join(ROOT, 'bin', 'eigenstate.mjs'), ...args],
  { cwd: ROOT, encoding: 'utf8', ...opts });

// ---------------------------------------------------------------- the syntax

test('declared effects: the list is parsed, absent is null, and `! {}` is not null', () => {
  const ast = parse([
    'fn loud(x: int) -> int ! {print, replay} {',
    '  print x',
    '  return x',
    '}',
    'fn silent(x: int) -> int ! {} {',
    '  return x',
    '}',
    'fn inferred(x: int) -> int {',
    '  return x',
    '}',
    'fn gated(x: int) -> int requires [net] ! {print} {',
    '  return x',
    '}',
    'task t ! {admit} {',
    '  admit y = 1',
    '}',
    'capability net { connect(url) }',
    '',
  ].join('\n'));
  const byName = new Map(ast.decls.map((d) => [d.name, d]));
  // Order is the author's, preserved; the checker compares sets, not spellings.
  assert.deepEqual(byName.get('loud').effects, ['print', 'replay']);
  assert.deepEqual(byName.get('silent').effects, []);
  assert.equal(byName.get('inferred').effects, null,
    'no annotation is `null` (inferred), which is not the same claim as `! {}`');
  assert.deepEqual(byName.get('gated').effects, ['print']);
  assert.deepEqual(byName.get('gated').capabilities, ['net']);
  assert.deepEqual(byName.get('t').effects, ['admit']);
  // The declaration carries a line, so a refusal can point at the signature.
  assert.equal(byName.get('loud').line, 1);

  // A declaration that covers its body checks clean: the chain head is an
  // effecting expression, and `replay` is declared.
  assert.deepEqual(messages([
    'store log chained { record boot = 1 }',
    'fn loud(x: int) -> int ! {print, replay} {',
    '  print x',
    '  return replay log',
    '}',
    'fn main { print loud(1) }',
    '',
  ].join('\n')), []);
});

test('declared effects: a malformed list is a parse error, not a silent no-op', () => {
  for (const bad of [
    'fn f() -> int ! print { return 1 }',
    'fn f() -> int ! {print { return 1 }',
  ]) {
    assert.throws(() => parse(`${bad}\n`), (err) => /Parser|Lexer|unexpected|expected/i.test(err.message),
      `'${bad}' should not parse`);
  }
  // A trailing comma is accepted, as it is in `requires [net,]`: the list is
  // closed by its brace, and refusing the separator would be a second rule.
  const lenient = parse('fn f() -> int ! {print,} { return 1 }\n');
  assert.deepEqual(lenient.decls[0].effects, ['print']);
});

// ------------------------------------------------------------- the refusals

test('declared effects: a body that exceeds its declaration is refused (ES0801)', () => {
  const src = [
    'fn quiet(x: int) -> int ! {} {',
    '  print x',
    '  return x',
    '}',
    'fn main { print quiet(1) }',
    '',
  ].join('\n');
  const errors = messages(src);
  assert.equal(errors.length, 1, errors.join('; '));
  assert.match(errors[0], /^fn 'quiet': the declaration '! \{\}' omits 'print', performed by the body/);
  assert.match(errors[0], /add 'print' to the declaration, or remove it from the body/);
  assert.deepEqual(codes(src), ['ES0801']);
  const d = check(src).diagnostics[0];
  assert.equal(d.line, 1, 'the diagnostic points at the signature');
  assert.equal(d.declaration, 'quiet');
  assert.equal(d.fix, "add 'print' to the declaration, or remove it from the body");
  assert.equal(d.category, 'effects');
});

test('declared effects: the refusal follows the call graph and names the callee', () => {
  const src = [
    'fn deep(x: int) -> int ! {print} {',
    '  print x',
    '  return x',
    '}',
    'fn mid(x: int) -> int {',
    '  return deep(x)',
    '}',
    'fn outer(x: int) -> int ! {} {',
    '  return mid(x)',
    '}',
    'fn main { print outer(1) }',
    '',
  ].join('\n');
  const errors = messages(src);
  assert.equal(errors.length, 1, errors.join('; '));
  assert.match(errors[0], /^fn 'outer': the declaration '! \{\}' omits 'print', performed via 'mid'/,
    'the message names the call the effect arrives through, not the whole chain');
  // The same program with the declaration widened is accepted.
  assert.deepEqual(messages(src.replace("fn outer(x: int) -> int ! {}", "fn outer(x: int) -> int ! {print}")), []);
});

test('declared effects: a declaration is folded into callers, not just checked', () => {
  // `promise` computes and declares `print`. The declaration is the interface:
  // a caller that promises no effects is refused, because it depends on
  // something that *may* print — even though this body does not.
  const base = [
    'fn promise(x: int) -> int ! {print} {',
    '  return x',
    '}',
    'CALLER',
    'fn main { print caller(1) }',
    '',
  ].join('\n');
  const refusing = base.replace('CALLER', [
    'fn caller(x: int) -> int ! {} {',
    '  return promise(x)',
    '}',
  ].join('\n'));
  const err = messages(refusing);
  assert.equal(err.length, 1, err.join('; '));
  assert.match(err[0], /^fn 'caller': the declaration '! \{\}' omits 'print', performed via 'promise'/);

  const accepting = base.replace('CALLER', [
    'fn caller(x: int) -> int ! {print} {',
    '  return promise(x)',
    '}',
  ].join('\n'));
  assert.deepEqual(messages(accepting), []);
  // And the promise is not a superset of nothing: `promise`'s own derivation is
  // empty, so the effect in `caller`'s closure comes from the declaration.
  const derived = deriveEffects(parse(accepting));
  assert.deepEqual([...derived.derived.get('promise')], [], 'the body of `promise` performs nothing');
  assert.deepEqual([...derived.derived.get('caller')], ['print'], 'the caller folds the declaration');
});

test('declared effects: an unknown name is refused with the vocabulary, a repeat is ES0205', () => {
  const unknown = messages([
    'fn f(x: int) -> int ! {printf} {',
    '  return x',
    '}',
    'fn main { print f(1) }',
    '',
  ].join('\n'));
  assert.equal(unknown.length, 1, unknown.join('; '));
  assert.match(unknown[0], /: 'printf' is not an effect; the vocabulary is admit, fit, observe, par, print, provide, race, refuse, replay, scope/);
  assert.deepEqual(codes([
    'fn f(x: int) -> int ! {printf} {',
    '  return x',
    '}',
    'fn main { print f(1) }',
    '',
  ].join('\n')), ['ES0802']);

  const dup = [
    'fn f(x: int) -> int ! {print, print} {',
    '  print x',
    '  return x',
    '}',
    'fn main { print f(1) }',
    '',
  ].join('\n');
  assert.match(messages(dup)[0], /effect 'print' is listed twice in the declaration/);
  assert.deepEqual(codes(dup), ['ES0205']);

  // The vocabulary in the message is the table itself, not a copy.
  for (const name of Object.keys(EFFECTS)) assert.ok(unknown[0].includes(name), name);
});

// ------------------------------------------------------- inference, unchanged

test('declared effects: an unannotated chain still folds (inference is not weakened)', () => {
  const src = [
    'fn leaf(x: int) -> int {',
    '  print x',
    '  return x',
    '}',
    'fn mid(x: int) -> int {',
    '  return leaf(x)',
    '}',
    'fn top(x: int) -> int {',
    '  return mid(x)',
    '}',
    'fn main { print top(1) }',
    '',
  ].join('\n');
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], 'no annotation means nothing to check');
  const ir = buildEsir(ast, { checked: true });
  const closure = new Map(ir.module.transforms.map((t) => [t.name, t.effectsClosure]));
  assert.deepEqual(closure.get('top'), ['print'], 'the derivation is unchanged by this slice');
  assert.deepEqual(closure.get('leaf'), ['print']);
  assert.deepEqual(ir.module.transforms.find((t) => t.name === 'mid').declaredEffects, null);
});

// ----------------------------------------------------------- service methods

test('declared effects: a service method\'s effects reach its caller', () => {
  const src = [
    'service loud {',
    '  fn get(k: int) -> int {',
    '    print k',
    '    return k * 2',
    '  }',
    '}',
    'fn main ! {} {',
    '  let x: int = loud.get(2)',
    '}',
    '',
  ].join('\n');
  // The checker refuses: the body calls something that prints.
  const err = messages(src);
  assert.equal(err.length, 1, err.join('; '));
  assert.match(err[0], /^fn 'main': the declaration '! \{\}' omits 'print', performed via 'loud\.get'/);

  // The IR agrees, and the method's own record carries its effects.
  const widened = parse(src.replace('fn main ! {} {', 'fn main ! {print} {'));
  assert.deepEqual(checkProgram(widened).errors, []);
  const ir = buildEsir(widened, { checked: true });
  const main = ir.module.transforms.find((t) => t.name === 'main');
  assert.deepEqual(main.effectsClosure, ['print'],
    'a method\'s effects belong to the caller\'s closure — before §1.38 they were absent');
  assert.deepEqual(main.effects, [], 'and none of it is the caller\'s own body');
  const method = ir.module.services[0].methods[0];
  assert.deepEqual(method.effects, ['print']);
  assert.deepEqual(method.effectsClosure, ['print']);
});

// ----------------------------------------------------- the two derivations

test('declared effects: the checker\'s fold and the IR\'s fold agree over the corpus', () => {
  // Two implementations of one rule (src/effectcheck.mjs and src/esir.mjs), so
  // that a disagreement is a test failure rather than a shared bug. Every
  // program that checks clean is compared unit for unit.
  const compared = [];
  for (const dir of ['examples', join('bench', 'workloads')]) {
    for (const file of readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.es')).sort()) {
      const source = readFileSync(join(ROOT, dir, file), 'utf8');
      let ast;
      try { ast = parse(source); } catch { continue; }
      if (checkProgram(ast).errors.length > 0) continue;
      const ir = buildEsir(parse(source), { checked: true });
      const mine = deriveEffects(parse(source));
      const theirs = new Map(ir.module.transforms.map((t) => [t.name, t.effectsClosure]));
      for (const svc of ir.module.services) {
        for (const m of svc.methods || []) theirs.set(`${svc.name}.${m.name}`, m.effectsClosure || []);
      }
      for (const [key, set] of theirs) {
        const derived = mine.derived.get(key);
        assert.ok(derived, `${dir}/${file}: the checker's fold has no unit '${key}'`);
        assert.deepEqual([...derived].sort(), [...set].sort(),
          `${dir}/${file}: '${key}' — checker derived [${[...derived].sort().join(', ')}], IR derived [${set.join(', ')}]`);
      }
      compared.push(`${dir}/${file}`);
    }
  }
  assert.ok(compared.length >= 20, `expected the corpus, compared ${compared.length}`);
});

// --------------------------------------------------------------- lineage

test('declared effects: the declaration is part of the interface digest, absence is not', () => {
  // A declared set is interface (a caller is checked against it), so it belongs
  // in the digest; *absent* is not a value, so a program written before the
  // notation existed keeps its digests — which is why the 36 codegen snapshots
  // did not move when this slice landed (their lineage digests are inside them).
  assert.equal(canonical({ a: 1, effects: null }), canonical({ a: 1 }));
  assert.notEqual(canonical({ a: 1, effects: [] }), canonical({ a: 1, effects: null }),
    '`! {}` is a claim, and a claim is source');
  assert.notEqual(canonical({ effects: ['print'] }), canonical({ effects: ['replay'] }));

  const base = [
    'fn helper(x: int) -> int {',
    '  return x + 1',
    '}',
    'space cheap {',
    '  n: int in [1, 3]',
    '}',
    'constraint ok { cfg.n > 0 }',
    'eigenstate {',
    '  space cheap',
    '  subject to [ok]',
    '  minimize cfg.n * helper(cfg.n)',
    '  mode all',
    '}',
    '',
  ].join('\n');
  const searching = base.replace('fn helper(x: int) -> int {', 'fn helper(x: int) -> int ! {print} {')
    .replace('  return x + 1', '  print x\n  return x + 1');
  const keyOf = (src) => {
    const graph = buildLineage(parse(src));
    const search = graph.nodes.find((n) => n.kind === 'Eigenstate');
    return search.closure ?? search.self;
  };
  assert.equal(keyOf(base), keyOf(base), 'the same source keys the same way');
  assert.notEqual(keyOf(base), keyOf(searching),
    'declaring an effect on a referenced function changes the search key');
});

// ------------------------------------------------------------- erasure

test('declared effects: the annotation is erased by both backends', { skip: SKIP }, async () => {
  const withDecl = [
    'fn shout(x: int) -> int ! {print} {',
    '  print x',
    '  return x + 1',
    '}',
    'fn main ! {print} {',
    '  print shout(4)',
    '}',
    '',
  ].join('\n');
  const without = withDecl.replace(' ! {print}', '').replace(' ! {print}', '');
  assert.notEqual(withDecl, without);

  // Byte-identical emission: the annotation reaches neither backend's text.
  const a = parse(withDecl);
  const b = parse(without);
  assert.deepEqual(checkProgram(a).errors, []);
  assert.deepEqual(checkProgram(b).errors, []);
  assert.equal(compileRust(parse(withDecl), { resolution: 8 }), compileRust(parse(without), { resolution: 8 }),
    'the Rust emitter must not see the annotation');
  assert.equal(emitC(parse(withDecl), { resolution: 8 }), emitC(parse(without), { resolution: 8 }),
    'the C emitter must not see the annotation');

  // And all three engines print the same program. The interpreter prints to
  // stdout directly, so the capture is the console (as tests/concurrency.test.mjs
  // does).
  const out = [];
  const log = console.log;
  console.log = (...args) => out.push(args.join(' '));
  try {
    const interp = await evaluateProgram(parse(withDecl), { resolution: 8, quiet: true });
    assert.deepEqual(interp.errors, []);
  } finally {
    console.log = log;
  }
  const rustPath = join(work, 'decl.rs');
  compileNative(compileRust(parse(withDecl), { resolution: 8 }), { out: rustPath });
  const cPath = join(work, 'decl.c');
  buildC(emitC(parse(withDecl), { resolution: 8 }), { out: cPath });
  for (const path of [rustPath, cPath]) {
    const r = spawnSync(path, { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd(), out.join('\n'), `${path} printed a different program`);
  }
});

// ------------------------------------------------------------------- the CLI

test('declared effects: the declaration travels in ESIR and is printed', () => {
  const file = join(work, 'anno.es');
  execFileSync('cp', [join(ROOT, 'examples', 'journal_and_scan.es'), file]);
  const doc = JSON.parse(cli(['esir', file, '--json']));
  const declared = new Map(doc.module.transforms.map((t) => [t.name, t.declaredEffects]));
  assert.deepEqual(declared.get('miss'), ['print']);
  assert.deepEqual(declared.get('hit'), ['print']);
  assert.deepEqual(declared.get('main'), ['admit', 'refuse', 'print', 'race', 'par'],
    'the IR carries the declaration in the author\'s order; the check compares sets');
  // The human summary prints the declarations, and only when there are any.
  const summary = cli(['esir', file]);
  assert.match(summary, /declared: /);
  assert.match(summary, /main ! \{/);
  const plain = cli(['esir', join(ROOT, 'examples', 'store_chain.es')]);
  assert.doesNotMatch(plain, /declared:/, 'a program with no annotations prints no declared line');
});
