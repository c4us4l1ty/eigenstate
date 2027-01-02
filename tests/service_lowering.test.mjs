// Services, lowered (docs/ESIR-v0.2.md §1.39).
//
// The interpreter has always run service methods; both native backends refused
// the `service` *declaration* by name, so a program with one was admissible on
// one engine and not the other two. That was a divergence, not a capability
// boundary: the gate that decides whether a call is allowed is the checker's
// (`ES0502` at the call site, before either engine runs), and the interpreter's
// registry answers the same question a second time at run time. Nothing about a
// service is a runtime object — there is no dispatch, and `provide` records an
// intent and returns — so at run time a method call is a call to a body that is
// defined exactly once.
//
// So the lowering is: each method is emitted under a mangled name
// (`eig_svc_<service>_<method>`), and an IR `svcmethod` expression becomes a
// direct call to it. The claims below are the ones that make that a statement
// about the language rather than about two printers:
//
//   1. the support records moved, and only the `Service` row moved;
//   2. all three engines print the same program, over a corpus that covers
//      cross-service calls, mutual recursion between methods, records, arrays,
//      `void` methods and a service call inside a search objective;
//   3. a method's journal entries and erasures are charged identically — a
//      method body is a body, so its sites are the caller's sites;
//   4. the capability gate is still enforced before any engine runs (checker)
//      and again in the interpreter when a program is run unchecked, which is
//      why the backends need no runtime gate;
//   5. the emitted shape is a function defined once and called directly, not a
//      method inlined at every call site.
//
// Falsifier: with both emitters reverted, every claim that compiles fails at
// `does not yet lower: service`, and the support-record claim fails first.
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

