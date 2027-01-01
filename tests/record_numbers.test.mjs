// The record's numbers, as text (docs/ESIR-v0.2.md §1.28).
//
// A record is compared as data almost everywhere in this repository — parsed,
// field by field — which is right for a claim about the search and wrong for a
// claim about the record. The record is a document: it goes to stdout, it is
// quoted in reports, and its fields are hashed into lineage. Two engines that
// agree about a number and disagree about its spelling produce two documents.
//
// They did. Before this slice the two backends disagreed about the same double
// in three ways at once:
//
//   * Rust wrote `{:?}`, which leaves the `.0` on an integral value (`2.0` where
//     `JSON.stringify` writes `2`) and switches to exponent notation at
//     magnitudes `Number::toString` does not;
//   * C wrote `%.17g`, which is the *exact* value, not the shortest that
//     round-trips — `9.9999999999999995e-07` for the double nearest 1e-6;
//   * and so neither matched the interpreter, whose record has always been
//     `JSON.stringify`'s output.
//
// No test could see it, because every existing parity test parses both sides
// first: `0.0006249999999999997` and `0.00062499999999999969` are the same
// double. This file reads the record as text, so the spelling is the claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from '../src/parser.mjs';
import { evaluateProgram } from '../src/program.mjs';
import { checkProgram } from '../src/check.mjs';
import { compileRust } from '../src/codegen/rust.mjs';
import { compileC as emitC } from '../src/codegen/c.mjs';
import { compileC, compileNative, detectCc, detectRustc } from '../src/codegen/native.mjs';
import { nonCanonicalNumbers, numberTokens, normaliseBackend } from './record_text.mjs';

const work = mkdtempSync(join(tmpdir(), 'es-record-'));
process.on('exit', () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } });

const rust = detectRustc();
const cc = detectCc();

/**
 * Programs whose records contain the numbers a formatter has to get right.
 *
 * The degenerate space (`in [v, v]`) is the probe: the grid samples one point, so
 * the literal `v` arrives in the record unchanged, and the objective is `cfg.x`,
 * so the same double appears twice — once as a configuration value and once as an
 * objective. Every value below is one where a plausible formatter differs from
 * `Number::toString`, which is why they are literals and not a loop.
 */
const NUMBER_PROGRAMS = {
  'zero': 'space s { x: real in [0.0, 0.0] }',
  'an integral real': 'space s { x: real in [2.0, 2.0] }',
  'a tenth': 'space s { x: real in [0.1, 0.1] }',
  'the double nearest 1e-6': 'space s { x: real in [1e-6, 1e-6] }',
  '1e-7, where positional notation stops': 'space s { x: real in [1e-7, 1e-7] }',
  '1e21, where exponent notation starts': 'space s { x: real in [1e21, 1e21] }',
  'the smallest subnormal': 'space s { x: real in [5e-324, 5e-324] }',
  'the largest finite double': 'space s { x: real in [1.7976931348623157e308, 1.7976931348623157e308] }',
  'a third, as a literal': 'space s { x: real in [0.3333333333333333, 0.3333333333333333] }',
  '0.1 + 0.2, as a literal': 'space s { x: real in [0.30000000000000004, 0.30000000000000004] }',
  '123.456': 'space s { x: real in [123.456, 123.456] }',
  'a product that is not exact in binary': 'space s { x: real in [0.7, 0.7] }',
  // The value that showed the search itself was short one candidate: its nearest
  // sixteen-digit decimal is 5.858190679279808e-244, which is a *different*
  // double, while 5.858190679279809e-244 (one further away) is this one. A
  // formatter that only rounds cannot reach the second, and §1.28 shipped such a
  // formatter; `eig_shortest` now tries the neighbours (docs/ESIR-v0.2.md §1.28).
  'the double whose nearest 16-digit decimal is not the shortest':
    'space s { x: real in [5.858190679279809e-244, 5.858190679279809e-244] }',
  // A binade's top, where the rounding interval is asymmetric (the gap below is
  // half the gap above), which is the case a symmetric "closest decimal" search
  // gets wrong in the other direction.
  'the top of a binade': 'space s { x: real in [1.9999999999999998, 1.9999999999999998] }',
};

const SEARCH = (space, extra = '') => `eigenstate { space s ${extra} minimize cfg.x as err strategy grid mode one }`;

