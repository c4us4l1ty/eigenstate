// A `scope` is the one executable top-level block (docs/SYNTAX-v0.2.md §4.6b):
// `scope audited { capability net  <statements> }` runs its body with `held`
// narrowed to the grant it names. The interpreter has run those bodies since
// §1.8; both native backends refused the declaration by name, so a program with
// a scope was admissible on one engine and not the other two while the body was
// the same statements.
//
// The refusal was not a boundary, and that is the argument for removing it: the
// grant is the *checker's* rule (ES0502 at the call site, naming the scope), and
// the interpreter's narrowed registry is a second answer to the same question at
// run time. A scope is not a runtime object either — it is a block of statements
// that runs, in source order, before `main`.
//
// So the lowering is: one function per scope (`eig_scope_<name>`), called from
// the emitted `main` after the stores are opened and before the user's `main`,
// in the order the declarations appear. A function rather than an inline block
// is what the interpreter's copied environment gives a scope body: its `let`s
// are the body's own and cannot be seen after it.
//
// The claims below are the ones that make this a statement about the language:
//
//   1. the support record moved, and only the `Scope` row moved;
//   2. all three engines print the same program, over a corpus that covers
//      source order, a gated service called from inside the grant, the journal
//      statements, aggregates and iteration, an empty body, a program with no
//      `main`, and a search that runs after `main`;
//   3. a scope body's erasures are charged where the interpreter charges them;
//   4. the capability gate is still decided before any engine runs (checker),
//      and again in the interpreter when a program is run unchecked;
//   5. a body's bindings do not escape — the checker refuses to read one after
//      the scope, three scopes may each declare the same name, and the emitted
//      source has one function per scope, called in source order;
//   6. a runtime failure inside a body stops the program in every engine — a
//      divergence this slice found and fixed: the interpreter used to report the
//      error and then run the next scope and `main` anyway.
//
// Falsifier: with both emitters reverted, every claim that compiles fails at
// `does not yet lower: scope`, and the support-record claim fails first.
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

const work = mkdtempSync(join(tmpdir(), 'es-scopes-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const RUST = detectRustc();
const CC = detectCc();
const SKIP = (!RUST || !CC) && 'needs both a Rust compiler and a C compiler';

/** The interpreter's run, in process: the program's own output and its report. */
async function interpret(src) {
  const ast = parse(src);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], checked.errors.join('; '));
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  try {
    const report = await evaluateProgram(ast, { quiet: true, resolution: 8 });
    return { out: out.join('\n'), err: err.join('\n'), report };
  } finally {
    console.log = log;
    console.error = error;
  }
}

function build(name, src, backend) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  if (backend === 'rust') {
    const path = join(work, `${name}.rs`);
    compileNative(compileRust(ast, { resolution: 8 }), { out: path });
    return path;
  }
  const path = join(work, `${name}.c`);
  buildC(emitC(ast, { resolution: 8 }), { out: path });
  return path;
}

