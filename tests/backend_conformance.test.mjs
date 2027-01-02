// The backend conformance kit: one table of obligations, run against every
// backend that exists.
//
// ESIR-v0.2 §1.9 claimed a backend could be written against the IR alone, and
// the only evidence was a test that emptied the AST while re-running the *same*
// backend. A second backend is the real test of that claim, and a second backend
// is only worth having if it can be checked the same way as the first. So the
// obligations live here once, and a new backend joins by adding one line to
// BACKENDS: what it lowers must agree with the interpreter (field by field), what
// it refuses must say so by name, and two runs must produce the same bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR for codegen (ARCHITECTURE-v1 §5)
import { BACKENDS as BACKEND_DESCRIPTORS } from '../src/codegen/backend.mjs';
import { backendRefusals } from '../src/esir.mjs';
import { intArithmeticMessage, intModuloMessage, intRangeMessage } from '../src/int-range.mjs';
import { indexBoundsMessage } from '../src/array-bounds.mjs';
import { nonCanonicalNumbers } from './record_text.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-conformance-'));
process.on('exit', () => { try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ } });

// The kit runs over the §7 backend descriptors (src/codegen/backend.mjs), so
// a third backend joins the conformance table by adding one descriptor there.
// The kit's `name` is the ESIR support key (`native`/`c`): that is what
// `backendRefusals` selects on and what `provenance.backend` reports.
const BACKENDS = Object.values(BACKEND_DESCRIPTORS).map((d) => ({
  name: d.supportKey,
  toolchain: d.detect,
  emit: (ast, opts) => d.emit(ast, opts),
  build: (src, out) => d.build(src, { out }),
  available: () => Boolean(d.detect()),
}));

let counter = 0;
function buildRecord(backend, src, resolution = 8) {
  const name = `${backend.name}${counter++}`;
  const ast = parse(src);
  const cSrc = backend.emit(ast, { source: `${name}.es`, resolution });
  const { binary } = backend.build(cSrc, join(workDir, name));
  return execFileSync(binary, { encoding: 'utf8' });
}

function records(stdout) {
  return stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
}

/** What any backend must reproduce, independent of its own record shape. */
function shared(rec) {
  const first = rec.eigenstates && rec.eigenstates[0];
  return {
    total: rec.total,
    considered: rec.considered,
    admissible: rec.admissible,
    returned: rec.returned,
    strategy: rec.strategy,
    guarantee: rec.guarantee,
    sample: rec.sample,
    configs: (rec.eigenstates || []).map((e) => e.config),
    objectives: (rec.eigenstates || []).map((e) => e.objectives),
    constraint_results: first
      ? (first.constraint_results ?? first.evidence?.constraint_results)
      : null,
    lineageKey: rec.lineage?.key,
  };
}