const RECORD_PROGRAMS = {
  'mixed dimension types': `
    space s { n: int in [1, 4] k: enum { fast, exact } x: real in [0.1, 0.1] }
    eigenstate { space s minimize cfg.x as err strategy grid mode all limit 3 }`,
  'two objectives, pareto front': `
    space s { x: real in [0.1, 0.4] y: real in [1e-7, 1e-7] }
    eigenstate { space s minimize cfg.x as err maximize cfg.y as gain strategy grid mode pareto }`,
  'a profile read': `
    profile p { margin: real = 0.125 }
    space s { x: real in [0.1, 0.5] }
    constraint wide { cfg.x - profile.margin >= 0.1 }
    eigenstate { space s profile p subject to [wide] minimize cfg.x as err strategy grid mode one }`,
  'a subsample, which records a tolerance and a budget': `
    space s { x: real in [0.0, 1.0] }
    eigenstate { space s minimize (cfg.x - 0.1) * (cfg.x - 0.1) as err strategy subsample 8 mode one }`,
  'an integer objective': `
    space s { n: int in [0, 5] }
    eigenstate { space s minimize cfg.n as spend strategy grid mode one }`,
  'a certified search, which records a tolerance and a gap': `
    space s { x: real in [0.1, 0.7] }
    eigenstate { space s minimize cfg.x as err strategy certify 0.01 mode one }`,
};

/** Compile a program with one backend and run it, returning the record lines. */
function runBackend(backend, name, src) {
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, [], `${name}: the checker must accept it`);
  let text;
  if (backend === 'rust') {
    text = compileRust(ast, { source: `${name}.es`, resolution: 6 });
    return { binary: compileNative(text, { out: join(work, `${name}-rust`) }).binary, lines: null };
  }
  text = emitC(ast, { source: `${name}.es`, resolution: 6 });
  return { binary: compileC(text, { out: join(work, `${name}-c`) }).binary, lines: null };
}

function recordsOf(binary) {
  const out = spawnSync(binary, [], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.split('\n').filter((l) => l.startsWith('{'));
  assert.ok(lines.length > 0, `no record on stdout: ${out.stdout}`);
  return lines;
}

const BACKENDS = [
  ...(rust ? ['rust'] : []),
  ...(cc ? ['c'] : []),
];

test('record: every number in a record is spelled the way JSON.stringify spells it', () => {
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  const corpus = {
    ...NUMBER_PROGRAMS,
    ...RECORD_PROGRAMS,
  };
  for (const [what, src] of Object.entries(corpus)) {
    const program = src.trimStart().startsWith('space') && !src.includes('eigenstate')
      ? `${src}\n${SEARCH()}\nfn main { print 0 }\n`
      : `${src}\nfn main { print 0 }\n`;
    for (const backend of BACKENDS) {
      const { binary } = runBackend(backend, `num-${what.replace(/[^a-z0-9]+/gi, '-')}`, program);
      for (const line of recordsOf(binary)) {
        const bad = nonCanonicalNumbers(line);
        assert.deepEqual(bad, [], `${backend} (${what}): the record spells a number differently`);
      }
    }
  }
});

test('record: the record is the same bytes from every backend, apart from the field that names it', () => {
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  const corpus = { ...NUMBER_PROGRAMS, ...RECORD_PROGRAMS };
  for (const [what, src] of Object.entries(corpus)) {
    const program = src.trimStart().startsWith('space') && !src.includes('eigenstate')
      ? `${src}\n${SEARCH()}\nfn main { print 0 }\n`
      : `${src}\nfn main { print 0 }\n`;
    const records = {};
    for (const backend of BACKENDS) {
      const { binary } = runBackend(backend, `same-${what.replace(/[^a-z0-9]+/gi, '-')}`, program);
      records[backend] = recordsOf(binary).map(normaliseBackend);
    }
    assert.deepEqual(records.c, records.rust,
      `${what}: the two backends wrote different records\n--- rust ---\n${records.rust.join('\n')}\n--- c ---\n${records.c.join('\n')}`);
  }
});

test('record: the spellings are pinned, so a formatter change is loud', () => {
  // A canonical-number check asks each token about itself, which cannot notice a
  // change that is applied consistently to both engines. This one states the
  // expected text for the values where the three plausible rules disagree, so a
  // regression has to move this list rather than slip through it.
  const expected = {
    'zero': '0',
    'an integral real': '2',
    'a tenth': '0.1',
    'the double nearest 1e-6': '0.000001',
    '1e-7, where positional notation stops': '1e-7',
    '1e21, where exponent notation starts': '1e+21',
    'the smallest subnormal': '5e-324',
    'the largest finite double': '1.7976931348623157e+308',
    'the double whose nearest 16-digit decimal is not the shortest': '5.858190679279809e-244',
    'the top of a binade': '1.9999999999999998',
  };
  for (const [what, want] of Object.entries(expected)) {
    const program = `${NUMBER_PROGRAMS[what]}\n${SEARCH()}\nfn main { print 0 }\n`;
    for (const backend of BACKENDS) {
      const { binary } = runBackend(backend, `pin-${what.replace(/[^a-z0-9]+/gi, '-')}`, program);
      const line = recordsOf(binary)[0];
      const tokens = numberTokens(line).filter((t) => t.path === 'eigenstates[0].config.x');
      assert.equal(tokens.length, 1, `${what}: the record has no configuration value`);
      assert.equal(tokens[0].raw, want, `${backend} (${what}): configuration spelling`);
      const objective = numberTokens(line).filter((t) => t.path === 'eigenstates[0].objective');
      assert.equal(objective[0].raw, want, `${backend} (${what}): objective spelling`);
    }
  }
});

test('record: the number text is the interpreter report\'s own JSON for the same value', async () => {
  // The interpreter's record was never in question — it is `JSON.stringify` by
  // construction. This is the statement that the binaries agree with *it*, on the
  // values where a formatter could differ, rather than with each other.
  //
  // Only the numbers are compared, not the whole record: the interpreter's report
  // and a binary's record line are two documents that share their numbers and not
  // their key sets (`certified`/`nodeReuse`/`narrowing` against `resolution`).
  // That asymmetry is stated in docs/ESIR-v0.2.md §1.28 and is not what this file
  // claims.
  for (const [what, src] of Object.entries(NUMBER_PROGRAMS)) {
    const program = `${src}\n${SEARCH()}\nfn main { print 0 }\n`;
    const report = await evaluateProgram(parse(program), { resolution: 6 });
    assert.deepEqual(report.errors, [], `${what}: the interpreter must accept it`);
    const want = JSON.stringify(report.eigenstates[0].eigenstates[0].config.x);
    for (const backend of BACKENDS) {
      const { binary } = runBackend(backend, `interp-${what.replace(/[^a-z0-9]+/gi, '-')}`, program);
      const line = recordsOf(binary)[0];
      const token = numberTokens(line).find((t) => t.path === 'eigenstates[0].config.x');
      assert.equal(token.raw, want,
        `${backend} (${what}): the record spells the interpreter's number ${want} as ${token.raw}`);
    }
  }
});

/**
 * The values `print` has to spell correctly, including the two shapes a
 * round-only formatter cannot write: the double whose nearest n-digit decimal is
 * not the shortest one that round-trips, and the tops of binades, where the
 * interval of decimals that map to the double is asymmetric.
 */
function printCorpus() {
  const values = [5.858190679279809e-244, -5.858190679279809e-244, 1.9999999999999998,
    5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, 1e-7, 1e-6, 1e21, 1e20,
    0.1, 0.30000000000000004, 1 / 3, Math.PI, 123456789012345, 2 ** 52, 2 ** 53 - 1];
  for (const e of [-1074, -1073, -1022, -52, -1, 0, 1, 52, 1022, 1023]) {
    values.push(2 ** e, 2 ** e * (1 - 2 ** -52), 2 ** e * (1 + 2 ** -52));
  }
  let state = 0x20261231n;
  const buffer = Buffer.alloc(8);
  for (let i = 0; i < 600; i += 1) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    buffer.writeBigUInt64LE(state, 0);
    const value = buffer.readDoubleLE(0);
    if (Number.isFinite(value)) values.push(value);
  }
  return values;
}

