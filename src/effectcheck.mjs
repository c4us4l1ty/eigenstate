// Eigenstate — Declared effects: `fn f(x: int) -> int ! {print}`
//
// The IR *derives* an effect set for every body (src/esir.mjs's `collectFacts`
// walks the body through the closed tables in src/effects.mjs and folds the call
// graph). Derivation is a claim the compiler makes about a body it can see. A
// **declaration** is the opposite direction: the author states the effect set in
// the signature, and the checker holds the body to it. `f : A → B ! ℰ` stops
// being a proposal and becomes something the compiler refuses programs over
// (docs/SYNTAX-v0.2.md §4.14, docs/ESIR-v0.2.md §1.38).
//
// Three rules, and each one is why the others are checkable:
//
//   1. **A declaration is a promise, not a hint.** `! {print}` on a body that
//      only computes is legal (a superset is honest — a caller may need the
//      guarantee, not the tightest true set), but `! {}` on a body that prints
//      is refused, with the effect named.
//   2. **A declaration is used, not just checked.** A *caller's* closure uses
//      the callee's *declared* set when the callee has one, and the derived set
//      otherwise. That is the point of declaring: the caller's check does not
//      have to descend into a body the callee already promised about.
//   3. **A function with no declaration is inferred, never assumed pure.** An
//      unannotated body's derived set is folded into its callers exactly as
//      before, so adding annotations cannot make an existing program's effects
//      disappear from the derivation. `null` and `! {}` are different claims and
//      the AST keeps them apart.
//
// The derivation here is a *second* implementation of the fold ESIR performs
// (src/esir.mjs: `collectFacts` then a fixpoint over the call graph), on purpose:
// the checker has to answer before IR construction runs, and a cross-check that
// the two agree over the whole corpus (tests/effect_annotations.test.mjs) is
// worth more than a shared helper that would hide a disagreement. They do share
// the body walk and the effect tables, so a construct the walker gains is
// classified once.

import { EFFECTS } from './effects.mjs';
import { collectFacts } from './esir.mjs';

const VOCABULARY = Object.freeze(Object.keys(EFFECTS).sort());

/**
 * Every unit that owns a body: top-level `fn`/`task` declarations, and the
 * methods of a `service` (which callers reach as `service.method`).
 */
export function effectUnits(ast) {
  const units = new Map();
  for (const decl of ast.decls) {
    if (decl.kind === 'Fn' || decl.kind === 'Task') {
      units.set(decl.name, {
        key: decl.name,
        kind: decl.kind.toLowerCase(),
        name: decl.name,
        decl,
        body: decl.body,
        declared: decl.effects || null,
        line: decl.line ?? null,
      });
    } else if (decl.kind === 'Service') {
      for (const method of decl.methods || []) {
        const key = `${decl.name}.${method.name}`;
        units.set(key, {
          key,
          kind: 'service method',
          name: key,
          decl: method,
          body: method.body,
          declared: method.effects || null,
          line: decl.line ?? null,
          // The enclosing service, so `collectFacts` can resolve a bare sibling
          // call (`b(x)` inside `db.a`) to `db.b` — the same resolution the IR
          // lowering and the interpreter make (docs/ESIR-v0.2.md §1.39).
          self: { service: decl.name, methods: new Set((decl.methods || []).map((m) => m.name)) },
        });
      }
    }
  }
  return units;
}

/**
 * Own-body effects per unit, the fold over the call graph, and where each effect
 * came from (`'body'`, or the unit that contributed it).
 *
 * `derived` is the transitive set; `assumed` is what a *caller* folds in for the
 * unit — the declaration when there is one, the derivation when there is not.
 */