const PROGRAMS = {
  'an integer space, mode one': `
    space s { n: int in [0, 10] m: int in [0, 4] }
    constraint small { cfg.m <= 3 }
    eigenstate { space s subject to [small] minimize (cfg.n - 3) * (cfg.n - 3) + cfg.m as err strategy grid mode one }`,
  'a real space, mode all with a limit': `
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    constraint inside { cfg.x * cfg.x + cfg.y <= 0.6 }
    eigenstate { space s subject to [inside] minimize cfg.x * cfg.x + cfg.y as err strategy grid mode all limit 3 }`,
  'an enum dimension': `
    space s { kind: enum { fast, exact } x: real in [0.0, 2.0] }
    constraint want_exact { cfg.kind == exact }
    eigenstate { space s subject to [want_exact] minimize (cfg.x - 1.5) * (cfg.x - 1.5) as err strategy grid mode one }`,
  'a profile and a pareto front': `
    profile bench { margin: real = 0.005 }
    space plate { thickness: real in [0.05, 0.30] width: real in [0.02, 0.15] }
    constraint stiff { cfg.thickness * cfg.thickness * cfg.thickness * cfg.width >= 0.001 }
    constraint wide_enough { cfg.width - profile.margin >= 0.02 }
    eigenstate {
      space plate
      profile bench
      subject to [stiff, wide_enough]
      minimize cfg.thickness * cfg.thickness * cfg.width as price
      maximize cfg.thickness * cfg.thickness * cfg.thickness * cfg.width as stiffness
      strategy grid
      mode pareto
      limit 4
    }`,
  'functions in the objective and a constraint': `
    fn sq(a: real) -> real { return a * a }
    fn near(x: real) -> bool { return sq(x - 0.5) <= 0.06 }
    space s { x: real in [0.0, 1.0] }
    constraint centred { near(cfg.x) }
    eigenstate { space s subject to [centred] minimize sq(cfg.x) as err strategy grid mode one }`,
  'records through functions (params, returns, call-result fields)': `
    record Point { x: real, y: real }
    fn shifted(p: Point, k: real) -> Point { return Point { x: p.x + k, y: p.y * 2.0 } }
    fn score(p: Point, k: real) -> real {
        let q: Point = shifted(p, k)
        return q.x * q.x + q.y * q.y + shifted(p, k).y
    }
    space s { k: real in [0.0, 2.0] }
    constraint bounded { score(Point { x: 1.0, y: 2.0 }, cfg.k) <= 80.0 }
    eigenstate { space s subject to [bounded] minimize score(Point { x: 1.0, y: 2.0 }, cfg.k) as err strategy grid mode one }`,
  'a law, which enters the IR as a constraint': `
    space s { x: real in [0.0, 1.0] y: real in [0.0, 1.0] }
    law margin { invariant { cfg.y >= cfg.x } }
    eigenstate { space s subject to [margin] minimize (cfg.x - 0.5) * (cfg.x - 0.5) as err strategy grid mode one }`,
  // A certified search over a transcendental (docs/ESIR-v0.2.md §1.42). The
  // certificate is a record like any other here — the *bounds* are compared in
  // tests/certify_c.test.mjs — so what this row adds is the obligation: a backend
  // that certifies `exp` at all must certify the same configuration, for the same
  // reason, at the same tolerance.
  'a certified search over a sine and an exponential': `
    space s { x: real in [0.5, 2.5] }
    eigenstate {
        space s
        minimize exp(-cfg.x) + sin(cfg.x) as f
        strategy certify 0.001
        mode one
    }`,
  // A *constrained* certified search (docs/ESIR-v0.2.md §1.43). Narrowing is
  // where a certificate can quietly stop being one: a backend that samples the
  // root box without narrowing it first evaluates points the interpreter never
  // evaluates, and every number in the record moves while the status still says
  // `certified_optimal`. This row is that obligation — the returned
  // configuration, the region count and the (proven) gap — and the counter-level
  // comparison lives in tests/certify_c.test.mjs.
  'a certified search under a constraint': `
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint lower { cfg.x + cfg.y >= 1.1 }
    constraint prod { cfg.x * cfg.y >= 0.05 }
    eigenstate {
        space s
        subject to [lower, prod]
        minimize (cfg.x - 0.9) * (cfg.x - 0.9) + (cfg.y - 0.2) * (cfg.y - 0.2) as err
        strategy certify 0.0001
        mode one
    }`,
  // A quotient inside a constraint (docs/ESIR-v0.2.md §1.46): the enclosure of
  // the division node decides how far the inverse rule may narrow, so a backend
  // that encloses it as a whole line proves the same bound from a different run.
  'a certified search under a quotient': `
    space s { x: real in [0.5, 2.0]  y: real in [1.0, 4.0] }
    constraint half { cfg.x / cfg.y <= 0.5 }
    eigenstate {
        space s
        subject to [half]
        minimize abs(cfg.x - 1.0) + abs(cfg.y - 2.0) as err
        strategy certify 0.001 2000
        mode one
    }`,
  // A certified search that *reads a profile* (docs/ESIR-v0.2.md §1.44). The
  // record is a compile-time constant, so its enclosure is a point — a backend
  // that enclosed it as an interval, or refused it, would disagree here.
  'a certified search over a profile read': `
    profile p { alpha: real = 0.5  k: int = 3 }
    space s { x: real in [0.0, 1.0]  y: real in [0.0, 1.0] }
    constraint lower { profile.alpha * (cfg.x + cfg.y) >= 0.6 }
    eigenstate {
        space s
        profile p
        subject to [lower]
        minimize profile.alpha * (cfg.x - 0.2) * (cfg.x - 0.2) + (cfg.y - 0.2) * (cfg.y - 0.2) as err
        strategy certify 0.0001
        mode one
    }`,
  // A layout dimension is a storage choice, so a backend that lowered it as a
  // plain enum would agree on every number and still be wrong (docs/ESIR-v0.2.md
  // §1.41). The record below is what the interpreter says, so a backend that
  // skipped the AoS branch entirely — or decoded it with a different stride —
  // still has to reproduce the same six configurations.
  'a layout searched as a representation': `
    space grid {
        x: int in [0, 2]
        layout: layout { aos, soa }
    }
    constraint non_negative { cfg.x >= 0 }
    eigenstate {
        space grid
        subject to [non_negative]
        minimize cfg.x as x
        strategy grid
        mode all
    }`,
};

