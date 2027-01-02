// `admit` and `refuse`, lowered (docs/ESIR-v0.2.md §1.35).
//
// The two journal primitives of docs/SYNTAX-v0.2.md §4.3 were the last
// statements whose meaning existed only in the interpreter: both native backends
// refused them **by name** ("the native backend does not yet lower: admit"), so
// a program that used one had no binary at all. Refusing by name is honest, but
// it left the accounting one-sided — src/runtime.mjs has charged an admission and
// a refusal since erasure accounting existed (`recordErasure(1, T, 'admit')`),
// and `erasure_sites` has carried keys for both, while no binary could ever
// report them.
//
// What both backends now emit, and what this file holds them to:
//
//   * `admit x = e` binds `x` — the checker lets the rest of the body use it, so
//     the emitted declaration is an ordinary local — and charges **one bit**, at
//     site `admit`;
//   * `refuse x = e` evaluates `e` for its effects and binds **nothing** (the
//     checker refuses a later use of `x`, so no engine has to invent a value),
//     and charges **one bit**, at site `refuse`;
//   * neither is charged the width of the value. An admission is a statement
//     about knowledge, not about storage: `admit n = 7` costs one bit and
//     `admit p = P { x: 1, y: 2.0 }` costs one bit too, while *rebinding* a
//     record costs 128 (the `rebind` rows of tests/erasure_parity.test.mjs).
//     The contrast below pins that the accounting is not "1 for everything";
//   * an `admit` in a loop body is charged once per execution and gets no
//     `loop_let` slot: that rule is a rule about `let` statements, applied per
//     statement kind by src/runtime.mjs.
//
// The regression this file is for: on the previous commit every program below
// failed to compile, so the agreement, the one-bit claim and the erasure
// document had nothing to compare against.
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

const work = mkdtempSync(join(tmpdir(), 'es-admission-'));
test.after(() => rmSync(work, { recursive: true, force: true }));
const RUST = detectRustc();
const CC = detectCc();
const SKIP = (!RUST || !CC) && 'needs both a Rust compiler and a C compiler';

/** Programs both binaries build, and what all three engines must print. */
const CORPUS = [
  {
    name: 'int_and_real',
    src: `fn main {
  admit y = 2 * 3
  print y
  admit z = 1.5
  print z
  refuse w = 4 + 4
  print 9
}
`,
    // `refuse` binds nothing — `print w` would be `ES0201` — so the program
    // prints the admitted values and a literal after the refusal.
    out: '6\n1.5\n9',
    bits: 2 + 1,
    sites: { admit: 2, refuse: 1 },
  },
  {
    name: 'record_string_bool',
    // An admission of a record, a string and a bool: the declaration has to
    // carry each type, and each still costs one bit.
    src: `record P { x: int, y: real }
fn main {
  admit p = P { x: 1, y: 2.0 }
  print p.x + p.y
  admit s = "hi"
  print s
  admit b = true
  print b
}
`,
    out: '3\nhi\ntrue',
    bits: 3,
    sites: { admit: 3, refuse: 0 },
  },
  {
    name: 'admitting_then_rebinding',
    // The admitted name is a local like any other: the body may rebind it, and
    // the rebinding is a destroy-site of its own (64 bits, `rebind`).
    src: `fn main {
  admit y = 1
  print y
  y = 5
  print y
}
`,
    out: '1\n5',
    bits: 1 + 64,
    sites: { admit: 1, refuse: 0 },
  },
  {
    name: 'admit_in_loop',
    src: `fn main {
  let i: int = 0
  while i < 3 {
    admit q = i * 2
    print q
    i = i + 1
  }
}
`,
    out: '0\n2\n4',
    bits: 3 + 3 * 64,
    sites: { admit: 3, refuse: 0 },
  },
  {
    name: 'refuse_keeps_effects',
    // A refusal evaluates its expression — the call prints — and binds nothing.
    src: `fn speak(k: int) -> int {
  print k
  return k * 2
}
fn main {
  refuse r = speak(5)
  print 1
}
`,
    out: '5\n1',
    bits: 1,
    sites: { admit: 0, refuse: 1 },
  },
  {
    name: 'statements_inside_a_function',
    // Admissions and refusals inside a `fn` body, called twice: the charges
    // follow the executions, not the source (2 admits, 3 refusals).
    src: `fn speak(k: int) -> int {
  print k
  return k * 2
}
fn twice(k: int) -> int {
  admit m = k * 3
  refuse r = speak(k)
  return m
}
fn main {
  refuse x = speak(7)
  print twice(2)
  print twice(4)
}
`,
    out: '7\n2\n6\n4\n12',
    bits: 5,
    sites: { admit: 2, refuse: 3 },
  },
  {
    name: 'admit_in_a_for_loop',
    src: `fn main {
  let total: int = 0
  for i in 0..2 {
    admit d = i + i
    total = total + d
  }
  print total
}
`,
    out: '6',
    bits: 3 + 3 * 64,
    sites: { admit: 3, refuse: 0 },
  },
];