function run(path, env = {}) {
  const r = spawnSync(path, { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status, stdout: r.stdout.trimEnd(), stderr: r.stderr.trimEnd() };
}

const stdoutOf = (path, env = {}) => {
  const r = run(path, env);
  assert.equal(r.status, 0, `${path}: ${r.stderr}`);
  return r.stdout;
};

/** The `{"thermo":…}` document a binary prints when asked for it. */
function binaryThermo(path) {
  const records = stdoutOf(path, { EIG_THERMO: '1' })
    .split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const thermo = records.map((r) => r.thermo).find(Boolean);
  assert.ok(thermo, 'no thermo line in the binary output');
  return thermo;
}

const SITES = ['rebind', 'element', 'field', 'loop_let', 'admit', 'refuse'];

// Programs with no search, compared as text across all three engines. Each one
// is something the interpreter did and the backends did not.
const CORPUS = [
  {
    name: 'source_order',
    src: `scope first {
  print "first"
}
scope second {
  print "second"
}
fn main {
  print "main"
}
`,
  },
  {
    name: 'a_gated_service_inside_the_grant',
    src: `capability net { connect(url) }
service db requires [net] {
  get(k: int) -> int { return k * 2 }
}
scope sandbox {
  capability net
  print db.get(1)
}
scope ungated {
  // A scope with no grant clause holds nothing: authority narrows, it does not
  // inherit (a fn with no 'requires' inherits; a scope does not), so this body
  // may only call what needs no capability.
  print "no grant"
}
fn main {
  print db.get(3)
}
`,
  },
  {
    name: 'the_journal_inside_a_body',
    src: `capability net { connect(url) }
service ledger requires [net] {
  post(k: int) -> int { return k * 2 }
}
scope audited {
  capability net
  admit opening = ledger.post(3)
  print opening
  refuse discarded = ledger.post(4)
  let total: int = opening
  total = total + 1
  print total
  let i: int = 0
  while i < 2 {
    let step: int = i
    total = total + step
    i = i + 1
  }
  print total
}
fn main {
  print "main"
}
`,
  },
  {
    name: 'aggregates_and_iteration',
    src: `record P { x: int, y: real }
scope shapes {
  let p: P = P { x: 1, y: 2.5 }
  p.x = 7
  print p
  let xs: [int; 3] = [4, 5, 6]
  print xs
  let sum: int = 0
  for v in xs {
    sum = sum + v
  }
  print sum
  let copy: [int; 3] = xs
  copy[0] = 99
  print xs
  print copy
}
fn main { print "main" }
`,
  },
  {
    name: 'an_empty_body_and_no_main',
    src: `scope empty { }
scope first {
  print "first"
}
scope second {
  admit f = 2
  print f
}
`,
  },
  {
    name: 'a_search_that_runs_after_main',
    src: `space s { x: int in [1, 2] }
eigenstate {
  space s
  minimize cfg.x
  mode one
}
scope pre {
  print "pre"
}
fn main {
  print "main"
}
`,
  },
];

test('scopes: the support record moved for both backends, and only that row did', () => {
  const ast = parse(CORPUS[0].src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  for (const engine of ['c', 'native']) {
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: nothing left to refuse here`);
    assert.ok(ir.support[engine].lowered.includes('scope'), `${engine}: scope not lowered`);
  }
  // The IR carries the body, not only a statement count: that is what a backend
  // emits from (docs/ESIR-v0.2.md §1.40).
  assert.equal(ir.module.scopes[0].body.length, ir.module.scopes[0].statements);
  assert.equal(ir.module.scopes[0].body[0].k, 'print');
  const matrix = renderSupportMatrix();
  assert.ok(matrix.includes('| `Scope` | lowers |'), 'no lowers row for Scope');
  // What this slice did not touch is still refused by name, one row each.
  for (const [kind, sentence] of [['Provide', 'provide'], ['Observe', 'observe'], ['Fit', 'fit']]) {
    assert.ok(matrix.includes(`| \`${kind}\` | refuses — ${sentence} |`), `${kind} lost its refusal row`);
  }
});

test('scopes: all three engines print the same program', { skip: SKIP }, async () => {
  for (const { name, src } of CORPUS) {
    const interp = await interpret(src);
    assert.deepEqual(interp.report.errors, [], name);
    if (src.includes('eigenstate')) {
      // A search prints an evidence record, and the interpreter's report is a
      // different shape from the backends' JSON (tests/backend_conformance.test.mjs
      // compares those). What this corpus can compare is the program's own
      // output, which precedes the record — and the objective values.
      const rust = stdoutOf(build(name, src, 'rust'));
      const c = stdoutOf(build(name, src, 'c'));
      const programLines = (out) => out.split('\n').filter((l) => !l.startsWith('{'));
      assert.deepEqual(programLines(rust), interp.out.split('\n'), `${name}: rust`);
      assert.deepEqual(programLines(c), interp.out.split('\n'), `${name}: C`);
      const objective = (out) => out.split('\n').filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l))[0].eigenstates.map((e) => e.objectives);
      assert.deepEqual(objective(rust), objective(c), `${name}: objective values`);
      continue;
    }
    const rust = stdoutOf(build(name, src, 'rust'));
    const c = stdoutOf(build(name, src, 'c'));
    assert.equal(rust, interp.out, `${name}: rust disagrees with the interpreter`);
    assert.equal(c, interp.out, `${name}: C disagrees with the interpreter`);
  }
});

test('scopes: a body erases what the interpreter says it erases', { skip: SKIP }, async () => {
  // A scope body is a body: its `admit`, its rebinding, its loop `let` and its
  // `refuse` are charged at the caller's sites, in every engine.
  const src = CORPUS[2].src;
  const interp = await interpret(src);
  const thermo = interp.report.thermo;
  assert.equal(thermo.bits_erased, 450);
  const sites = Object.fromEntries(SITES.map((s) => [s, thermo.erasure_sites[s]]));
  assert.deepEqual(sites, { rebind: 5, element: 0, field: 0, loop_let: 2, admit: 1, refuse: 1 });
  const expected = {
    bits_erased: 450, rebind: 5, element: 0, field: 0, loop_let: 2, admit: 1, refuse: 1, unaccounted: 0,
  };
  for (const backend of ['rust', 'c']) {
    assert.deepEqual(binaryThermo(build(`thermo_${backend}`, src, backend)), expected, backend);
  }
});

