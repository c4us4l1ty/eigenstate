// C backend record lowering: record declarations as value structs —
// parameters and returns by value, field access on locals/parameters/call
// results/nested fields, literals (including empty records), whole-record
// assignment, and the generated equality helpers for record/array `==`
// (C has no struct equality; the language admits it and the checker accepts
// it, so the backend lowers it rather than emitting a cast of a struct).
// Each program's C binary record must reproduce the interpreter's (the
// conformance kit's `shared` projection), as in tests/c_backend_fns.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';

const workDir = mkdtempSync(join(tmpdir(), 'es-c-records-'));
const cc = detectCc();
const SKIP = !cc && 'no C compiler found';

function shared(rec) {
  const first = rec.eigenstates?.[0];
  return {
    space: rec.space,
    total: rec.total,
    considered: rec.considered,
    admissible: rec.admissible,
    returned: rec.returned,
    mode: rec.mode,
    strategy: rec.strategy,
    configs: (rec.eigenstates || []).map((e) => e.config),
    objectives: (rec.eigenstates || []).map((e) => e.objectives),
    constraint_results: first
      ? (first.constraint_results ?? first.evidence?.constraint_results)
      : null,
  };
}

async function assertParity(name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: program must check clean`);
  const report = await evaluateProgram(parse(src), { resolution: 8 });
  assert.deepEqual(report.errors, [], `${name}: interpreter must accept it`);
  const built = buildC(compileC(parse(src), { resolution: 8 }), { out: join(workDir, name) });
  const stdout = execFileSync(built.binary, { encoding: 'utf8' });
  const rec = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l)).find((r) => r.space);
  assert.ok(rec, `${name}: C binary emitted no search record`);
  assert.deepEqual(shared(rec), shared(report.eigenstates[0]), `${name}: C record must reproduce the interpreter's`);
  return stdout;
}

test('c records: params, returns, whole-record assignment, call-result fields', { skip: SKIP }, async () => {
  await assertParity('recthrough', `
    record Point { x: real, y: real }
    fn shifted(p: Point, k: real) -> Point { return Point { x: p.x + k, y: p.y * 2.0 } }
    fn score(p: Point, k: real) -> real {
        let q: Point = p
        q = shifted(q, k)
        return q.x * q.x + q.y * q.y + shifted(p, k).x
    }
    space s { k: real in [0.0, 2.0] }
    constraint bounded { score(Point { x: 1.0, y: 2.0 }, cfg.k) <= 80.0 }
    eigenstate { space s subject to [bounded] minimize score(Point { x: 1.0, y: 2.0 }, cfg.k) as err strategy grid mode one }`);
});

test('c records: record and array equality (helpers, string field via strcmp)', { skip: SKIP }, async () => {
  await assertParity('receq', `
    record Point { x: real, label: string, n: int }
    fn same_point(a: Point, b: Point) -> int { if a == b { return 1 } return 0 }
    fn diff_arr(a: [int; 3], b: [int; 3]) -> int { if a != b { return 1 } return 0 }
    space s { k: int in [0, 4] }
    eigenstate { space s minimize cfg.k - same_point(Point { x: 1.0, label: "a", n: 2 }, Point { x: 1.0, label: "a", n: 2 }) - diff_arr([1, 2, 3], [1, 2, cfg.k]) as v strategy grid mode one }`);
});

test('c records: nested record, array and bool fields', { skip: SKIP }, async () => {
  await assertParity('recnest', `
    record Inner { v: real }
    record Bag { xs: [real; 3], ok: bool, deep: Inner }
    fn read(b: Bag) -> real {
        let t: real = b.xs[1] * 2.0 + b.deep.v
        if b.ok { return t }
        return t * 10.0
    }
    space s { k: int in [0, 3] }
    eigenstate { space s minimize read(Bag { xs: [1.0, cfg.k * 1.0, 3.0], ok: true, deep: Inner { v: 0.5 } }) as v strategy grid mode one }`);
});

test('c records: empty record literals pass by value', { skip: SKIP }, async () => {
  await assertParity('recempty', `
    record Marker { }
    fn tag(m: Marker) -> int { return 5 }
    fn use_marker(k: int) -> int {
        let m: Marker = Marker { }
        let n: Marker = m
        return tag(n) + k
    }
    space s { k: int in [0, 3] }
    eigenstate { space s minimize use_marker(cfg.k) as v strategy grid mode one }`);
});

test('c records: main prints record fields before the search record', { skip: SKIP }, async () => {
  const stdout = await assertParity('recmain', `
    record Point { x: real, y: real }
    fn shifted(p: Point, k: real) -> Point { return Point { x: p.x + k, y: p.y } }
    fn main {
        print shifted(Point { x: 1.5, y: 2.0 }, 0.5).x
        print shifted(Point { x: 1.5, y: 2.0 }, 0.5).y
    }
    space s { k: int in [0, 2] }
    eigenstate { space s minimize cfg.k as v strategy grid mode one }`);
  const lines = stdout.split('\n');
  assert.deepEqual(lines.slice(0, 2), ['2', '2'], 'main record-field prints must match the interpreter');
  assert.ok(lines[2].startsWith('{'), 'the search record follows main, as in the Rust backend');
});

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
});
