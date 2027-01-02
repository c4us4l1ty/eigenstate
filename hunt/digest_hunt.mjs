// Bug hunt 12: a digest that changes when nothing did, and one that does not
// change when something did.
//
// A cache keyed by a content digest has two failure directions and only one of
// them is loud. Reusing a stale record after a literal changed is a silent wrong
// answer; recomputing after a comment changed is merely wasteful — but a digest
// that ignores a semantic edit is the same class of bug as a certificate that
// reports a gap it cannot prove. This hunt edits one thing at a time and checks
// both directions against the digests the lineage actually computes:
//
//   * cosmetic edits (comment, blank line, reformatting, reordering declarations)
//     must leave every digest and the search key alone;
//   * a semantic edit inside the search's closure must move that declaration's
//     digest *and* the search key;
//   * a semantic edit outside the closure (a `main` that is not searched) must
//     move its own digest and leave the key alone.
import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildLineage, searchKey } from '../src/lineage.mjs';

const BASE = `// a comment that will be edited
profile grade { min_product: real = 0.15 }

space mix {
  a: real in [0.0, 1.0]
  b: real in [0.0, 1.0]
}

constraint purity {
  cfg.a * cfg.b >= profile.min_product
}

eigenstate {
  space mix
  profile grade
  subject to [purity]
  minimize 2.0 * cfg.a + 3.0 * cfg.b as expense
  strategy certify 0.0001
  mode one
}

fn main {
  print "mix"
}
`;

const digests = (src) => {
  const ast = parse(src);
  const errors = checkProgram(ast).errors;
  if (errors.length) return { errors };
  const lineage = buildLineage(ast);
  // Keyed by kind:name, not by node id: ids are positional (a declaration
  // moved to the top of the file gets a new id), and the property under test is
  // that moving one does not change a digest.
  const perNode = Object.fromEntries(lineage.nodes.map((n) => [`${n.kind}:${n.name ?? '-'}`, n.self]));
  const searches = Object.fromEntries(lineage.searches.map((s) => [s.id, searchKey(s, { resolution: 16 })]));
  return { perNode, searches };
};

const base = digests(BASE);
if (base.errors) {
  console.log('!! BASE does not check:', base.errors.join('; '));
  process.exit(1);
}

let problems = 0;
let edits = 0;
const bad = (kind, detail) => { problems += 1; console.log(`!! ${kind}: ${detail}`); };

/** @param {{changed?: string[], key: 'same'|'change'}} expect */
const compare = (label, mutated, expect) => {
  edits += 1;
  let got;
  try {
    got = digests(mutated);
  } catch (e) {
    bad('DOES-NOT-PARSE', `${label}: ${e.message}`);
    return;
  }
  if (got.errors) { bad('DOES-NOT-CHECK', `${label}: ${got.errors.join('; ')}`); return; }
  const changedNodes = Object.keys(base.perNode).filter((k) => base.perNode[k] !== got.perNode[k]);
  const keyMoved = JSON.stringify(base.searches) !== JSON.stringify(got.searches);

  if (expect.key === 'same') {
    if (keyMoved) bad('OUTSIDE-CLOSURE-CHANGES-KEY', `${label}: search key changed`);
    if (!expect.changed && changedNodes.length > 0) bad('COSMETIC-CHANGES-DIGEST', `${label}: ${changedNodes.join(', ')} changed`);
    if (expect.changed && changedNodes.length === 0) bad('SEMANTIC-KEEPS-EVERY-DIGEST', label);
    for (const named of expect.changed ?? []) {
      if (!changedNodes.some((k) => k === named || k.endsWith(`:${named}`))) {
        bad('SEMANTIC-MISSES-DECLARATION', `${label}: nothing named '${named}' changed`);
      }
    }
    if (expect.changed && changedNodes.length > expect.changed.length) {
      const extra = changedNodes.filter((k) => !expect.changed.some((n) => k === n || k.endsWith(`:${n}`)));
      bad('EDIT-SPILLS-OVER', `${label}: also changed ${extra.join(', ')}`);
    }
    return;
  }
  if (!keyMoved) bad('SEMANTIC-KEEPS-SEARCH-KEY', `${label}: the search key did not move`);
  for (const named of expect.changed ?? []) {
    if (!changedNodes.some((k) => k === named || k.includes(named))) {
      bad('SEMANTIC-MISSES-DECLARATION', `${label}: nothing named '${named}' changed (changed: ${changedNodes.join(', ') || 'none'})`);
    }
  }
  if (changedNodes.length === 0) bad('SEMANTIC-KEEPS-EVERY-DIGEST', label);
};

