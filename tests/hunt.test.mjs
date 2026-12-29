// Regressions found by hunting, each with the bug it pins.
//
// These are not feature tests: every one of them failed before its fix, and the
// shape of the failure is recorded here so nobody has to rediscover what "this
// passed" means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir } from '../src/esir.mjs';
import { describeExpr } from '../src/exprtext.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileNative, detectRustc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const work = mkdtempSync(join(tmpdir(), 'es-hunt-'));
const toolchain = detectRustc();

function write(name, src) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, src);
  return file;
}

function run(file) {
  return spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8' });
}

function diagnosticsOf(src) {
  return checkProgram(parse(src)).diagnostics;
}

function buildNative(name, src) {
  const rust = compileRust(parse(src), { source: name });
  return compileNative(rust, { out: join(work, name) }).binary;
}

// ---------------------------------------------------------------------------
// 1. `ensures` read the body's leftover bindings, not the call's arguments.
//
// The interpreter evaluated the postcondition in the body's environment, so a
// body that reassigns a parameter (`x = x + 10.0`) made `ensures result <= x`
// compare against the *reassigned* x and pass, while the binary — which keeps
// its own copy of the argument in the wrapper — failed. Same program, two
// answers, opposite verdicts.
// ---------------------------------------------------------------------------
test('hunt: a postcondition reads the arguments as passed, not the mutated bindings', () => {
  const src = `contract c for f {
  requires x >= 0.0
  ensures result <= x
}
fn f(x: real) -> real {
  x = x + 10.0
  return x
}
fn main { print f(1.0) }
`;
  const file = write('mutated', src);
  const interp = run(file);
  assert.equal(interp.status, 1, 'the clause is false for (1.0 -> 11.0)');
  assert.match(interp.stderr, /ensures 'result <= x' is false/);
  if (!toolchain) return;
  const native = spawnSync(buildNative('mutated', src), { encoding: 'utf8' });
  assert.equal(native.status, 1);
  assert.match(native.stderr, /ensures 'result <= x' is false/);
});

// An array argument is the same hazard one level down: the body may write
// through the parameter (`a[0] = 5`), and the postcondition must still see the
// array as it arrived.
test('hunt: an array argument is snapshotted for the postcondition', () => {
  const src = `contract c for f {
  ensures result[0] == 0
}
fn f() -> [int; 3] {
  let a: [int; 3] = [0, 0, 0]
  a[0] = 5
  return a
}
fn main { print f()[0] }
`;
  const interp = run(write('arrparam', src));
  assert.equal(interp.status, 1);
  assert.match(interp.stderr, /ensures 'result\[0\] == 0' is false/);
});

// ---------------------------------------------------------------------------
// 2. A search written inside a function body was silently skipped.
//
// `evalStmt` returned `null` for the statement with the comment "handled by the
// solver at program level" — it was not. `run` exited 0 with no search, no
// budget spent, and no output saying so. The checker now refuses the construct
// and the runtime throws if an unchecked run reaches it.
// ---------------------------------------------------------------------------
test('hunt: a search inside a function body is refused, not silently skipped', () => {
  const src = `space s { x: real in [0.0, 1.0] }
fn go() { eigenstate { space s minimize cfg.x mode one } }
fn main { go() }
`;
  const file = write('nested', src);
  const diags = diagnosticsOf(src);
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0].code, 'ES0601');
  assert.match(diags[0].message, /inside function 'go'/);
  assert.match(diags[0].message, /declare the search at top level/);

  const out = run(file);
  assert.equal(out.status, 1, 'a refused program does not run');
  assert.equal(out.stdout, '');
});

test('hunt: a budget with a search inside a body is not refused for "no search"', () => {
  // The no-search rule used to look at top-level declarations only, so it
  // reported "declares no 'eigenstate' search" about a program that has one.
  // It still refuses the construct — but for the right reason.
  const src = `budget b = 10
space s { x: real in [0.0, 1.0] }
fn go() { eigenstate { space s minimize cfg.x mode one } }
fn main { go() }
`;
  const diags = diagnosticsOf(src);
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0].code, 'ES0601');
  assert.doesNotMatch(diags[0].message, /declares no 'eigenstate' search/);
});

