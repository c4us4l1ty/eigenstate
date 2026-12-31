// Layering enforcement (ARCHITECTURE-v1 §5).
//
// §5 named three violations and prescribed the enforcement: "a test that
// reads the import graph and fails on any upward edge." This suite is that
// test. The rules are the named violations, stated as import edges:
//
//   1. the checker must not reach into the search engines — it imports
//      `foldConstant` from `src/fold.mjs` and certify validation from
//      `src/space.mjs`, never from `src/solver.mjs` / `src/certify.mjs`;
//   2. a backend must not import the checker — it validates the checked-IR
//      marker (`assertCheckedIr`) or runs the checker ESIR has registered
//      (`assertCheckedAst`, registered by importing `src/check.mjs`);
//   3. `src/solver.mjs` must not re-export `foldConstant` — the search engine
//      is not the home of a utility the IR owns, and no module may import it
//      from there.
//
// Plus the edges that would silently reintroduce the same shapes: the prover
// (`discharge.mjs`) stays below checker/IR, `fold.mjs`/`space.mjs` import
// nothing from `src/`, and nothing under `src/` imports the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs'; // registers the checker with ESIR
import { buildEsir, assertCheckedIr } from '../src/esir.mjs';
import { compileRust } from '../src/codegen/rust.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(p));
    else if (entry.name.endsWith('.mjs')) out.push(p);
  }
  return out.sort();
}

/** Relative import specifiers of `file`, resolved to repo-relative paths. */
function importEdges(file) {
  const text = readFileSync(file, 'utf8');
  const edges = [];
  const re = /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue;
    const target = normalize(join(dirname(file), spec));
    edges.push({ spec, clause: m[0], target: relative(ROOT, target).split('\\').join('/') });
  }
  return { text, edges };
}

const FILES = new Map();
for (const f of [...sourceFiles(SRC), ...sourceFiles(join(ROOT, 'bin'))]) {
  FILES.set(relative(ROOT, f).split('\\').join('/'), importEdges(f));
}

function importsOf(rel) {
  const hit = FILES.get(rel);
  assert.ok(hit, `${rel} not scanned`);
  return hit.edges.map((e) => e.target);
}

test('layering: no backend imports the checker (§5 violation 2)', () => {
  for (const rel of FILES.keys()) {
    if (!rel.startsWith('src/codegen/')) continue;
    assert.ok(!importsOf(rel).includes('src/check.mjs'),
      `${rel} imports src/check.mjs — a backend validates checked IR (src/esir.mjs), it does not import the checker`);
  }
});

test('layering: the checker does not import the search engines (§5 violation 1)', () => {
  const targets = importsOf('src/check.mjs');
  for (const banned of ['src/solver.mjs', 'src/certify.mjs', 'src/program.mjs', 'src/runtime.mjs']) {
    assert.ok(!targets.includes(banned), `src/check.mjs imports ${banned}`);
  }
  assert.ok(!targets.some((t) => t.startsWith('src/codegen/')),
    'src/check.mjs imports a backend module');
  // The downward replacements §5 prescribes are the ones in use.
  assert.ok(targets.includes('src/fold.mjs'), 'src/check.mjs should import foldConstant from src/fold.mjs');
  assert.ok(targets.includes('src/space.mjs'), 'src/check.mjs should import certify validation from src/space.mjs');
});

test('layering: solver does not re-export foldConstant, nobody imports it from solver (§5 violation 3)', () => {
  const solver = readFileSync(join(SRC, 'solver.mjs'), 'utf8');
  assert.ok(!/export\s*\{[^}]*\bfoldConstant\b/.test(solver),
    'src/solver.mjs re-exports foldConstant — import it from src/fold.mjs');
  for (const [rel, { edges }] of FILES) {
    for (const e of edges) {
      if (e.target !== 'src/solver.mjs') continue;
      assert.ok(!/\bfoldConstant\b/.test(e.clause),
        `${rel} imports foldConstant from src/solver.mjs — use src/fold.mjs`);
    }
  }
});

test('layering: IR and prover stay below checker and backends', () => {
  for (const rel of ['src/esir.mjs', 'src/discharge.mjs', 'src/certify.mjs']) {
    const targets = importsOf(rel);
    assert.ok(!targets.includes('src/check.mjs'), `${rel} imports src/check.mjs`);
    assert.ok(!targets.some((t) => t.startsWith('src/codegen/')), `${rel} imports a backend module`);
  }
  for (const rel of ['src/esir.mjs', 'src/discharge.mjs']) {
    assert.ok(!importsOf(rel).includes('src/solver.mjs'), `${rel} imports src/solver.mjs`);
  }
});

test('layering: foundation modules import nothing from src/', () => {
  for (const rel of ['src/fold.mjs', 'src/space.mjs']) {
    const inner = importsOf(rel).filter((t) => t.startsWith('src/'));
    assert.deepEqual(inner, [], `${rel} imports ${inner.join(', ')} — foundation modules sit below everything`);
  }
});

