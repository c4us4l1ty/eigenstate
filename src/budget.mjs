// Eigenstate — budgets: one rule, three readers
//
// A `budget name = N` declaration bounds how many configurations a program's
// searches may evaluate. Three places need the same answer to "which budget
// applies, and what does exceeding it say?":
//
//   * the interpreter's search loop (src/solver.mjs),
//   * the native backend, which emits the check as Rust (src/codegen/rust.mjs),
//   * the IR, which reports the minimum and names its (src/esir.mjs).
//
// Duplicating the selection rule in three files is how the two engines end up
// disagreeing about which budget was hit. So it lives here, once.

/**
 * The binding budget of a program, or null.
 *
 * Every declared budget counts the same thing (configurations evaluated by this
 * program, across all searches), so the binding one is the smallest limit. Ties
 * are broken by name, which makes the reported budget a function of the
 * declarations rather than of a `Map`'s insertion order — the same program must
 * produce the same message in both engines and in a cached run.
 *
 * @param {Map<string, number>|Array<{name: string, limit: number}>} budgets
 * @returns {{name: string, limit: number}|null}
 */
export function effectiveBudget(budgets) {
  if (!budgets) return null;
  const entries = budgets instanceof Map
    ? [...budgets.entries()]
    : budgets.map((b) => [b.name, b.limit]);
  const usable = entries
    .filter(([, limit]) => typeof limit === 'number' && Number.isFinite(limit))
    .sort(([an, a], [bn, b]) => (a - b) || (an < bn ? -1 : an > bn ? 1 : 0));
  if (usable.length === 0) return null;
  return { name: usable[0][0], limit: usable[0][1] };
}

/**
 * The sentence both engines produce when a budget is exhausted.
 *
 * The counter increments *before* a configuration is evaluated, so a limit of N
 * evaluates exactly N configurations and the error names the (N+1)-th. This
 * string is compared byte for byte across engines by tests/budgets.test.mjs;
 * change it in one place only.
 */
export function budgetMessage(name, limit, used) {
  return `budget '${name}': configuration limit ${limit} reached (the program would evaluate configuration ${used})`;
}
