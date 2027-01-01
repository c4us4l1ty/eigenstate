// Erasure parity over the whole example corpus, not a hand-picked six.
//
// `tests/erasure_parity.test.mjs` pins six programs that each isolate one
// charge site. That is the right shape for a unit test and the wrong shape for
// a claim: a reader is entitled to ask "does it hold on the programs the
// repository actually ships?" So this file compiles *every* example and
// workload the C backend accepts and compares the binary's printed
// `{"thermo":...}` line to the interpreter's report — bits, and the per-site
// counts (`rebind`, `element`, `loop_let`, `unaccounted`).
//
// What it found the first time it ran: the interpreter carried the *caller's*
// loop depth into a callee, so `let` inside a function called from a loop was
// charged as a loop-local destruction although each call has a fresh frame
// (structural_truncation.es: interpreter 524 loop_let sites, binary 0). Loop
// depth is now syntactic on both sides (src/runtime.mjs callFn resets it per
// frame), and the two engines agree on every accepted program below.
//
// Not covered, and not claimed: a program the C backend refuses is not compared
// (it has no binary) — `observe`, `fit`, `provide`, `scope`, `service` and
// `race`/`par` are still refused by name there, so no shared program contains
// them. `admit`/`refuse` are compared since docs/ESIR-v0.2.md §1.35: both
// backends lower them and charge the interpreter's one bit at the interpreter's
// site names. The calibration is still `declared-width` — storage widths, not
// measured energy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC as buildC, detectCc } from '../src/codegen/native.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(join(tmpdir(), 'es-erasure-corpus-'));
const CC = detectCc();

const SITES = ['rebind', 'element', 'field', 'loop_let', 'admit', 'refuse', 'unaccounted'];
const DIRS = ['examples', 'bench/workloads'];

function programs() {
  const out = [];
  for (const dir of DIRS) {
    for (const file of readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.es')).sort()) {
      out.push({ name: `${dir}/${file}`, path: join(ROOT, dir, file) });
    }
  }
  return out;
}

/** Every program both engines run, with each engine's numbers. */
async function compared() {
  const rows = [];
  const skipped = [];
  for (const { name, path } of programs()) {
    const source = readFileSync(path, 'utf8');

    let ast;
    try {
      ast = parse(source);
    } catch (e) {
      skipped.push([name, `parse: ${e.message}`]);
      continue;
    }
    if (checkProgram(ast).errors.length > 0) {
      skipped.push([name, 'checker refusal']);
      continue;
    }

    const interp = await evaluateProgram(ast, { resolution: 8, quiet: true });
    if (interp.errors.length > 0) {
      skipped.push([name, `interpreter: ${interp.errors[0].message}`]);
      continue;
    }

    let built;
    try {
      built = buildC(emitC(parse(source), { resolution: 8 }), {
        out: join(work, name.replace(/\W/g, '_')),
      });
    } catch (e) {
      skipped.push([name, `C backend: ${e.message}`]);
      continue;
    }

    const stdout = execFileSync(built.binary, {
      encoding: 'utf8',
      env: { ...process.env, EIG_THERMO: '1' },
    });
    const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
    const printed = lines
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((r) => r && r.thermo)
      .map((r) => r.thermo);

    const t = interp.thermo;
    const want = {
      bits_erased: t.bits_erased,
      rebind: t.erasure_sites.rebind,
      element: t.erasure_sites.element,
      field: t.erasure_sites.field,
      loop_let: t.erasure_sites.loop_let,
      admit: t.erasure_sites.admit,
      refuse: t.erasure_sites.refuse,
      unaccounted: t.erasure_sites.unaccounted,
    };
    // A program with no destroy-site emits no line at all; that is the stated
    // rule, so a zero must arrive as silence, not as a line of zeros.
    const got = printed.length > 0 ? printed[printed.length - 1] : null;
    rows.push({ name, want, got });
  }
  return { rows, skipped };
}

test('erasure corpus: every example the C backend accepts agrees with the interpreter', { skip: !CC }, async () => {
  const { rows, skipped } = await compared();

  // The comparison must not be vacuous: most of the corpus has to reach it.
  assert.ok(
    rows.length >= 20,
    `only ${rows.length} programs compared (skipped: ${JSON.stringify(skipped)})`,
  );

  const drifted = [];
  for (const { name, want, got } of rows) {
    if (want.bits_erased === 0) {
      if (got !== null) drifted.push([name, 'interpreter charged nothing, binary reported', got]);
      continue;
    }
    if (got === null) {
      drifted.push([name, 'interpreter charged', want, 'binary silent']);
      continue;
    }
    if (got.bits_erased !== want.bits_erased) {
      drifted.push([name, 'bits_erased', want.bits_erased, got.bits_erased]);
      continue;
    }
    for (const site of SITES) {
      if (got[site] !== want[site]) drifted.push([name, site, want[site], got[site]]);
    }
  }
  assert.deepEqual(drifted, [], 'binary and interpreter must charge the same erasures');

  // And at least some of those programs must actually erase something, or the
  // agreement above is an agreement about zeros.
  const charged = rows.filter((r) => r.want.bits_erased > 0);
  assert.ok(charged.length >= 10, `only ${charged.length} compared programs erase anything`);
  const total = charged.reduce((n, r) => n + r.got.bits_erased, 0);
  assert.ok(total > 0);
});