// --- cosmetic edits: nothing may move ------------------------------------
compare('comment edited', BASE.replace('// a comment that will be edited', '// a completely different comment'), { key: 'same' });
compare('comment added', BASE.replace('space mix {', '// explaining the space\nspace mix {'), { key: 'same' });
compare('blank lines doubled', BASE.replace(/\n/g, '\n\n'), { key: 'same' });
compare('indentation widened', BASE.replace(/^ {2}/gm, '    '), { key: 'same' });
compare('trailing whitespace', BASE.replace(/\n/g, '   \n'), { key: 'same' });
compare('declarations reordered', BASE
  .replace('profile grade { min_product: real = 0.15 }\n\nspace mix {', 'space mix {')
  .replace('constraint purity {', 'profile grade { min_product: real = 0.15 }\n\nconstraint purity {'), { key: 'same' });
compare('main moved to the top', BASE.replace('fn main {\n  print "mix"\n}\n', '').replace('// a comment that will be edited\n', '// a comment that will be edited\nfn main {\n  print "mix"\n}\n'), { key: 'same' });

// --- semantic edits inside the closure: digest and key must move ---------
compare('profile default changed', BASE.replace('real = 0.15', 'real = 0.16'), { key: 'change', changed: ['grade'] });
compare('space bound changed', BASE.replace('a: real in [0.0, 1.0]', 'a: real in [0.0, 1.5]'), { key: 'change', changed: ['mix'] });
compare('constraint body changed', BASE.replace('cfg.a * cfg.b >= profile.min_product', 'cfg.a * cfg.b >= 0.15 * profile.min_product'), { key: 'change', changed: ['purity'] });
compare('objective literal changed', BASE.replace('3.0 * cfg.b', '3.5 * cfg.b'), { key: 'change' });
compare('tolerance changed', BASE.replace('certify 0.0001', 'certify 0.001'), { key: 'change' });

// --- a semantic edit outside the closure: node moves, key does not -------
compare('main print changed', BASE.replace('print "mix"', 'print "blend"'), { key: 'same', changed: ['main'] });

// --- canonical form: numeric spelling must not matter --------------------
{
  edits += 1;
  const one = parse('space s { x: real in [0.0, 1.0] }\neigenstate { space s minimize cfg.x as e strategy certify 0.001 mode one }\n');
  const two = parse('space s { x: real in [0.00, 1e0] }\neigenstate { space s minimize cfg.x as e strategy certify 1e-3 mode one }\n');
  const k1 = searchKey(buildLineage(one).searches[0], { resolution: 16 });
  const k2 = searchKey(buildLineage(two).searches[0], { resolution: 16 });
  if (k1 !== k2) bad('NUMERIC-SPELLING-MATTERS', `0.0/[0.00,1e0] and 0.001/1e-3 produced different keys (${k1.slice(0, 8)} vs ${k2.slice(0, 8)})`);
}

// --- resolution is part of the key ---------------------------------------
{
  edits += 1;
  const lineage = buildLineage(parse(BASE));
  const search = lineage.searches[0];
  if (searchKey(search, { resolution: 16 }) === searchKey(search, { resolution: 17 })) {
    bad('RESOLUTION-NOT-IN-KEY', 'resolution 16 and 17 share a key');
  }
}

console.log(`\n${edits} edits checked against the lineage, ${problems} problem(s)`);