// Array slice 2: value semantics for aggregates is an obligation every backend
// shares. A record or a string copied into a second binding must stay usable,
// and an array whose element is a record, a string or another array must be
// copied at the same three boundaries the interpreter copies it at (bind, call,
// return). These are *non-search* programs, so the obligation is stdout equality
// rather than the evidence record the kit compares above — the same standard,
// applied to the part of the language the search kit does not reach.
const VALUE_PROGRAMS = {
  // A service is a named group of methods with a checker-enforced capability
  // gate, not a runtime object (docs/ESIR-v0.2.md §1.39): the methods are
  // emitted once and called directly. The interpreter ran them all along, so
  // "the same program prints the same lines" is the obligation that was
  // missing, and it covers the two shapes a printer could get wrong — one
  // service calling another, and two methods of one service calling each other
  // (which C needs a prototype for).
  'a service called across services and recursively': `
    service base {
        fn inc(k: int) -> int { return k + 1 }
    }
    service top {
        fn dbl(k: int) -> int { return base.inc(k) * 2 }
        fn quad(k: int) -> int { return dbl(k) }
        fn even(k: int) -> bool { if k <= 0 { return true } return top.odd(k - 1) }
        fn odd(k: int) -> bool { if k <= 0 { return false } return top.even(k - 1) }
    }
    fn main {
        print top.dbl(2)
        print top.quad(3)
        print top.even(4)
        print top.odd(4)
        print base.inc(base.inc(0))
    }`,
  // The gate is the checker's (ES0502 at the call site), and the interpreter
  // checks it again at run time; the emitted program has no gate to check,
  // which is only sound because both of those fail closed.
  'a gated service called from a body that holds the capability': `
    capability net { connect(url) }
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
    }`,
  // A scope is the one executable top-level block (docs/ESIR-v0.2.md §1.40):
  // its body runs before `main`, in source order, with the grant the checker used
  // to check it. The interpreter ran these all along, so "the same lines" is the
  // obligation that was missing — and the gated call is the point of the grant.
  'a granted scope body before main': `
    capability net { connect(url) }
    service db requires [net] {
        get(k: int) -> int { return k * 2 }
    }
    scope audited {
        capability net
        admit opening = db.get(3)
        print opening
        let i: int = 0
        while i < 2 {
            let step: int = i
            print opening + step
            i = i + 1
        }
    }
    scope plain {
        print "plain"
    }
    fn main {
        print db.get(4)
    }`,
  'a record copied and then both used': `
    record Point { x: real, y: real }
    fn shift(p: Point, d: real) -> Point { return Point { x: p.x + d, y: p.y } }
    fn main {
        let a: Point = Point { x: 1.0, y: 2.5 }
        let b: Point = a
        print a.x
        print b.y
        print shift(b, 3.0).x
        print a.x
    }`,
  'a string copied and then both used': `
    fn main {
        let a: string = "hello"
        let b: string = a
        print a
        print b
        print a
    }`,
  'an array of records through a call': `
    record Cell { v: real, hits: int }
    fn total(cs: [Cell; 3]) -> real {
        let s: real = 0.0
        let i: int = 0
        while i < 3 { s = s + cs[i].v i = i + 1 }
        return s
    }
    fn main {
        let cs: [Cell; 3] = [Cell { v: 1.5, hits: 2 }, Cell { v: 2.5, hits: 0 }, Cell { v: 3.0, hits: 7 }]
        let copy: [Cell; 3] = cs
        copy[1] = Cell { v: 42.5, hits: 99 }
        cs[2] = Cell { v: cs[0].v + 0.25, hits: cs[1].hits }
        print total(cs)
        print total(copy)
        print cs[2].v
        print copy[1].v
    }`,
  'an array of strings, written and copied': `
    fn main {
        let s: [string; 3] = ["alpha", "beta", "gamma"]
        s[1] = s[0]
        print s[1]
        print s[2]
        let t: [string; 3] = s
        t[0] = "omega"
        print s[0]
        print t[0]
    }`,
  'a nested array copied and rewritten by row': `
    fn main {
        let g: [[int; 2]; 3] = [[1, 2], [3, 4], [5, 6]]
        print g[1][0]
        let h: [[int; 2]; 3] = g
        h[0] = [9, 8]
        print g[0][0]
        print h[0][0]
        print g[2][1]
    }`,
  // A `task` carries no concurrency semantics: the checker binds it in the same
  // branch as a `fn` and both kinds reach the IR as transforms, so "a task is a
  // function" is an obligation every backend shares, not a feature of one
  // (docs/ESIR-v0.2.md §1.30). The C backend refused it by name until this row
  // existed, which made the same program admissible on two engines and not the
  // third.
  // An `int` is an integer with one range and one zero (docs/ESIR-v0.2.md
  // §1.31): the three builtins that return one have to agree on the tie rule,
  // on `-0` and on what has no int value.
  'the int-typed builtins, at their edges': `
    fn main {
        print round(0.5)
        print round(0.0 - 0.5)
        print round(0.0 - 1.5)
        print round(0.49999999999999994)
        print ceil(0.0 - 0.5)
        print floor(0.0 - 0.0)
        print floor(9007199254740991.0)
        print round(4503599627370495.5)
    }`,
  // An `int` is exact in the range §1.31 gave it, and `+`/`-`/`*` have to stay
  // inside it: the interpreter's answer for a product past 2^53 was a double the
  // type does not have, Rust's was a build failure and C's a wrapped i64
  // (docs/ESIR-v0.2.md §1.32).
  'int arithmetic at the edge of its range': `
    fn main {
        print 3 * 4 + 2
        print 94906265 * 94906265
        print 9007199254740990 + 1
        print 9007199254740991 - 9007199254740991
        print 9007199254740991 % 7
        let n: int = 4000000000
        let m: int = 2000000
        print n * m
        print n - m * 2
    }`,
  // An index outside the array is a refusal in every engine (docs/ESIR-v0.2.md
  // §1.33): the interpreter reported it, Rust `panic!`ed and C read past the
  // struct. The in-range forms are the corpus here; the failure has its own
  // obligation below, as every refusal in this kit does.
  'array subscripts in every position': `
    record P { xs: [int; 2], k: int }
    fn at(a: [int; 3], i: int) -> int { return a[i] }
    fn main {
        let m: [[int; 2]; 3] = [[1, 2], [3, 4], [5, 6]]
        let i: int = 1
        let j: int = 1
        print m[i][j]
        m[i][j] = 9
        print m[i][j]
        let p: P = P { xs: [7, 8], k: 0 }
        p.xs[1] = 5
        print p.xs[1]
        let a: [int; 3] = [1, 2, 3]
        a[0] = a[1] + 1
        print a[0]
        print at(a, 2)
        let k: int = 0
        while k < 3 { a[k] = a[k] * 10  k = k + 1 }
        print a[0]
        print a[2]
    }`,
  // `min`/`max` on reals are the IEEE 754 minimum/maximum numbers, which is what
  // the interpreter does: NaN propagates and -0 orders below +0
  // (docs/ESIR-v0.2.md §1.34). A backend that lowers them to a comparison, or to
  // `f64::min`, answers differently for the zeroes and for NaN — and those are
  // values, not failures, so they belong in this corpus.
  'min and max at the ends of the real line': `
    fn main {
        print min(0.0 / 0.0, 1.0)
        print min(1.0, 0.0 / 0.0)
        print max(0.0 / 0.0, 1.0)
        print min(0.0, 0.0 * (0.0 - 1.0))
        print min(0.0 * (0.0 - 1.0), 0.0)
        print max(0.0, 0.0 * (0.0 - 1.0))
        print max(0.0 * (0.0 - 1.0), 0.0)
        print min(1.0 / 0.0, 2.0)
        print max(0.0 - 1.0 / 0.0, 2.0)
        print min(3, 7)
        print max(1.5, 2)
    }`,
  'a task in every position a function can take': `
    record Point { x: real, y: real }
    capability net { connect(url) }
    task norm2(p: Point) -> real { return p.x * p.x + p.y * p.y }
    task shift(p: Point, k: real) -> Point { return Point { x: p.x + k, y: p.y + k } }
    task fact(n: int) -> int {
        if n <= 1 { return 1 }
        return n * fact(n - 1)
    }
    task label(url: string) requires [net] -> int { return len(url) }
    fn main {
        let q: Point = shift(Point { x: 1.5, y: 2.5 }, 1.0)
        print norm2(q)
        print q
        print fact(6)
        print label("abcd")
    }`,
  'a record holding an array': `
    record Bag { xs: [real; 3], tag: int }
    fn bump(b: Bag) -> real { return b.xs[0] + b.xs[2] }
    fn main {
        let g: Bag = Bag { xs: [1.0, 2.0, 3.0], tag: 4 }
        let h: Bag = g
        h = Bag { xs: [9.0, 8.0, 7.0], tag: 5 }
        print g.xs[0]
        print h.xs[0]
        print bump(g)
    }`,
  // `admit` binds and `refuse` does not (docs/ESIR-v0.2.md §1.35): the statement
  // was interpreter-only, so a backend could refuse it by name and still pass
  // this kit. Now the *values* are the obligation — an admission that bound the
  // wrong expression, or a refusal that skipped the call inside it, prints
  // something different here.
  'the journal primitives, in every position they can take': `fn speak(k: int) -> int {
        print k
        return k * 2
    }
    fn twice(k: int) -> int {
        admit m = k * 3
        refuse r = speak(k)
        return m
    }
    fn main {
        admit y = 2 * 3
        print y
        print y + 1
        y = 10
        print y
        refuse w = speak(7)
        admit s = "hi"
        print s
        admit b = true
        print b
        print twice(2)
        let i: int = 0
        while i < 2 {
            admit q = i + 100
            print q
            i = i + 1
        }
        for j in 0..1 {
            refuse k = j * 5
            print j
        }
    }`,
  // `race`/`par` (docs/ESIR-v0.2.md §1.36). Both are statements whose values are
  // discarded, so the obligation a backend owes is exactly the ordering rule: a
  // `par` runs every branch in source order, a `race` stops between branches at
  // the first that cannot fail. The branches print, so a backend that scans in
  // the wrong order — or does not stop at all — prints a different program.
  'the concurrency statements, on every branch type': `record P { x: int }
    fn v1() { print 11 }
    fn v2() { print 22 }
    fn no() -> bool { print 33  return false }
    fn yes() -> bool { print 44  return true }
    fn pt() -> P { print 55  return P { x: 1 } }
    fn main {
        race { v1() v2() }
        race { no() no() yes() v2() }
        race { pt() v2() }
        par { v1() pt() no() }
        let i: int = 0
        while i < 2 {
            par { v1() }
            race { no() yes() v2() }
            i = i + 1
        }
        print 99
    }`,
};