const work = mkdtempSync(join(tmpdir(), 'es-services-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const RUST = detectRustc();
const CC = detectCc();
const SKIP = (!RUST || !CC) && 'needs both a Rust compiler and a C compiler';

async function interpret(src) {
  const ast = parse(src);
  const checked = checkProgram(ast);
  assert.deepEqual(checked.errors, [], checked.errors.join('; '));
  const out = [];
  const log = console.log;
  console.log = (...args) => out.push(args.join(' '));
  try {
    const report = await evaluateProgram(ast, { quiet: true, resolution: 8 });
    assert.deepEqual(report.errors, [], src);
    return { out: out.join('\n'), report };
  } finally {
    console.log = log;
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

function stdoutOf(path, env = {}) {
  const r = spawnSync(path, { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(r.status, 0, `${path}: ${r.stderr}`);
  return r.stdout.trimEnd();
}

// Programs with no search, compared as text across all three engines. Each one
// is something the interpreter did and the backends did not.
const CORPUS = [
  {
    name: 'plain',
    src: `service db {
  fn twice(k: int) -> int { return k * 2 }
}
fn main {
  print db.twice(3)
  print db.twice(4) + db.twice(1)
}
`,
  },
  {
    name: 'cross_service_and_mutual_recursion',
    // One service calling another, and two methods of one service calling each
    // other (C needs a prototype for that; Rust does not, so this is where the
    // two emitters could disagree).
    src: `service base {
  fn inc(k: int) -> int { return k + 1 }
}
service top {
  fn dbl(k: int) -> int { return base.inc(k) * 2 }
  fn even(k: int) -> bool { if k <= 0 { return true } return top.odd(k - 1) }
  fn odd(k: int) -> bool { if k <= 0 { return false } return top.even(k - 1) }
}
fn main {
  print top.dbl(2)
  print top.even(4)
  print top.odd(4)
  print base.inc(base.inc(0))
}
`,
  },
  {
    // A method calling a sibling by its bare name. The interpreter resolves that
    // name inside the method's own environment before any global, so the IR
    // lowering does the same; the differential fuzzer is what found this shape
    // (it emitted `get(k)` and rustc could not find `get`).
    name: 'sibling_call_by_bare_name',
    src: `service db {
  get(k: int) -> int { return k * 3 }
  twice(k: int) -> int { return get(k) + get(k) }
  param_shadow(name: int) -> int { return name }
}
fn main {
  print db.get(4)
  print db.twice(2)
  print db.param_shadow(7)
}
`,
  },
  {
    name: 'records_arrays_and_void',
    src: `record P { x: int, y: real }
service shapes {
  fn sum(p: P, k: int) -> real {
    let acc: real = p.y
    acc = acc + 1.5
    return acc * 2.0 + p.x + k
  }
  fn bump(xs: [int; 3]) -> [int; 3] {
    let ys: [int; 3] = xs
    ys[0] = ys[0] + 10
    return ys
  }
  fn show(k: int) { print k }
}
fn main {
  print shapes.sum(P { x: 2, y: 0.5 }, 3)
  let xs: [int; 3] = [1, 2, 3]
  print shapes.bump(xs)
  shapes.show(7)
  print xs
}
`,
  },
  {
    name: 'gated_service_from_a_requires_body',
    src: `capability net { connect(url) }
service clock {
  fn tick(k: int) -> int { return k + 1 }
}
service telemetry requires [net] {
  fn sample(k: int) -> int { return clock.tick(k) * 2 }
}
fn poll(k: int) -> int requires [net] {
  return telemetry.sample(k)
}
fn main {
  print clock.tick(1)
  print poll(3)
  print telemetry.sample(4)
}
`,
  },
  {
    name: 'method_in_a_loop_and_in_a_search_objective',
    // A service call inside a search objective is evaluated by the solver in
    // every engine, not only in `main`.
    src: `service math {
  fn price(k: int) -> real { return k * 1.5 }
  fn scale(x: int, n: int) -> real {
    let total: real = 0.0
    let i: int = 0
    while i < n {
      total = total + math.price(x)
      i = i + 1
    }
    return total
  }
}
space s { n: int in [1, 2] }
eigenstate {
  space s
  minimize math.price(cfg.n)
  mode all
}
fn main {
  print math.scale(2, 3)
}
`,
  },
];

test('services: the support record moved for both backends, and only that row did', () => {
  const src = CORPUS[0].src;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  for (const engine of ['c', 'native']) {
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: nothing left to refuse here`);
    assert.ok(ir.support[engine].lowered.includes('service'), `${engine}: service not lowered`);
  }
  const matrix = renderSupportMatrix();
  for (const engine of ['native (Rust)', 'C']) {
    assert.match(matrix, new RegExp(`\\| \`Service\` \\| lowers \\|`), `${engine}: no lowers row`);
  }
  // The constructs this slice did not touch are still refused by name. (`Scope`
  // has since left this list too, in docs/ESIR-v0.2.md §1.40.)
  for (const [kind, sentence] of [['Provide', 'provide'], ['Observe', 'observe'], ['Fit', 'fit']]) {
    assert.ok(matrix.includes(`| \`${kind}\` | refuses — ${sentence} |`), `${kind} lost its refusal row`);
  }
});

test('services: all three engines print the same program', { skip: SKIP }, async () => {
  for (const { name, src } of CORPUS) {
    const interp = await interpret(src);
    if (src.includes('eigenstate')) {
      // A search prints an evidence record, and the interpreter's report is a
      // different shape from the backends' JSON (that comparison is
      // tests/backend_conformance.test.mjs's job). What this corpus can compare
      // is the program's own output, which precedes the record.
      const programLines = interp.out.split('\n').filter((l) => !l.startsWith('{') && !/^(Eigenstate report|Returns:|  main:|Eigenstates:|  s \[|    guarantee:|Thermo:)/.test(l));
      const rust = stdoutOf(build(name, src, 'rust'));
      const c = stdoutOf(build(name, src, 'c'));
      assert.equal(rust.split('\n')[0], programLines[0], `${name}: rust`);
      assert.equal(c.split('\n')[0], programLines[0], `${name}: c`);
      // The objective values the solver computed through a service call agree.
      const objective = (out) => out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))[0]
        .eigenstates.map((e) => e.objectives);
      assert.deepEqual(objective(rust), objective(c), `${name}: objective values through a method`);
      continue;
    }
    const rust = stdoutOf(build(name, src, 'rust'));
    const c = stdoutOf(build(name, src, 'c'));
    assert.equal(rust, interp.out, `${name}: rust disagrees with the interpreter`);
    assert.equal(c, interp.out, `${name}: C disagrees with the interpreter`);
    assert.equal(c, rust, `${name}: the two backends disagree`);
  }
});

test('services: a method body charges the same bits in every engine', { skip: SKIP }, async () => {
  // A method body is a body: `admit`, a rebinding and an element write inside
  // one are charged at the caller's sites, in all three engines. The interpreter
  // reports them in its record; the binaries print the same JSON document.
  const src = `service journal {
  fn note(k: int) -> int {
    admit seen = k
    let acc: int = k
    acc = acc + 1
    let xs: [int; 2] = [k, k]
    xs[0] = xs[0] + 2
    return acc + xs[0]
  }
}
fn main {
  print journal.note(3)
  refuse rejected = 9
}
`;
  const interp = await interpret(src);
  assert.equal(interp.out, '9');
  const sites = interp.report.thermo.erasure_sites;
  // admit(1 bit) + rebind(64) + element(64) + refuse(1) — the method's three
  // sites are the program's sites, which is what "a body is a body" means.
  assert.equal(sites.admit, 1);
  assert.equal(sites.refuse, 1);
  assert.equal(sites.rebind, 1);
  assert.equal(sites.element, 1);
  const expected = JSON.stringify({
    thermo: { bits_erased: 130, rebind: 1, element: 1, field: 0, loop_let: 0, admit: 1, refuse: 1, unaccounted: 0 },
  });
  for (const backend of ['rust', 'c']) {
    const path = build(`thermo_${backend}`, src, backend);
    const out = stdoutOf(path, { EIG_THERMO: '1' }).split('\n');
    assert.equal(out[0], '9', `${backend}: program output`);
    assert.equal(out[out.length - 1], expected, `${backend}: erasure line`);
  }
});

test('services: a sibling call is a service call, in the IR and in the effect fold', async () => {
  // Inside `db.outer`'s body a bare `inner(k)` names `db.inner` (the interpreter
  // looks in the method's own environment first). Two things depended on that
  // being one resolution: the lowering (which would otherwise emit a call to a
  // function that does not exist) and the effect fold (§1.38), which would
  // otherwise drop the `print` inside a sibling from every caller's closure.
  const src = `service db {
  inner(k: int) -> int { print k  return k }
  outer(k: int) -> int { return inner(k) + 1 }
}
fn main {
  print db.outer(1)
}
`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const methods = buildEsir(ast, { checked: true }).module.services[0].methods;
  const inner = methods.find((m) => m.name === 'inner');
  const outer = methods.find((m) => m.name === 'outer');
  assert.deepEqual(inner.effects, ['print']);
  // The sibling edge is a service call in the IR, and the fold carries `print`.
  assert.deepEqual(outer.effects, []);
  assert.deepEqual(outer.effectsClosure, ['print']);
  // The same body is emitted as a direct call to the sibling's mangled name.
  const rust = compileRust(ast, { resolution: 8 });
  assert.match(rust, /fn eig_svc_db_outer\(k: i64\) -> i64 \{\n    return eig_int_add\(eig_svc_db_inner\(k\), 1i64\);/);
  // And the program runs the same in every engine: the `print` inside the
  // sibling happens under the caller's trace, as the interpreter always had it.
  const interp = await interpret(src);
  assert.equal(interp.out, '1\n2');
  assert.equal(stdoutOf(build('sibling_rust', src, 'rust')), interp.out);
  assert.equal(stdoutOf(build('sibling_c', src, 'c')), interp.out);
});

test('services: the capability gate is decided before any engine runs', async () => {
  // The checker refuses an ungated call (ES0502), and the interpreter refuses
  // the same program a second time at run time when it is run *unchecked* —
  // which is why the backends need no runtime gate of their own.
  const ungated = `capability net { connect(url) }
service telemetry requires [net] {
  fn sample(k: int) -> int { return k * 2 }
}
fn ungated(k: int) -> int requires [] {
  return telemetry.sample(k)
}
fn main {
  print ungated(3)
}
`;
  const checked = checkProgram(parse(ungated));
  assert.equal(checked.errors.length, 1);
  assert.match(checked.errors[0], /service 'telemetry' method 'sample' requires capability 'net', which function 'ungated' does not hold/);
  assert.equal(checked.diagnostics[0].code, 'ES0502');

  const report = await evaluateProgram(parse(ungated), { quiet: true, resolution: 2 });
  assert.equal(report.errors.length, 1);
  assert.match(String(report.errors[0].message ?? report.errors[0]),
    /service 'telemetry' requires capability 'net', which is not held here/);
});

test('services: the emitted shape is one function per method, and a direct call', { skip: SKIP }, () => {
  const src = CORPUS[1].src;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const rust = compileRust(ast, { resolution: 8 });
  const c = emitC(ast, { resolution: 8 });
  // Rust: one definition per method, called by name.
  for (const fn of ['eig_svc_base_inc', 'eig_svc_top_dbl', 'eig_svc_top_even', 'eig_svc_top_odd']) {
    assert.equal((rust.match(new RegExp(`fn ${fn}\\(`, 'g')) || []).length, 1, `${fn} definition count`);
  }
  assert.match(rust, /eig_svc_base_inc\(/);
  assert.match(rust, /eig_svc_top_dbl\(/);
  // C: a prototype and one definition, both `static` (no link-time symbol) —
  // the prototype is what lets two methods of one service call each other.
  assert.equal((c.match(/static int64_t eig_svc_base_inc\(/g) || []).length, 2,
    'C wants a prototype before a use: one prototype, one definition');
  assert.match(c, /static int64_t eig_svc_top_dbl\(int64_t k\)/);
  // Each mutually recursive method's `return <other>(...)` appears exactly
  // once: that is the body, and what the other side emits is a call to it.
  assert.equal(c.split('return eig_svc_top_odd(').length - 1, 1, 'the call inside `even`');
  assert.equal(c.split('return eig_svc_top_even(').length - 1, 1, 'the call inside `odd`');
});

test('services: a method is not inlined into its call sites', { skip: SKIP }, async () => {
  // Three calls, one body: the count in the emitted source is the claim, and the
  // engine's output is the check that the calls actually reach it.
  const src = `service s {
  fn mark(k: int) -> int {
    print k
    return k + 1
  }
}
fn main {
  print s.mark(1)
  print s.mark(2)
  print s.mark(3)
}
`;
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const rust = compileRust(ast, { resolution: 8 });
  assert.equal((rust.match(/fn eig_svc_s_mark\(/g) || []).length, 1);
  assert.equal((rust.match(/eig_svc_s_mark\(/g) || []).length, 4, 'three calls plus the definition');
  const interp = await interpret(src);
  assert.equal(interp.out, '1\n2\n2\n3\n3\n4');
  assert.equal(stdoutOf(build('inline_rust', src, 'rust')), interp.out);
  assert.equal(stdoutOf(build('inline_c', src, 'c')), interp.out);
});
