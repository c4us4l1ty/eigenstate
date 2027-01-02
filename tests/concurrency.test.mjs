// `race` and `par`, lowered (docs/ESIR-v0.2.md §1.36).
//
// These were the last entry on docs/SYNTAX-v0.2.md's "Known interpreter/native
// divergences" list, and the entry was not a value rule or a missing feature —
// it was a construct with no rule at all. Both native backends refused `race`
// and `par` by name; the interpreter ran them, but the *interpreter's* answer
// was an artefact of the microtask queue:
//
//   * `runRace` started every branch with `map` before any of them finished, so
//     its `settled` flag never stopped a branch from starting: a `race` whose
//     first branch printed `1` and returned `1` still ran the other two, which
//     makes `race` a synonym for `par`;
//   * `runPar` was `Promise.all` over `map`, so two chatty branches interleaved
//     their output (`1 2 1 2`) — a schedule that is not a rule, because nothing
//     but a JS engine's queue could reproduce it.
//
// The rule this slice states, and the one every engine now implements:
//
//   * `par { A B C }` — every branch, **to completion, in source order**;
//   * `race { A B C }` — the same scan, stopping **between** branches at the
//     first one that succeeds. Success is: the branch evaluated to a value that
//     is neither `false` nor nothing. A `bool` branch wins on `true`, any other
//     value wins outright, and a void call never wins. There is no preemption:
//     `race` decides between branches, never inside one;
//   * both are **statements** — their values are discarded (the parser admits
//     them only where a statement goes), so everything a program can observe is
//     *which branches ran and in what order*. That is exactly what the corpus
//     below compares, as text, across interpreter, Rust and C.
//
// The regression this file is for: on the previous commit every program here
// failed to compile at all (`does not yet lower: race`), and with the interpreter
// reverted the interleaving claim below fails — the old run printed `1 2 1 2`
// where the rule says `1 1 2 2`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { buildEsir } from '../src/esir.mjs';
import { renderSupportMatrix } from '../src/support-matrix.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import {
  compileC as buildC, compileNative, detectCc, detectRustc,
} from '../src/codegen/native.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-concurrency-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const RUST = detectRustc();
const CC = detectCc();
const SKIP = (!RUST || !CC) && 'needs both a Rust compiler and a C compiler';

/** Every branch prints its own number, so "which branches ran" is the output. */
const CHATTY = `fn v1() { print 11 }
fn v2() { print 22 }
fn t() -> bool { print 33  return true }
fn f() -> bool { print 44  return false }
`;

const CORPUS = [
  {
    name: 'race_stops_at_the_first_success',
    // `f(1)` returns 1, which cannot be `false`: the scan ends there, so `g(2)`
    // and `f(3)` never run. On the previous interpreter this printed 1, 2, 3.
    src: `fn f(n: int) -> int {
  print n
  return n
}
fn g(n: int) -> int {
  print n
  return 0
}
fn main {
  race { f(1) g(2) f(3) }
  print 99
}
`,
    out: '1\n99',
  },
  {
    name: 'race_takes_the_first_true',
    // Two failing branches, then a success: the branches after it do not run.
    src: `${CHATTY}fn main {
  race { f() f() t() }
  print 99
}
`,
    out: '44\n44\n33\n99',
  },
  {
    name: 'race_runs_every_branch_when_none_succeeds',
    // A void call is not a success (it has no value) and `false` is not one
    // either, so this scan reaches the end.
    src: `${CHATTY}fn main {
  race { v1() f() v2() f() }
  print 99
}
`,
    out: '11\n44\n22\n44\n99',
  },
  {
    name: 'par_runs_every_branch_in_source_order',
    // The interleaving claim: the old interpreter printed `1 2 1 2` for this
    // program because both branches were started before the first finished.
    src: `fn chatty(tag: int, n: int) -> int {
  let i: int = 0
  while i < n {
    print tag
    i = i + 1
  }
  return tag
}
fn main {
  par { chatty(1, 2) chatty(2, 2) }
  print 99
}
`,
    out: '1\n1\n2\n2\n99',
  },
  {
    name: 'both_in_a_loop_and_empty',
    // `race` and `par` are statements like any other: they nest in a loop body,
    // and an empty brace list runs nothing.
    src: `${CHATTY}fn main {
  race { }
  par { }
  let i: int = 0
  while i < 2 {
    race { f() t() }
    par { v1() }
    i = i + 1
  }
  print 99
}
`,
    out: '44\n33\n11\n44\n33\n11\n99',
  },
  {
    name: 'branches_of_every_type',
    // A record-returning branch wins outright (only `false` fails), a single
    // void branch is a whole scan, and a `par` discards aggregate values.
    src: `record P { x: int }
fn v1() { print 11 }
fn v2() { print 22 }
fn pt() -> P { print 55  return P { x: 1 } }
fn main {
  race { v1() }
  race { pt() v2() }
  par { v1() pt() }
  print 99
}
`,
    out: '11\n55\n11\n55\n99',
  },
  {
    name: 'concurrency_inside_functions',
    // A function whose body is a `race`, called from inside a `par` branch:
    // the scan is per statement, so the nesting is just evaluation order.
    src: `${CHATTY}fn pick(x: int) -> int {
  race { f() f() }
  print x
  return x
}
fn main {
  par { pick(1) pick(2) }
  race { pick(3) t() }
  print 99
}
`,
    // `pick(3)` returns an `int`, which cannot be `false`: the scan ends there,
    // so `t()` never runs — the nesting is evaluation order, not a second rule.
    out: '44\n44\n1\n44\n44\n2\n44\n44\n3\n99',
  },
];