/** What the interpreter prints, captured rather than spawned. */
async function interpreterOutput(src) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.map(String).join(' '));
  try {
    const report = await evaluateProgram(parse(src), { resolution: 8 });
    assert.deepEqual(report.errors, [], `the interpreter must accept it: ${report.errors.join(' | ')}`);
    return `${lines.join('\n')}\n`;
  } finally {
    console.log = original;
  }
}

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): aggregate values are copied where the interpreter copies them`, async () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    for (const [what, src] of Object.entries(VALUE_PROGRAMS)) {
      const want = await interpreterOutput(src);
      const got = buildRecord(backend, src);
      assert.equal(got, want, `${what} (${backend.name})`);
    }
  });
}

// A store is a file, so it is the one obligation no backend can satisfy alone: the
// chain rule has to be the same arithmetic over the same bytes, or a log written by
// one engine is unreadable to the next. The kit compares the file itself, not only
// the head the program prints, because a head can agree while the log disagrees
// (ESIR-v0.2 §1.23).
const STORE_PROGRAM = `store log chained {
  record x = 1
  record y = 2
  record label = "boot"
}
fn main { print replay log }
`;

/** The interpreter's run, in process, opening a real directory. */
async function interpreterStore(storeDir) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.map(String).join(' '));
  try {
    const report = await evaluateProgram(parse(STORE_PROGRAM), { resolution: 8, storeDir });
    assert.deepEqual(report.errors, [], `the interpreter must accept it: ${report.errors.join(' | ')}`);
    return `${lines.join('\n')}\n`;
  } finally {
    console.log = original;
  }
}

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): a store writes the interpreter's log, byte for byte`, async () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-store-${counter++}`;
    const logDir = join(workDir, `${name}-log`);
    const interpDir = join(workDir, `${name}-interp`);
    const want = await interpreterStore(interpDir);

    const ast = parse(STORE_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8, storeDir: logDir });
    const { binary } = backend.build(cSrc, join(workDir, name));
    const first = execFileSync(binary, { encoding: 'utf8' });
    assert.equal(first, want, `${backend.name}: the head the program prints`);
    const second = execFileSync(binary, { encoding: 'utf8' });
    assert.equal(second, want, `${backend.name}: a second run reads the chain rather than rewriting it`);

    const log = readFileSync(join(logDir, 'log.log'), 'utf8');
    assert.equal(log, readFileSync(join(interpDir, 'log.log'), 'utf8'),
      `${backend.name}: the log is not the interpreter's, so the two engines would not read each other's files`);
    assert.equal(log.trim().split('\n').length, 3, `${backend.name}: three records, not six`);
  });

  test(`conformance (${backend.name}): a store that does not verify stops the run before it prints`, async () => {
    // The binding happens before `main`, so a tampered log must produce the same
    // refusal and no output at all — a program that printed first and refused after
    // would be a different program, not a different message.
    assert.ok(backend.available(), `${backend.name}: no toolchain`);
    const name = `${backend.name}-store-bad-${counter++}`;
    const logDir = join(workDir, `${name}-log`);
    const ast = parse(STORE_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8, storeDir: logDir });
    const { binary } = backend.build(cSrc, join(workDir, name));
    execFileSync(binary, { encoding: 'utf8' });
    const path = join(logDir, 'log.log');
    writeFileSync(path, readFileSync(path, 'utf8').replace(' int 2', ' int 9'));
    let out;
    try {
      out = { status: 0, stdout: execFileSync(binary, { encoding: 'utf8' }), stderr: '' };
    } catch (e) {
      out = { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
    assert.equal(out.status, 1, `${backend.name}: a tampered log is a failure`);
    assert.equal(out.stdout, '', `${backend.name}: nothing may be printed before the store is opened`);
    assert.equal(out.stderr.trim(), "store 'log': an edit was detected at record 2", backend.name);
  });
}

// The record is a document (docs/ESIR-v0.2.md §1.28). A backend that agrees
// about every value and disagrees about how a number is spelled writes a
// different record, and both backends did: Rust left the `.0` on an integral
// real, C printed `%.17g`'s exact value instead of the shortest that round-trips.
// No value-level comparison could see it, so the obligation is stated as text.
const NUMBER_TEXT_PROGRAM = `
  space s { x: real in [0.1, 0.1] y: real in [1e-7, 1e-7] }
  eigenstate { space s minimize cfg.x as err maximize cfg.y as gain strategy grid mode pareto }`;

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): a record spells its numbers the way JSON.stringify does`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-numbers-${counter++}`;
    const ast = parse(NUMBER_TEXT_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 6 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    const lines = execFileSync(binary, { encoding: 'utf8' }).split('\n').filter((l) => l.startsWith('{'));
    assert.ok(lines.length > 0, `${backend.name}: no record on stdout`);
    for (const line of lines) {
      assert.deepEqual(nonCanonicalNumbers(line), [],
        `${backend.name}: the record spells a number differently from JSON.stringify`);
    }
  });
}

// A result with no int value is a runtime failure, not a value, and it has to be
// the same failure everywhere: NaN and anything past ±(2^53 - 1) have no `int`
// (docs/ESIR-v0.2.md §1.31). Rust's `as i64` would saturate and C's cast is
// undefined behaviour, so "what does a conversion do when it cannot" is exactly
// the kind of question a backend can answer differently and quietly.
const NO_INT_PROGRAM = `fn main { print 0 print floor(0.0 / 0.0) }`;

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): a result with no int value is refused by name`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-noint-${counter++}`;
    const ast = parse(NO_INT_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    let out;
    try {
      out = { status: 0, stdout: execFileSync(binary, { encoding: 'utf8' }), stderr: '' };
    } catch (e) {
      out = { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
    assert.equal(out.status, 1, `${backend.name}: the run must fail`);
    assert.equal(out.stdout.trim(), '0', `${backend.name}: nothing after the refusal`);
    assert.equal(out.stderr.trim(), intRangeMessage('floor', 'nan'), `${backend.name}: the sentence`);
  });
}

// `int` arithmetic that leaves the range is the same kind of claim as a
// conversion that cannot land: a program stops, everywhere, with one sentence
// (docs/ESIR-v0.2.md §1.32). The build is the half that used to differ most —
// Rust refused this program at compile time — so the obligation is stated as
// "it builds, and then it fails the same way".
const INT_OVERFLOW_PROGRAM = `fn main { print 0 print 4000000000 * 4000000000 }`;

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): int arithmetic past the range is refused by name`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-intovf-${counter++}`;
    const ast = parse(INT_OVERFLOW_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    let out;
    try {
      out = { status: 0, stdout: execFileSync(binary, { encoding: 'utf8' }), stderr: '' };
    } catch (e) {
      out = { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
    assert.equal(out.status, 1, `${backend.name}: the run must fail`);
    assert.equal(out.stdout.trim(), '0', `${backend.name}: nothing after the refusal`);
    assert.equal(out.stderr.trim(), intArithmeticMessage('*'), `${backend.name}: the sentence`);
  });
}

// A zero divisor that is a value is a *failure*, not a signal: the checker
// refuses a literal `% 0`, so the runtime case is the one a backend can answer
// with `SIGFPE`, a panic, or a sentence (docs/ESIR-v0.2.md §1.32).
const INT_MODULO_PROGRAM = `fn main { print 0 let d: int = 0 print 5 % d }`;

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): a zero divisor that is a value is refused by name`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-modzero-${counter++}`;
    const ast = parse(INT_MODULO_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    let out;
    try {
      out = { status: 0, stdout: execFileSync(binary, { encoding: 'utf8' }), stderr: '' };
    } catch (e) {
      out = { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
    assert.equal(out.status, 1, `${backend.name}: the run must fail`);
    assert.equal(out.stdout.trim(), '0', `${backend.name}: nothing after the refusal`);
    assert.equal(out.stderr.trim(), intModuloMessage(), `${backend.name}: the sentence`);
  });
}

// An index outside the array is not a value and not a signal: one sentence and
// exit 1, in every backend (docs/ESIR-v0.2.md §1.33). C used to read past the
// struct (exit 0, whatever memory held) and Rust used to panic (exit 101).
const INDEX_BOUNDS_PROGRAM = `fn main { print 0 let a: [int; 3] = [1, 2, 3] let i: int = 3 print a[i] }`;

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): an index outside the array is refused by name`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    const name = `${backend.name}-indexbounds-${counter++}`;
    const ast = parse(INDEX_BOUNDS_PROGRAM);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    let out;
    try {
      out = { status: 0, stdout: execFileSync(binary, { encoding: 'utf8' }), stderr: '' };
    } catch (e) {
      out = { status: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    }
    assert.equal(out.status, 1, `${backend.name}: the run must fail`);
    assert.equal(out.stdout.trim(), '0', `${backend.name}: nothing after the refusal`);
    assert.equal(out.stderr.trim(), indexBoundsMessage(3, 3), `${backend.name}: the sentence`);
  });
}

