// Bug hunt 15: "will this compile?" must have exactly one answer.
//
// Three commands answer it: `check --json` (the `native` block of the check
// record), `esir --json` (the module's own support block) and `compile --support
// --json` (the backend's decision, the one the compiler acts on). They read the
// same walker, so they must agree for every program — and for both backends,
// where the C table and the Rust table are different objects. A disagreement is
// not a formatting difference: it means the answer a caller gets depends on which
// command they happened to type.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
const EXAMPLES = join(ROOT, 'examples');

let problems = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

function doc(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const at = stdout.indexOf('{');
    return at < 0 ? null : JSON.parse(stdout.slice(at));
  } catch (e) {
    const stdout = e.stdout ?? '';
    const at = stdout.indexOf('{');
    return at < 0 ? null : JSON.parse(stdout.slice(at));
  }
}

const norm = (list) => (list ?? []).map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).sort();

const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.es')).map((f) => join(EXAMPLES, f));
let compared = 0;

for (const file of files) {
  const name = file.slice(EXAMPLES.length + 1);
  const check = doc(['check', file, '--json']);
  const esir = doc(['esir', file, '--json']);
  const compile = doc(['compile', file, '--support', '--json']);
  const compileC = doc(['compile', file, '--support', '--json', '--backend', 'c']);

  if (!check) { bad('NO-CHECK-DOC', name); continue; }
  // A program that fails its check has no support answer at all; the check
  // record says so and the other commands refuse with the same diagnostics.
  if (!check.ok) {
    for (const [label, d] of [['esir', esir], ['compile', compile]]) {
      if (d && d.ok !== false) bad('FAILED-CHECK-BUT-SUPPORT', `${name}: check failed, ${label} said ok=${d.ok}`);
    }
    continue;
  }
  if (!compile || !compileC) { bad('NO-SUPPORT-DOC', name); continue; }
  compared += 1;

  // 1. check's native block vs compile --support (same backend)
  const native = check.native;
  if (!native) { bad('NO-NATIVE-BLOCK', `${name}: check --json has no native block`); continue; }
  const checkRefused = norm(native.refused);
  const compileRefused = norm(compile.refused);
  if (JSON.stringify(checkRefused) !== JSON.stringify(compileRefused)) {
    bad('CHECK-VS-COMPILE', `${name}:\n     check   refused ${JSON.stringify(checkRefused)}\n     compile refused ${JSON.stringify(compileRefused)}`);
  }
  if (Boolean(native.lowers) !== Boolean(compile.lowers)) {
    bad('CHECK-VS-COMPILE', `${name}: check lowers=${native.lowers}, compile lowers=${compile.lowers}`);
  }

  // 2. esir's support block agrees with the same two
  const esirNative = esir && esir.support && esir.support.native;
  if (esirNative) {
    if (JSON.stringify(norm(esirNative.refused)) !== JSON.stringify(checkRefused)) {
      bad('ESIR-VS-CHECK', `${name}: esir refused ${JSON.stringify(norm(esirNative.refused))} vs check ${JSON.stringify(checkRefused)}`);
    }
  } else {
    bad('NO-ESIR-SUPPORT', `${name}: esir --json has no support.native block`);
  }

  // 3. the C backend's own table, and the two backends must not be swapped
  if (compileC.backend === compile.backend) {
    bad('BACKEND-NOT-PROPAGATED', `${name}: --backend c reported backend '${compileC.backend}'`);
  }
  if (compile.backend !== 'rust' && compile.backend !== 'native') {
    bad('BACKEND-NAME', `${name}: compile --support reported backend '${compile.backend}'`);
  }
  // Asking about one backend must not print the other's table.
  const rustTable = JSON.stringify(norm(compile.lowered));
  const cTable = JSON.stringify(norm(compileC.lowered));
  if (rustTable === cTable && JSON.stringify(norm(compile.refused)) !== JSON.stringify(norm(compileC.refused))) {
    bad('BACKEND-TABLE-SHARED', `${name}: refused sets differ but the lowered lists are identical`);
  }
}

console.log(`\n${compared} checked program(s) across 3 commands and 2 backends, ${problems} problem(s)`);