test('layering: the ontology interface is a leaf nothing in src/ imports (L4)', () => {
  // "An ontology cannot change the objective, the admissible set, the fitness
  // ordering or the seeds" is a structural fact, not a promise: there is no edge
  // from any engine to src/ontology.mjs. The CLI may import it (it prints the
  // interface), and the module may import the digest helper from promotion.mjs,
  // exactly as the L3 gate does — but no checker, IR, search, journal or code
  // generator may.
  assert.ok(FILES.has('src/ontology.mjs'), 'src/ontology.mjs not scanned');
  const importers = [...FILES.entries()]
    .filter(([rel, { edges }]) => rel !== 'src/ontology.mjs' && edges.some((e) => e.target === 'src/ontology.mjs'))
    .map(([rel]) => rel);
  assert.deepEqual(importers, ['bin/eigenstate.mjs'],
    `only the CLI may import the ontology interface (imported by ${importers.join(', ') || 'nothing'})`);
  const inner = importsOf('src/ontology.mjs').filter((t) => t.startsWith('src/'));
  assert.deepEqual(inner, ['src/promotion.mjs'],
    'the interface imports the digest helper and nothing else — a leaf with one dependency, like src/meta.mjs');
});

test('layering: nothing under src/ imports the CLI', () => {
  for (const rel of FILES.keys()) {
    if (!rel.startsWith('src/')) continue;
    assert.ok(!importsOf(rel).some((t) => t.startsWith('bin/')), `${rel} imports from bin/`);
  }
});

test('layering: compiling an AST without a registered checker is refused by name', () => {
  const work = mkdtempSync(join(tmpdir(), 'es-layering-'));
  try {
    const script = join(work, 'probe.mjs');
    const rustUrl = pathToFileURL(join(SRC, 'codegen/rust.mjs')).href;
    const parserUrl = pathToFileURL(join(SRC, 'parser.mjs')).href;
    const checkUrl = pathToFileURL(join(SRC, 'check.mjs')).href;
    const body = (withCheck) => [
      `import { parse } from ${JSON.stringify(parserUrl)};`,
      `import { compileRust } from ${JSON.stringify(rustUrl)};`,
      ...(withCheck ? [`import ${JSON.stringify(checkUrl)};`] : []),
      `try { compileRust(parse('fn main { print 1 }')); console.log('COMPILED'); }`,
      `catch (e) { console.log('REFUSED: ' + e.message.split('\\n')[0]); }`,
      '',
    ].join('\n');
    writeFileSync(script, body(false));
    const bare = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    assert.match(bare, /REFUSED: eigenstate: no checker is registered/);
    writeFileSync(script, body(true));
    const checked = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    assert.match(checked, /^COMPILED/m);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('layering: unchecked IR is refused by the marker, even with a checker registered', () => {
  const ast = parse('fn main { print 1 }');
  assert.deepEqual(checkProgram(ast).errors, []);
  const unchecked = buildEsir(ast, { checked: false });
  assert.equal(unchecked.checked, false);
  assert.throws(() => assertCheckedIr(unchecked), /not marked checked/);
  assert.throws(() => compileRust(ast, { ir: unchecked }),
    /not marked checked/);
  const checked = buildEsir(ast, { checked: true });
  assert.equal(assertCheckedIr(checked), checked);
});

test('layering: the checker-set gate still refuses a dimension mismatch before codegen', () => {
  const bad = parse('fn main { let a: real<km> = 1.0 let b: real<s> = 2.0 print a + b }');
  assert.throws(() => compileRust(bad), /check failed.*dimension mismatch/s);
});

import { BACKENDS, backendByName, backendNames } from '../src/codegen/backend.mjs';
import { BACKEND_SUPPORT } from '../src/esir.mjs';

test('backend interface: descriptors carry emit/build/detect/profiles and a real support key (§7)', () => {
  assert.deepEqual(backendNames(), ['rust', 'c']);
  assert.equal(backendByName().name, 'rust', 'the default backend is the rust reference bootstrap');
  assert.equal(backendByName(undefined), BACKENDS.rust);
  for (const name of backendNames()) {
    const d = BACKENDS[name];
    assert.equal(typeof d.emit, 'function', `${name}.emit`);
    assert.equal(typeof d.build, 'function', `${name}.build`);
    assert.equal(typeof d.detect, 'function', `${name}.detect`);
    assert.ok(d.profiles && typeof d.profiles === 'object' && d.profiles.default,
      `${name}.profiles must carry the default footprint profile`);
    assert.ok(Object.hasOwn(BACKEND_SUPPORT, d.supportKey),
      `${name}.supportKey '${d.supportKey}' has no BACKEND_SUPPORT record`);
  }
  assert.throws(() => backendByName('bogus'), /unknown backend 'bogus'; available backends: rust, c/);
});

test('backend interface: descriptor emit is the real emitter, byte for byte', () => {
  const src = 'space s { x: real in [0.0, 1.0] } eigenstate { space s minimize cfg.x as err mode one } fn main { print 1 }';
  const ast = parse(src);
  assert.deepEqual(checkProgram(ast).errors, []);
  const viaDescriptor = BACKENDS.rust.emit(ast, { resolution: 4, source: 'iface.es' });
  assert.match(viaDescriptor, /Auto-generated by Eigenstate native backend/);
  assert.equal(viaDescriptor, compileRust(parse(src), { resolution: 4, source: 'iface.es' }));
});