// The interpreter nests the sites under `erasure_sites` in its report; a binary
// prints them at the top level of the `thermo` document. Same counts, two shapes.
const sites = (t) => {
  const s = t.erasure_sites || t;
  return { admit: s.admit, refuse: s.refuse };
};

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
    return { out: out.join('\n'), thermo: report.thermo };
  } finally {
    console.log = log;
  }
}

/** The `{"thermo":...}` line a binary prints when asked, and its own stdout. */
function binaryReport(path) {
  const r = spawnSync(path, { encoding: 'utf8', env: { ...process.env, EIG_THERMO: '1' } });
  assert.equal(r.status, 0, `${path}: ${r.stderr}`);
  const lines = r.stdout.split('\n').map((l) => l.trim());
  const thermo = lines.filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l)).map((rec) => rec.thermo).find(Boolean) || null;
  return { out: lines.filter((l) => l && !l.startsWith('{')).join('\n'), thermo };
}

function rustBinary(name, src) {
  const path = join(work, `${name}.rust`);
  compileNative(compileRust(parse(src), { resolution: 8 }), { out: path });
  return path;
}

function cBinary(name, src) {
  const path = join(work, `${name}.c`);
  buildC(emitC(parse(src), { resolution: 8 }), { out: path });
  return path;
}

