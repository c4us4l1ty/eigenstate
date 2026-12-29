// Eigenstate — where the searches are.
//
// `eigenstate { .. }` is both a declaration and a *statement*: a search can be
// written inside a function body and runs when that function runs. Three
// components answer "does this program search, and with what?" — the checker
// (a budget must have something to bound; a law must be named by a search), the
// IR (one record per search), and the native backend (it cannot embed a
// solver). Before this module each of them walked only the top-level
// declarations, so a program such as
//
//     fn go() { eigenstate { space s minimize cfg.x mode one } }
//
// was refused by the checker for "declaring no search" and crashed `check`
// outright (ESIR had no mapping for the statement kind). One definition, used
// by all three, is the fix — and the reason this is a module rather than three
// copies of a walk.

/** Visit every statement in a block, including those nested in control flow. */
export function forEachStatement(stmts, visit) {
  for (const s of stmts || []) {
    if (!s || typeof s !== 'object' || !s.kind) continue;
    visit(s);
    for (const key of ['body', 'then', 'else', 'branches']) {
      const v = s[key];
      if (Array.isArray(v)) forEachStatement(v, visit);
      else if (v && typeof v === 'object' && v.kind) forEachStatement([v], visit);
    }
  }
}

/**
 * Every search in the program, in source order.
 *
 * Each entry is `{ node, in: <enclosing fn name or null>, decl }` — `decl` is the
 * top-level declaration the search lives in (itself, for a declared search; the
 * enclosing function, for a statement search), which is what declaration
 * lineage digests: a search with no declaration of its own is a function of the
 * function that runs it. `in` is what lets
 * the IR name a statement search without colliding with a declaration over the
 * same space and mode, and what tells a reader that the search happens when
 * that function is called rather than when the program starts.
 */
export function allSearches(ast) {
  const out = [];
  for (const d of ast.decls) {
    if (d.kind === 'Eigenstate') out.push({ node: d, in: null, decl: d });
  }
  for (const d of ast.decls) {
    if (d.kind !== 'Fn' && d.kind !== 'Task') continue;
    forEachStatement(d.body, (st) => {
      if (st.kind === 'Eigenstate') out.push({ node: st, in: d.name, decl: d });
    });
  }
  return out;
}