export function deriveEffects(ast) {
  const units = effectUnits(ast);
  const fnNames = new Set([...units.values()].filter((u) => u.kind !== 'service method').map((u) => u.key));
  const serviceNames = new Set(ast.decls.filter((d) => d.kind === 'Service').map((d) => d.name));

  for (const unit of units.values()) {
    const facts = collectFacts(unit.body, fnNames, serviceNames, 'stmts', unit.self || null);
    unit.own = new Set(facts.effects);
    unit.calls = facts.calls;
    unit.serviceCalls = facts.serviceCalls;
  }

  const assumed = new Map();
  const provenance = new Map();
  const derived = new Map();
  for (const unit of units.values()) {
    assumed.set(unit.key, new Set(unit.declared || unit.own));
    provenance.set(unit.key, new Map());
  }

  // The fold: each pass recomputes every unit's derived set from its own effects
  // and its callees' assumed sets. Both the declared and the derived sets can
  // only grow or stay, and the vocabulary is finite, so this terminates; the
  // bound is belt-and-braces against a malformed AST.
  const limit = units.size + 2;
  let changed = true;
  let pass = 0;
  while (changed && pass < limit) {
    changed = false;
    pass += 1;
    for (const unit of units.values()) {
      const next = new Set(unit.own);
      const from = new Map();
      for (const effect of unit.own) from.set(effect, 'body');
      for (const callee of [...unit.calls, ...unit.serviceCalls]) {
        const theirs = assumed.get(callee);
        if (!theirs) continue; // an unknown callee is the checker's ES0202, not ours
        for (const effect of theirs) {
          next.add(effect);
          if (!from.has(effect)) from.set(effect, callee);
        }
      }
      const before = derived.get(unit.key);
      const grew = !before || next.size !== before.size
        || [...next].some((e) => !before.has(e));
      derived.set(unit.key, next);
      provenance.set(unit.key, from);
      if (unit.declared === null && grew) {
        // An unannotated unit's callers fold its derivation, so growth matters.
        const priorAssumed = assumed.get(unit.key);
        if (next.size !== priorAssumed.size || [...next].some((e) => !priorAssumed.has(e))) {
          assumed.set(unit.key, next);
          changed = true;
        }
      }
    }
  }

  return { units, derived, assumed, provenance };
}

const list = (names) => (names.length === 1 ? `'${names[0]}'` : names.map((n) => `'${n}'`).join(', '));

/**
 * The check itself: for every unit that declares an effect set, the derived set
 * must be inside it, every name must be in the vocabulary, and no name may be
 * listed twice.
 *
 * Returns `[{ message, line, declaration }]` — the caller supplies the diagnostic
 * plumbing, so `errors[]` and `diagnostics[]` stay derived from one message.
 */
export function checkEffectDeclarations(ast) {
  const { units, derived, provenance } = deriveEffects(ast);
  const out = [];

  for (const unit of units.values()) {
    if (unit.declared === null) continue;
    const where = `${unit.kind} '${unit.name}'`;
    const declared = new Set();

    for (const name of unit.declared) {
      if (!Object.hasOwn(EFFECTS, name)) {
        out.push({
          message: `${where}: ${name === '' ? 'an empty effect name' : `'${name}'`} is not an effect; `
            + `the vocabulary is ${VOCABULARY.join(', ')}`,
          line: unit.line,
          declaration: unit.name,
        });
        continue;
      }
      if (declared.has(name)) {
        out.push({
          message: `${where}: effect '${name}' is listed twice in the declaration`,
          line: unit.line,
          declaration: unit.name,
        });
        continue;
      }
      declared.add(name);
    }

    const spelled = declared.size === 0 ? '! {}' : `! {${[...declared].sort().join(', ')}}`;
    const missing = [...derived.get(unit.key)].filter((e) => !declared.has(e)).sort();
    for (const effect of missing) {
      const via = provenance.get(unit.key).get(effect);
      const how = !via || via === 'body'
        ? 'performed by the body'
        : `performed via '${via}'`;
      out.push({
        message: `${where}: the declaration '${spelled}' omits '${effect}', ${how} — `
          + `add '${effect}' to the declaration, or remove it from the body`,
        line: unit.line,
        declaration: unit.name,
      });
    }
  }

  return out;
}