for (const backend of BACKENDS) {
  test(`conformance (${backend.name}): a grid search reproduces the interpreter's record`, async () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain, so the obligation cannot be checked`);
    for (const [what, src] of Object.entries(PROGRAMS)) {
      const report = await evaluateProgram(parse(src), { resolution: 8 });
      assert.deepEqual(report.errors, [], `${what}: the interpreter must accept it`);
      const interp = JSON.parse(JSON.stringify(report.eigenstates[0]));
      const native = records(buildRecord(backend, src))[0];
      assert.deepEqual(shared(native), shared(interp), `${what} (${backend.name})`);
    }
  });

  test(`conformance (${backend.name}): two runs produce the same bytes`, () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain`);
    const src = PROGRAMS['a real space, mode all with a limit'];
    const name = `${backend.name}-det${counter++}`;
    const ast = parse(src);
    const cSrc = backend.emit(ast, { source: `${name}.es`, resolution: 8 });
    const { binary } = backend.build(cSrc, join(workDir, name));
    const a = execFileSync(binary, { encoding: 'utf8' });
    const b = execFileSync(binary, { encoding: 'utf8' });
    assert.equal(a, b);
    // `provenance.backend` is the one field that must differ between backends,
    // and it must name the backend that produced the record.
    assert.equal(records(a)[0].provenance.backend, backend.name === 'native' ? 'native' : 'c');
  });

  test(`conformance (${backend.name}): a non-finite objective refuses the search`, async () => {
    assert.ok(backend.available(), `${backend.name}: no toolchain`);
    const src = `
      space s { x: real in [-1.0, 1.0] }
      eigenstate { space s minimize 1.0 / cfg.x as err strategy grid mode one }`;
    const report = await evaluateProgram(parse(src), { resolution: 8 });
    assert.match(report.errors[0], /non-finite objective value/);
    let out;
    try {
      out = { code: 0, stdout: buildRecord(backend, src) };
    } catch (e) {
      out = { code: e.status, stdout: String(e.stdout || '') };
    }
    assert.equal(out.code, 1, `${backend.name}: the binary must exit nonzero rather than report a winner`);
    assert.match(records(out.stdout)[0].error, /non-finite objective value .* search refused/);
  });

  test(`conformance (${backend.name}): what it cannot lower, it refuses by name`, () => {
    // Every backend's refusal list is the same shape of answer as the Rust
    // backend's: a list of constructs, in first-use order, from the IR.
    const certify = `
      space s { kind: enum { a, b } x: real in [0.0, 1.0] }
      eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`;
    const fns = `
      fn f(a: real) -> real { return a * a }
      space s { x: real in [0.0, 1.0] }
      eigenstate { space s minimize cfg.x as err strategy grid mode one }`;
    const refusals = backendRefusals(parse(certify), backend.name);
    assert.ok(refusals.length > 0, `${backend.name} must state why it cannot lower this certified search`);
    assert.match(refusals[0], /certify/);
    if (backend.name === 'c') {
      assert.match(refusals[0], /search strategy 'certify'/);
      // Functions, records, memoized functions and tasks lower in C now
      // (statement emitter, value structs, wrapper caches, the same transform
      // path); what still refuses by name is the rest of the refusal table
      // (see tests/c_backend_fns.test.mjs and tests/tasks.test.mjs).
      const records = `
        record Point { x: real y: real }
        space s { x: real in [0.0, 1.0] }
        eigenstate { space s minimize cfg.x as err strategy grid mode one }`;
      assert.deepEqual(backendRefusals(parse(records), 'c'), []);
      assert.deepEqual(backendRefusals(parse(fns), 'c'), []);
      // A `task` is a function-shaped declaration, not concurrency: it is an
      // obligation of every backend, and the row that refused it was a hole.
      const tasks = `
        task add(a: int, b: int) -> int { return a + b }
        fn main { print add(1, 2) }`;
      assert.deepEqual(backendRefusals(parse(tasks), 'c'), []);
      // And a grid search with no functions is not refused: the subset is a
      // statement about what the backend can do, not a blanket warning.
      assert.deepEqual(backendRefusals(parse(PROGRAMS['a real space, mode all with a limit']), 'c'), []);
    } else {
      // Rust lowers functions and certify now; what it still refuses inside a
      // certified search is a discrete dimension, and it says which one.
      const enumCertify = `
        space s { kind: enum { a, b } x: real in [0.0, 1.0] }
        eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`;
      assert.match(backendRefusals(parse(enumCertify), 'native')[0], /dimension 'kind'.*is enum/);
      assert.deepEqual(backendRefusals(parse(fns), 'native'), []);
    }
  });
}

test('conformance: the second backend is not the first one renamed', () => {
  const src = readFileSync(new URL('../examples/portable_search.es', import.meta.url), 'utf8');
  const ast = parse(src);
  const rust = BACKEND_DESCRIPTORS.rust.emit(ast, { resolution: 8, source: 'p.es' });
  const c = BACKEND_DESCRIPTORS.c.emit(ast, { resolution: 8, source: 'p.es' });
  assert.notEqual(rust, c);
  assert.match(c, /^\/\* Generated by Eigenstate \(C backend\)/);
  // Both are generated from the same IR, so the lineage digest they bake in is
  // the same digest: the two binaries answer "what is this result a function of"
  // with one answer, not two.
  const keyOf = (text) => (text.match(/[0-9a-f]{64}/) || [null])[0];
  assert.ok(keyOf(rust), 'the Rust source carries a lineage digest');
  assert.equal(keyOf(c), keyOf(rust));
  assert.match(c, /int main\(void\)/);
  void ast;
});