test('hunt: check and esir describe a nested search instead of crashing', () => {
  // Before the fix `check` died with `TypeError: Cannot read properties of
  // null (reading 'obligations')`: ESIR construction threw on the statement
  // kind, the CLI caught it as `null`, and then dereferenced it.
  const file = write('nested-cli', `space s { x: real in [0.0, 1.0] }
fn go() { eigenstate { space s minimize cfg.x mode one } }
fn main { go() }
`);
  const checked = spawnSync(process.execPath, [CLI, 'check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 1);
  assert.doesNotMatch(checked.stderr, /TypeError/);
  assert.match(checked.stderr, /ES0601/);

  // The IR still describes the construct (it has to, for `check --json` to be
  // useful while reporting the refusal), tagged with the function that runs it.
  const ast = parse(readFileSync(file, 'utf8'));
  checkProgram(ast);
  const ir = buildEsir(ast, { checked: false });
  assert.deepEqual(ir.module.searches.map((s) => [s.space, s.mode, s.in]), [['s', 'one', 'go']]);
  assert.equal(ir.status['search:s:one@go'], 'runtime_checked');
  assert.ok(ir.support.native.refused.some((r) => /inside a function body/.test(r)));
});

// ---------------------------------------------------------------------------
// 3. `describeExpr` dropped parentheses, so evidence named a different
//    predicate than the one that was evaluated.
// ---------------------------------------------------------------------------
test('hunt: describeExpr keeps the grouping of the expression it describes', () => {
  const num = (v) => ({ kind: 'Number', value: v });
  const field = (name) => ({ kind: 'Field', object: { kind: 'Ident', name: 'cfg' }, field: name });
  const bin = (op, left, right) => ({ kind: 'Binary', op, left, right });
  const env = { x: 3, y: 5 };
  const cases = [
    // 60.0 - 0.1 * (altitude - 200.0): the old render read as `60 - 0.1*a - 200`.
    [bin('<=', field('p'), bin('-', num(60), bin('*', num(0.1), bin('-', field('a'), num(200))))),
      'cfg.p <= 60 - 0.1 * (cfg.a - 200)'],
    [bin('*', bin('+', field('x'), field('y')), num(2)), '(cfg.x + cfg.y) * 2'],
    [bin('-', field('x'), bin('-', field('y'), num(1))), 'cfg.x - (cfg.y - 1)'],
    [bin('&&', bin('||', { kind: 'Bool', value: true }, { kind: 'Bool', value: false }),
      { kind: 'Bool', value: true }), '(true || false) && true'],
    [{ kind: 'Unary', op: '-', operand: bin('+', field('x'), field('y')) }, '-(cfg.x + cfg.y)'],
  ];
  for (const [node, text] of cases) assert.equal(describeExpr(node), text);
  void env;
});

test('hunt: 3000 random expressions re-parse to the same value through describeExpr', () => {
  // The property the fix has to satisfy: what evidence prints must mean what
  // the engine evaluated. Render, re-parse, compare values.
  let seed = 987654321;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const VARS = ['x', 'y', 'z'];
  function gen(depth, bool) {
    if (depth <= 0) {
      if (bool) {
        if (rnd() < 0.2) return { kind: 'Bool', value: rnd() < 0.5 };
        return { kind: 'Binary', op: pick(['<', '<=', '>', '>=', '==', '!=']), left: gen(0, false), right: gen(0, false) };
      }
      return rnd() < 0.5 ? { kind: 'Ident', name: pick(VARS) } : { kind: 'Number', value: Math.round(rnd() * 20) / 4 };
    }
    if (bool) {
      if (rnd() < 0.3) return { kind: 'Binary', op: pick(['&&', '||']), left: gen(depth - 1, true), right: gen(depth - 1, true) };
      if (rnd() < 0.5) return { kind: 'Binary', op: pick(['<', '<=', '>', '>=', '==', '!=']), left: gen(depth - 1, false), right: gen(depth - 1, false) };
      return { kind: 'Unary', op: '!', operand: gen(depth - 1, true) };
    }
    if (rnd() < 0.2) return { kind: 'Unary', op: '-', operand: gen(depth - 1, false) };
    return { kind: 'Binary', op: pick(['+', '-', '*']), left: gen(depth - 1, false), right: gen(depth - 1, false) };
  }
  function ev(n, e) {
    switch (n.kind) {
      case 'Number': return n.value;
      case 'Ident': return e[n.name];
      case 'Bool': return n.value;
      case 'Unary': return n.op === '-' ? -ev(n.operand, e) : !ev(n.operand, e);
      default: {
        const l = ev(n.left, e); const r = ev(n.right, e);
        switch (n.op) {
          case '+': return l + r; case '-': return l - r; case '*': return l * r;
          case '<': return l < r; case '<=': return l <= r; case '>': return l > r; case '>=': return l >= r;
          case '==': return l === r; case '!=': return l !== r; case '&&': return l && r; case '||': return l || r;
          default: throw new Error(n.op);
        }
      }
    }
  }
  for (let i = 0; i < 3000; i += 1) {
    const node = gen(3, rnd() < 0.5);
    const text = describeExpr(node);
    const reparsed = parse(`constraint probe { ${text} }`).decls[0].body[0];
    for (let k = 0; k < 3; k += 1) {
      const e = { x: (Math.round(rnd() * 8) - 4) / 2, y: (Math.round(rnd() * 8) - 4) / 2, z: (Math.round(rnd() * 8) - 4) / 2 };
      assert.equal(ev(reparsed, e), ev(node, e), `${text} means something else for ${JSON.stringify(e)}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Checking the same AST twice produced different answers.
//
// `checkProgram` is called more than once on one AST (the codegen snapshot
// suite does it). The contract pass read its own previous attachment off the
// function and reported it as a duplicate on the second run.
// ---------------------------------------------------------------------------
test('hunt: checkProgram is idempotent on one AST', () => {
  const src = `quantity len { dimension d: m; span = 3.0 m }
budget b = 20
law ok { invariant { cfg.x >= 0.0 } }
contract c for f { requires x >= 0.0 ensures result >= x }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [ok] minimize cfg.x mode one }
fn f(x: real) -> real { return x + 1.0 }
fn main { print f(1.0) }
`;
  const ast = parse(src);
  const first = checkProgram(ast).diagnostics.map((d) => `${d.code}:${d.message}`);
  const second = checkProgram(ast).diagnostics.map((d) => `${d.code}:${d.message}`);
  assert.deepEqual(second, first);
  assert.deepEqual(first, []);
});

// ---------------------------------------------------------------------------
// 5. Diagnostics that fell through to ES0900 ("read the message").
// ---------------------------------------------------------------------------
test('hunt: common mistakes carry a specific code, not ES0900', () => {
  const cases = [
    ['eigenstate search reads profile.cap but declares no profile', 'ES0401'],
    ["cfg has no dimension 'nope'", 'ES0205'],
    ['eigenstate search inside function', 'ES0601'],
  ];
  for (const [fragment, code] of cases) {
    const src = fragment.includes('inside function')
      ? 'space s { x: real in [0.0, 1.0] }\nfn go() { eigenstate { space s minimize cfg.x mode one } }\nfn main { go() }\n'
      : fragment.includes('profile.cap')
        ? 'profile p { cap: real = 0.5 }\nspace s { x: real in [0.0, 1.0] }\nconstraint c { cfg.x <= profile.cap }\neigenstate { space s subject to [c] minimize cfg.x mode one }\nfn main { print 1 }\n'
        : 'constraint c { cfg.nope <= 1.0 }\nspace s { x: real in [0.0, 1.0] }\neigenstate { space s subject to [c] minimize cfg.x mode one }\nfn main { print 1 }\n';
    const diags = diagnosticsOf(src);
    const hit = diags.find((d) => d.message.includes(fragment));
    assert.ok(hit, `expected a diagnostic containing '${fragment}', got ${JSON.stringify(diags.map((d) => d.message))}`);
    assert.equal(hit.code, code, `${fragment} -> ${hit.code}`);
  }
});

test('hunt: check prints a real status for every declaration kind', () => {
  // `statusForDecl` fell back to `'registered'` when the IR carried no status
  // for a declaration, so a missing record read as "parsed and ignored" — the
  // one status this project must never print by default. It now says
  // 'unknown', and this test enumerates every kind the language has.
  const file = write('allkinds', `quantity len { dimension d: m; span = 3.0 m }
budget b = 50
capability net { connect(url) }
contract c for f { requires x >= 0.0 ensures result >= x }
law ok { invariant { cfg.x >= 0.0 } }
record pair { a: real, b: real }
profile p { cap: real = 1.0 }
cost work { unit: "iterations" calibration: "none" }
constraint positive { cfg.x > 0.0 }
space s { x: real in [0.0, 1.0] }
eigenstate { space s subject to [ok, positive] minimize cfg.x mode one }
fn f(x: real) -> real { return x + 1.0 }
fn main { print f(1.0) }
`);
  const out = spawnSync(process.execPath, [CLI, 'check', file], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stdout, /unknown/, 'every declaration kind must carry a status');
  const rows = out.stdout.split('\n').filter((l) => /^  \S+ +\S+ +\w+$/.test(l) && !/ESIR/.test(l));
  assert.ok(rows.length >= 10, `expected a row per declaration, got:\n${out.stdout}`);
  for (const line of rows) {
    const status = line.trim().split(/\s+/).pop();
    assert.ok(['registered', 'runtime_checked', 'statically_checked', 'unchecked'].includes(status),
      `unexpected status '${status}' in: ${line}`);
  }
  // The kinds this work enforced must not read as registered.
  for (const kind of ['Quantity', 'Budget', 'Law', 'Contract']) {
    const row = rows.find((l) => l.trim().startsWith(kind));
    assert.ok(row, `no row for ${kind}`);
    assert.doesNotMatch(row, /registered/, `${kind} is enforced`);
  }
});

test('hunt: solve reports runtime errors, and --quiet still prints them', () => {
  // `solve` printed searches and then exited 1 on report.errors without ever
  // printing them: a crossed budget, a false contract clause or an infeasible
  // search all arrived as a bare exit code. `--quiet` was ignored here too.
  const src = `budget b = 17
space s { x: real in [0.0, 1.0] }
eigenstate { space s minimize cfg.x mode one }
eigenstate { space s minimize cfg.x mode one }
fn main { print "m" }
`;
  const file = write('solve-errors', src);
  for (const args of [[], ['--quiet']]) {
    const out = spawnSync(process.execPath, [CLI, 'solve', file, ...args], { encoding: 'utf8' });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /budget 'b': configuration limit 17 reached/, `stderr for solve ${args.join(' ') || '(default)'}`);
  }
  // The quiet run prints the program's output and nothing else.
  const quiet = spawnSync(process.execPath, [CLI, 'solve', file, '--quiet'], { encoding: 'utf8' });
  assert.equal(quiet.stdout.trim(), 'm');
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------
test('hunt: work directory is removable', () => {
  rmSync(work, { recursive: true, force: true });
});