test('scopes: the grant is decided before any engine runs', async () => {
  // The checker refuses a call from a body whose grant does not cover the
  // service, naming the scope; the interpreter refuses the same program at run
  // time when it is run unchecked — which is why the emitted program needs no
  // gate of its own.
  const ungranted = `capability net { connect(url) }
service db requires [net] {
  get(k: int) -> int { return k * 2 }
}
scope sandbox {
  print db.get(2)
}
fn main { print "main" }
`;
  const checked = checkProgram(parse(ungranted));
  assert.equal(checked.errors.length, 1);
  assert.match(checked.errors[0], /service 'db' method 'get' requires capability 'net', which scope 'sandbox' does not hold/);
  assert.equal(checked.diagnostics[0].code, 'ES0502');

  const report = await evaluateProgram(parse(ungranted), { quiet: true, resolution: 2 });
  assert.equal(report.errors.length, 1);
  assert.match(String(report.errors[0].message ?? report.errors[0]), /Unbound identifier 'db'/);

  // A scope with no `capability` clause holds nothing: authority narrows, it does
  // not inherit. (A `fn` with no `requires` list inherits its caller's; a scope
  // is the one body that starts from empty.) So the same call is refused there
  // too, and the message names the scope.
  const noGrant = ungranted.replace('scope sandbox {\n  print db.get(2) }', 'scope sandbox {\n  print db.get(2) }');
  assert.equal(noGrant, ungranted);
  const bare = `capability net { connect(url) }
service db requires [net] {
  get(k: int) -> int { return k * 2 }
}
scope bare {
  print db.get(2)
}
`;
  const refused = checkProgram(parse(bare));
  assert.equal(refused.errors.length, 1);
  assert.match(refused.errors[0], /which scope 'bare' does not hold/);
});

test('scopes: a body cannot leak a binding, and one scope is one function', { skip: SKIP }, () => {
  // The checker is the first answer: a name bound inside a scope is not in
  // scope after it, so `main` reading it is ES0201 — no engine ever sees that
  // program.
  const leak = `scope a {
  let inside: int = 1
  print inside
}
fn main { print inside }
`;
  const checked = checkProgram(parse(leak));
  assert.equal(checked.errors.length, 1);
  assert.match(checked.errors[0], /ES0201|unbound identifier 'inside'/);

  // Three scopes may each declare the same name, and `main` may too: the emitted
  // functions are separate, so nothing shadows anything.
  const shadow = `scope a {
  let total: int = 1
  print total
}
scope b {
  let total: int = 2
  print total
}
fn main {
  let total: int = 3
  print total
}
`;
  const ast = parse(shadow);
  assert.deepEqual(checkProgram(ast).errors, []);
  const rust = compileRust(ast, { resolution: 8 });
  const c = emitC(ast, { resolution: 8 });
  // One definition per scope, and one call per scope in `main` — before the
  // user's main body, in source order.
  for (const name of ['a', 'b']) {
    assert.equal((rust.match(new RegExp(`fn eig_scope_${name}\\(\\)`, 'g')) || []).length, 1, `rust ${name}`);
  }
  assert.match(rust, /fn main\(\) \{[\s\S]*eig_scope_a\(\);[\s\S]*eig_scope_b\(\);[\s\S]*eig_user_main\(\);/);
  for (const name of ['a', 'b']) {
    assert.equal((c.match(new RegExp(`static void eig_scope_${name}\\(void\\) \\{`, 'g')) || []).length, 1, `C ${name}`);
  }
  assert.match(c, /int main\(void\) \{[\s\S]*eig_scope_a\(\);[\s\S]*eig_scope_b\(\);[\s\S]*eig_fn_main\(\);/);
});

test('scopes: a runtime failure in a body stops the program in every engine', { skip: SKIP }, async () => {
  // Found by this slice: the interpreter reported the error and then ran the
  // next scope and `main` anyway, so the same broken program printed `after`,
  // `main` there and nothing in the binaries. A failure inside a body is exit 1
  // in all three engines, with the same sentence and nothing after it.
  const src = `scope bad {
  print "bad"
  let xs: [int; 3] = [1, 2, 3]
  let i: int = 3
  print xs[i]
}
scope after {
  print "after"
}
fn main {
  print "main"
}
`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const interp = await interpret(src);
  assert.equal(interp.out, 'bad');
  assert.equal(interp.report.errors.length, 1);
  const sentence = "index 3 is out of bounds for an array of length 3";
  assert.equal(String(interp.report.errors[0]).replace(/^RuntimeError: /, ''), sentence);
  for (const backend of ['rust', 'c']) {
    const got = run(build(`fatal_${backend}`, src, backend));
    assert.equal(got.status, 1, `${backend}: exit status`);
    assert.equal(got.stdout, 'bad', `${backend}: nothing after the failure`);
    assert.equal(got.stderr, sentence, `${backend}: the sentence`);
  }
});