test('print: a real is spelled the way String spells it, in every engine', () => {
  // `print` reads a value out of the same double the record writes, and before
  // this it went through its own formatter (`%.*g` until it round-tripped), so a
  // value could be one spelling in a record and another on stdout — and on
  // 5.858190679279809e-244 the C backend printed a seventeen-digit form on both.
  // The two printers now share `eig_shortest`, and this is the claim that the
  // digits, and not only the value, are the interpreter's.
  assert.equal(BACKENDS.length, 2, 'both toolchains are needed to state this claim');
  const values = printCorpus();
  const body = values.map((v) => `  print ${Object.is(v, -0) ? '0.0 - 0.0' : String(v)}`).join('\n');
  const program = `fn main {\n${body}\n}\n`;
  const want = values.map((v) => positional(String(v)));
  const interp = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'eigenstate.mjs'),
    'run', writeProgram('print-corpus', program), '--quiet'], { encoding: 'utf8' });
  assert.equal(interp.status, 0, interp.stderr);
  assert.deepEqual(interp.stdout.trimEnd().split('\n'), want, 'the interpreter is the reference');
  for (const backend of BACKENDS) {
    const { binary } = runBackend(backend, 'print-corpus', program);
    const out = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const got = out.stdout.split('\n').filter((l) => !l.startsWith('{'));
    assert.deepEqual(got.slice(0, values.length), want, `${backend}: printed digits differ`);
  }
});

/** `String(v)`'s number, laid out positionally — what the interpreter prints. */
function positional(text) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(text);
  assert.ok(match, `unexpected number text ${text}`);
  const [, sign, whole, fraction = '', exponentText] = match;
  const digits = whole + fraction;
  const point = whole.length + (exponentText ? Number(exponentText) : 0);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Write a program to the scratch directory and return its path. */
function writeProgram(name, source) {
  const file = join(work, `${name}.es`);
  writeFileSync(file, source);
  return file;
}