async function interpret(src) {
  const ast = parse(src);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], `${src}\n${JSON.stringify(checked.diagnostics)}`);
  const out = [];
  const log = console.log;
  console.log = (...args) => out.push(args.join(' '));
  try {
    const report = await evaluateProgram(ast, { quiet: true });
    assert.deepEqual(report.errors, [], src);
    return out.join('\n');
  } finally {
    console.log = log;
  }
}

function rustBinary(name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const path = join(work, `${name}.rust`);
  compileNative(compileRust(ast, { resolution: 8 }), { out: path });
  return path;
}

function cBinary(name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const path = join(work, `${name}.c`);
  buildC(emitC(ast, { resolution: 8 }), { out: path });
  return path;
}

function stdoutOf(path) {
  const r = spawnSync(path, { encoding: 'utf8' });
  assert.equal(r.status, 0, `${path}: ${r.stderr}`);
  return r.stdout.trimEnd();
}

test('concurrency: the support record moved for both backends, and nothing else did', () => {
  const ast = parse(CORPUS[0].src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  for (const engine of ['c', 'native']) {
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: nothing left to refuse here`);
    for (const kind of ['race', 'par']) {
      assert.ok(ir.support[engine].lowered.includes(kind), `${engine}: ${kind} not lowered`);
    }
  }
  // The static table: two rows left it, and the rows this slice did not touch
  // are still there — a scope, a `provide`/`observe`/`fit`, and the journal
  // statements. (`Service` left this list later, in docs/ESIR-v0.2.md §1.39;
  // tests/service_lowering.test.mjs owns that row now.)
  const matrix = renderSupportMatrix();
  for (const kind of ['race', 'par', 'Race', 'Par']) {
    assert.ok(!matrix.includes(`| \`${kind}\` | refuses`), `${kind} still has a refusal row`);
  }
  // `Service` (§1.39) and `Scope` (§1.40) have since left this list too; the
  // three intent statements are what both backends still refuse.
  for (const [kind, sentence] of [['Provide', 'provide'], ['Observe', 'observe'], ['Fit', 'fit']]) {
    assert.ok(matrix.includes(`| \`${kind}\` | refuses — ${sentence} |`), `${kind} lost its refusal row`);
  }
});

test('concurrency: race stops between branches, and par does not stop at all', async () => {
  // Pinned, one line at a time: the first success ends the scan.
  assert.equal(await interpret(CORPUS[0].src), '1\n99');
  // Pinned: no interleaving. The old interpreter's answer was `1 2 1 2`.
  assert.equal(await interpret(CORPUS[3].src), '1\n1\n2\n2\n99');
});

test('concurrency: neither construct has a value, and the parser is where that lives', () => {
  for (const src of ['fn main { let x = race { 1.0 2.0 } print x }', 'fn main { print par { 1.0 2.0 } }']) {
    assert.throws(() => parse(src), /unexpected (token )?KEYWORD '(race|par)'/, src);
  }
  // The IR still describes the branches: it describes the language, and the
  // refusal being gone is a backend decision, not a hole in the IR.
  const ast = parse('fn w() -> bool { return false }\nfn main { race { w() 1.0 } }');
  assert.deepEqual(checkProgram(ast).errors, []);
  const body = buildEsir(ast, { checked: true }).module.transforms.find((t) => t.name === 'main').body;
  assert.equal(body[0].k, 'race');
  assert.equal(body[0].branches.length, 2);
});

test('concurrency: the emitted sources are a scan and a sequence', () => {
  const src = `${CHATTY}fn main {
  race { f() t() v2() }
  par { v1() v2() }
}
`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const rust = compileRust(parse(src), { resolution: 8 });
  // One guarded step per `bool` branch, and the branch after the last guard.
  assert.match(rust, /let __es_win_0 = f\(\);/);
  assert.match(rust, /if !__es_win_0 \{/);
  // A `par` is a sequence of evaluations, not a structure.
  assert.match(rust, /\{ let _ = v1\(\); \}\n\s*\{ let _ = v2\(\); \}/);
  const c = emitC(parse(src), { resolution: 8 });
  assert.match(c, /bool __es_win_0 = eig_fn_f\(\);/);
  assert.match(c, /if \(!__es_win_0\) \{/);
  assert.match(c, /\(void\)\(eig_fn_v1\(\)\);\n\s*\(void\)\(eig_fn_v2\(\)\);/);

  // A branch that cannot fail ends the scan statically, and the branches after
  // it are unreachable by the rule — so they are not emitted, in either backend.
  const decided = 'fn early() -> int { print 1  return 0 }\nfn never() -> int { print 2  return 0 }\nfn main { race { early() never() } }';
  const decidedRust = compileRust(parse(decided), { resolution: 8 });
  assert.ok(!/never\(\)/.test(decidedRust.slice(decidedRust.indexOf('fn eig_user_main'), decidedRust.indexOf('fn eig_user_main') + 400)),
    'the unreachable branch must not be emitted');
});

test('concurrency: the three engines print the same program', { skip: SKIP }, async () => {
  for (const item of CORPUS) {
    const want = await interpret(item.src);
    assert.equal(want, item.out, `${item.name}: interpreter`);
    assert.equal(stdoutOf(rustBinary(item.name, item.src)), item.out, `${item.name}: rust`);
    assert.equal(stdoutOf(cBinary(item.name, item.src)), item.out, `${item.name}: c`);
  }
});