test('admission: the support record moved for both backends, and nothing else did', () => {
  const ast = parse(CORPUS[0].src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const ir = buildEsir(ast, { checked: true });
  for (const engine of ['c', 'native']) {
    // The program-specific record: nothing in this file is refused any more.
    assert.deepEqual(ir.support[engine].refused, [], `${engine}: nothing left to refuse here`);
    assert.ok(ir.support[engine].lowered.includes('admit'), `${engine}: admit not lowered`);
    assert.ok(ir.support[engine].lowered.includes('refuse'), `${engine}: refuse not lowered`);
  }
  // The static table (the one `compile --support` prints and CI checks against
  // docs/SUPPORT-MATRIX.md): the two rows are gone, and the rows this slice did
  // not touch are still there. `race`/`par` left that table with
  // docs/ESIR-v0.2.md §1.36, which is why they are not in this list.
  const matrix = renderSupportMatrix();
  for (const kind of ['Admit', 'Refuse', 'admit', 'refuse']) {
    assert.ok(!matrix.includes(`| \`${kind}\` | refuses`), `${kind} still has a refusal row`);
  }
  // `Service` left this list with docs/ESIR-v0.2.md §1.39: a service is a named
  // group of methods with a checker-enforced capability gate, so both backends
  // emit the methods and call them directly (tests/service_lowering.test.mjs).
  // `Scope` left this list with docs/ESIR-v0.2.md §1.40 (its body is emitted as a
  // function called before the user's `main`); the three intent statements are
  // the whole remaining refusal set.
  for (const [kind, sentence] of [['Provide', 'provide'], ['Observe', 'observe'], ['Fit', 'fit']]) {
    assert.ok(matrix.includes(`| \`${kind}\` | refuses — ${sentence} |`), `${kind} lost its refusal row`);
  }
});

test('admission: an admission is one bit whatever the value\'s width', async () => {
  const admitted = await interpret(`record P { x: int, y: real }
fn main {
  admit n = 7
  admit p = P { x: 1, y: 2.0 }
  print n + p.x
}
`);
  assert.equal(admitted.thermo.erasure_sites.admit, 2);
  assert.equal(admitted.thermo.bits_erased, 2, 'a 64-bit int and a 128-bit record: two bits');

  // The contrast: destroying a record with a rebinding *is* charged its declared
  // width, so the one-bit rule is a choice about admissions, not a global
  // "everything costs one".
  const rebind = await interpret(`record P { x: int, y: real }
fn main {
  let p: P = P { x: 1, y: 2.0 }
  p = P { x: 3, y: 4.0 }
  print p.x
}
`);
  assert.equal(rebind.thermo.erasure_sites.admit, 0);
  assert.equal(rebind.thermo.erasure_sites.rebind, 1);
  assert.equal(rebind.thermo.bits_erased, 128, 'a rebinding of a record costs its width');
});

test('admission: `refuse` binds no name, and the checker is where that is decided', () => {
  const report = checkProgram(parse(`fn main {
  refuse x = 1
  print x
}
`));
  assert.equal(report.errors.length, 1, JSON.stringify(report.diagnostics));
  assert.equal(report.diagnostics.length, 1);
  assert.equal(report.diagnostics[0].code, 'ES0201');
  assert.equal(report.diagnostics[0].message, "unbound identifier 'x'");

  // The IR agrees: the statement carries the name as a label and nothing binds
  // it, so an emitter that ignored the statement could not emit a dangling
  // reference — and an emitter that honours it emits the evaluation only.
  const ast = parse(`fn main {
  admit y = 1
  refuse x = 2
  print y
}
`);
  assert.deepEqual(checkProgram(ast).errors, []);
  const body = buildEsir(ast, { checked: true }).module.transforms.find((t) => t.name === 'main').body;
  assert.equal(body[0].k, 'admit');
  assert.deepEqual(Object.keys(body[0]).sort(), ['e', 'k', 'name']);
  assert.equal(body[1].k, 'refuse');
  assert.deepEqual(Object.keys(body[1]).sort(), ['e', 'k', 'name']);
});

test('admission: the emitted sources charge one bit at the named sites', () => {
  // A program with one of each, so both charge sites appear in both artifacts.
  const src = `fn main {
  admit y = 1
  refuse x = 2
  print y
}
`;
  const checked = parse(src);
  assert.deepEqual(checkProgram(checked).errors, []);
  const c = emitC(checked, { resolution: 8 });
  assert.match(c, /eig_thermo_admit_bits \+= 1u; eig_thermo_admit_sites \+= 1;/);
  assert.match(c, /eig_thermo_refuse_bits \+= 1u; eig_thermo_refuse_sites \+= 1;/);
  // The C declaration is the admitted name's type, so the rest of the body can
  // use it exactly as it could use a `let`.
  assert.match(c, /int64_t y = 1LL;/);
  // A refusal has no declaration at all — the checker already decided `x` does
  // not exist, so declaring it here would invent a value.
  assert.ok(!/int64_t x\b/.test(c), 'a refused name must not be declared');

  const rust = compileRust(parse(src), { resolution: 8 });
  assert.match(rust, /eig_thermo_charge\(4, 1u64\)/, 'admit is site 4 in the emitted Rust');
  assert.match(rust, /eig_thermo_charge\(5, 1u64\)/, 'refuse is site 5 in the emitted Rust');
  assert.match(rust, /let mut y: i64 = 1i64;/);
  // The printed document names both sites, so a reader can see what a count
  // means without reading the emitter.
  assert.match(rust, /\\"admit\\":\{\},\\"refuse\\":\{\}/);
  assert.match(c, /\\"admit\\":%llu,\\"refuse\\":%llu/);
});

test('admission: the three engines print the same program and the same erasure document', { skip: SKIP }, async () => {
  for (const item of CORPUS) {
    const interp = await interpret(item.src);
    assert.equal(interp.out, item.out, `${item.name}: interpreter stdout`);
    assert.equal(interp.thermo.bits_erased, item.bits, `${item.name}: interpreter bits`);
    assert.deepEqual(sites(interp.thermo), item.sites, `${item.name}: interpreter sites`);

    const rust = binaryReport(rustBinary(item.name, item.src));
    const c = binaryReport(cBinary(item.name, item.src));
    for (const [engine, got] of [['rust', rust], ['c', c]]) {
      assert.equal(got.out, item.out, `${item.name}: ${engine} stdout`);
      assert.equal(got.thermo.bits_erased, item.bits, `${item.name}: ${engine} bits`);
      assert.deepEqual(sites(got.thermo), item.sites, `${item.name}: ${engine} sites`);
      assert.equal(got.thermo.unaccounted, 0, `${item.name}: ${engine} unaccounted`);
    }
    // The documents carry the same keys, in the same order: an admission is
    // visible in the same place in every engine, which is the point of lowering
    // it rather than dropping it.
    assert.deepEqual(Object.keys(c.thermo), Object.keys(rust.thermo));
  }
});
