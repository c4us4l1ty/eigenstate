// Eigenstate — support matrix generator (docs/ARCHITECTURE-v1.md §15, M0 slice c)
//
// Renders docs/SUPPORT-MATRIX.md from `GRAMMAR_KINDS` and `BACKEND_SUPPORT`
// (src/esir.mjs). The file is committed; `tests/support_matrix.test.mjs`
// regenerates it and asserts byte equality, so CI fails the moment the docs
// table and the code table diverge — the "support matrix generated from IR,
// CI asserts the docs table equals the code table" decision, made real.
//
// Everything in the output is derived: no row of the tables below is
// hand-written. If a disposition is missing for some kind, the generator
// emits an **unclassified** marker and the test fails — the same fail-closed
// stance `backendRefusals` takes at compile time.

import { GRAMMAR_KINDS, BACKEND_SUPPORT, ESIR_VERSION } from './esir.mjs';

const EXPRESSION_KINDS = new Set([...GRAMMAR_KINDS.expressions, ...GRAMMAR_KINDS.structural]);

function dispositionFor(spec, kind) {
  if (Object.hasOwn(spec.refusedKinds, kind)) return `refuses — ${spec.refusedKinds[kind]}`;
  if ((spec.lowersKinds || []).includes(kind)) return 'lowers';
  if ((spec.inertKinds || []).includes(kind)) return 'inert — registered intent, no codegen effect';
  if ((spec.unreachedKinds || []).includes(kind)) return 'unreached — only inside refused constructs';
  if (EXPRESSION_KINDS.has(kind)) {
    return 'expression — the printer lowers it or fails by name';
  }
  return '**UNCLASSIFIED** (fail-closed default refusal; classify it in BACKEND_SUPPORT)';
}

function kindTable(title, kinds, spec) {
  const lines = [`### ${title}`, '', '| Construct | Disposition |', '|---|---|'];
  for (const kind of kinds) lines.push(`| \`${kind}\` | ${dispositionFor(spec, kind)} |`);
  lines.push('');
  return lines;
}

function sentenceTable(title, table, emptyNote) {
  const keys = Object.keys(table || {});
  const lines = [`### ${title}`, ''];
  if (keys.length === 0) {
    lines.push(emptyNote, '');
    return lines;
  }
  lines.push('| Name | Sentence a compile prints |', '|---|---|');
  for (const key of keys) lines.push(`| \`${key}\` | ${table[key]} |`);
  lines.push('');
  return lines;
}

export function renderSupportMatrix() {
  const out = [];
  out.push('<!-- GENERATED FILE — do not edit by hand.');
  out.push('     Regenerate: node bin/eigenstate.mjs support-matrix > docs/SUPPORT-MATRIX.md');
  out.push('     Source: GRAMMAR_KINDS and BACKEND_SUPPORT in src/esir.mjs.');
  out.push('     tests/support_matrix.test.mjs asserts this file is current (CI equality');
  out.push('     check; docs/ARCHITECTURE-v1.md §15, M0 slice c). -->');
  out.push('');
  out.push('# Eigenstate support matrix');
  out.push('');
  out.push(`The per-backend disposition of every construct the front end can produce,`);
  out.push(`derived from \`GRAMMAR_KINDS\` and \`BACKEND_SUPPORT\` in \`src/esir.mjs\``);
  out.push(`(ESIR v${ESIR_VERSION}). This is the machine-checked form of "would this`);
  out.push(`compile, and what would be refused?"; \`eigenstate compile --support\``);
  out.push(`answers it for a specific program, from the same records.`);
  out.push('');
  out.push('Dispositions:');
  out.push('');
  out.push('- **lowers** — emitted when reached.');
  out.push('- **inert** — accepted with no codegen effect: declared intent whose');
  out.push('  `registered` status `eigenstate check` prints.');
  out.push('- **refuses** — the exact sentence the compile prints, wherever the');
  out.push('  construct appears (first use order, deduplicated).');
  out.push('- **unreached** — can only occur inside a construct this backend refuses;');
  out.push('  the enclosing refusal is the answer for it.');
  out.push('- **expression** — the refusal walk records no decision; the printer');
  out.push('  lowers it or fails by name (builtin calls are refused by name per the');
  out.push('  tables below).');
  out.push('- **structural** — a form the walk visits but no backend emits as such:');
  out.push('  the program root, type annotations, law `over` clauses.');
  out.push('');
  out.push('Two rules sit above these tables. The probation rule: a backend does not');
  out.push('emit a declaration whose S1 status is `registered` — "registered is a');
  out.push('one-version probation status" (docs/ARCHITECTURE-v1.md §14, decision 5);');
  out.push('inert kinds are exempt because registering intent is their declared role.');
  out.push('The fail-closed rule: a kind with no recorded disposition is refused with');
  out.push('a default sentence and fails the support-matrix test — a construct the');
  out.push('grammar gains cannot reach generated code unclassified.');
  out.push('');
  for (const [name, spec] of Object.entries(BACKEND_SUPPORT)) {
    out.push(`## Backend: ${spec.label} (\`${name}\`)`);
    out.push('');
    if (spec.certifyOverIntervals) {
      out.push('`certify` searches are enclosed in the emitted binary (interval branch');
      out.push('and bound); whatever the enclosure cannot carry is refused per reason,');
      out.push('by `certifyNativeBlockers`, before any toolchain runs.');
    } else {
      out.push('Certified (`certify`) searches are refused as a strategy: branch and');
      out.push('bound is not implemented in this backend.');
    }
    out.push('');
    out.push(...kindTable(`${spec.label}: declarations`, GRAMMAR_KINDS.declarations, spec));
    out.push(...kindTable(`${spec.label}: statements`, GRAMMAR_KINDS.statements, spec));
    out.push(...kindTable(`${spec.label}: expressions`, GRAMMAR_KINDS.expressions, spec));
    out.push(...kindTable(`${spec.label}: structural forms`, GRAMMAR_KINDS.structural, spec));
    out.push(...sentenceTable(`${spec.label}: refused builtins`, spec.refusedBuiltins,
      'None: every builtin call this grammar has is lowered (or refused inside an expression by the printer, by name).'));
    out.push(...sentenceTable(`${spec.label}: refused search strategies`, spec.refusedStrategies,
      'None: every strategy the grammar names is lowered (the `certify` enclosure refusals are per-reason, reported by `certifyNativeBlockers`).'));
    out.push(...sentenceTable(`${spec.label}: refused statement contexts`, spec.refusedStatements,
      'None: no statement form carries a context-specific refusal.'));
  }
  return out.join('\n');
}
