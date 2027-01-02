// Eigenstate — Diagnostics as data
//
// Why this module exists: an AI coding agent cannot reliably act on prose. It
// needs a stable code it can switch on, a location it can jump to, and a fix
// it can apply without guessing. The checker has always produced good
// *messages* (`with the fix in the message`); this module gives those messages
// a machine contract without changing a single character of their text.
//
// Two rules keep it honest:
//
//   * The message is the source of truth. `code` is derived from it, never the
//     other way round, so `errors[]` (what every existing test asserts) and
//     `diagnostics[]` (what a tool reads) can never disagree.
//   * `fix` is populated only when the message already contains a concrete
//     action. It is not invented here: a guessed fix is worse than no fix.
//
// Codes are stable and documented in docs/DIAGNOSTICS.md; a test asserts this
// file and that document list the same set.

/**
 * The code table. `summary` is what `eigenstate guide diagnostics` prints and
 * what docs/DIAGNOSTICS.md is generated against.
 */
export const CODES = Object.freeze({
  // parse / lexical
  ES0100: { category: 'parse', summary: 'source does not parse' },
  // names and shape
  ES0201: { category: 'names', summary: 'unbound identifier' },
  ES0202: { category: 'names', summary: 'unknown function, record, space, store, constraint or service' },
  ES0203: { category: 'names', summary: 'a declaration used as a value' },
  ES0204: { category: 'names', summary: 'wrong number of arguments' },
  ES0205: { category: 'names', summary: 'duplicate or missing name, field or variant' },
  // types
  ES0301: { category: 'types', summary: 'type error (non-numeric operand, void misuse, missing return)' },
  ES0302: { category: 'dimensions', summary: 'dimension mismatch: the two values are different quantities' },
  ES0303: { category: 'dimensions', summary: 'same dimension, different units: a conversion is needed' },
  ES0304: { category: 'dimensions', summary: 'unit with no known conversion factor' },
  ES0305: { category: 'dimensions', summary: 'conversion into an int would truncate' },
  ES0306: { category: 'arrays', summary: 'array length, element type or index is invalid' },
  ES0307: { category: 'quantities', summary: 'a quantity declaration is not a valid dimension alias' },
  // design space
  ES0401: { category: 'search', summary: 'space, bounds, strategy or objective is not a compile-time constant (or is invalid)' },
  ES0402: { category: 'search', summary: 'search strategy or mode is not usable for this program' },
  ES0403: { category: 'resource', summary: 'a budget declaration is invalid, or has nothing it can bound' },
  ES0404: { category: 'laws', summary: 'a law has no invariant both engines can check, or no search names it' },
  ES0405: { category: 'contracts', summary: 'a contract names no function, an unknown one, or a second contract for the same function' },
  ES0407: { category: 'store', summary: 'a store record holds a value the chain cannot encode (only int, bool, string)' },
  ES0408: { category: 'costs', summary: 'a cost model claims a calibration without its measurement provenance, or declares provenance beside calibration "none"' },
  ES0409: { category: 'costs', summary: 'an objective named `energy` has no calibrated model: energy is measured per run, never declared per configuration' },
  // proofs (a warning, not a refusal: the analysis covers a fragment, and the
  // runtime check still enforces the clause)
  ES0406: { category: 'proofs', summary: 'a clause or invariant is false for every input in the analysed domain' },
  // purity and authority
  ES0501: { category: 'purity', summary: '@derive Memo on an impure function' },
  ES0502: { category: 'authority', summary: 'capability required but not held, or capability not declared' },
  // declared effects (`fn f(x: int) -> int ! {print}`)
  ES0801: { category: 'effects', summary: 'a declared effect set omits an effect the body performs (directly or through a call)' },
  ES0802: { category: 'effects', summary: 'an effect declaration names something outside the vocabulary' },
  // backend and reserved names
  ES0601: { category: 'backend', summary: 'construct has no engine that executes it (refused rather than ignored)' },
  ES0701: { category: 'backend', summary: 'identifier uses the reserved eig_ prefix' },
  // Resource limits of this engine (not errors in the source): a program that
  // recurses deeper than the checker can follow gets a diagnostic, not a
  // JS traceback (§1.77).
  ES0110: { category: 'resource', summary: 'the source nests deeper than this engine can follow' },
  ES0900: { category: 'other', summary: 'diagnostic with no more specific code' },
});

// Ordered: the first matching rule wins. Every pattern is anchored on text the
// checker already emits, so adding a rule never rewrites a message.
const RULES = [
  [/^Parser: |^Lexer: /, 'ES0100'],
  [/^unbound identifier/, 'ES0201'],
  [/^unknown (function|record|space|store|constraint|capability)\b/, 'ES0202'],
  [/^unknown service\b|has no method\b/, 'ES0202'],
  [/used as a value\b/, 'ES0203'],
  [/\bexpects \d+ argument|expected \d+ argument|wrong number of arguments/, 'ES0204'],
  [/^duplicate |duplicate (field|dimension|parameter|declaration)/, 'ES0205'],
  [/is missing field|has no field|no variants/, 'ES0205'],
  [/is listed twice/, 'ES0205'],
  [/^quantity '[^']*'( fact '[^']*')?: (exactly one|needs a unit|a fact's value must|must be a finite compile-time constant|that name is already a unit|a record of the same name|an enum dimension)/, 'ES0307'],
  [/^quantity '[^']*': dimension '[^']*' is dimensionless/, 'ES0307'],
  [/^duplicate constant|^quantity '[^']*' fact '[^']*': '.*' is already a/, 'ES0307'],
  [/may not shadow/, 'ES0307'],
  [/is a quantity; write/, 'ES0301'],
  [/^array literal|^array |array elements must be|array length/, 'ES0306'],
  [/out of bounds for|^index \d+ is out of bounds|indexing requires an array|array index must be|is not an array/, 'ES0306'],
  [/for loop iterates over \[/, 'ES0306'],
  [/expected \[[^\]]*; \d+\], got \[/, 'ES0306'],
  [/dimension mismatch/, 'ES0302'],
  [/same dimension, different units/, 'ES0303'],
  [/no known (conversion )?factor|unknown unit|unit .* is not known|with no known scale/, 'ES0304'],
  [/conversion into an 'int'|would truncate|scale into an int/, 'ES0305'],
  [/impure|not pure|Memo/, 'ES0501'],
  [/requires capability|no 'capability |does not hold/, 'ES0502'],
  [/^budget '[^']*': the limit must be a positive integer/, 'ES0403'],
  [/^budget '[^']*': bounds the configurations/, 'ES0403'],
  [/budget .*counts sampled configurations, and a certified search evaluates boxes/, 'ES0403'],
  [/^law '[^']*' invariant: expected bool/, 'ES0301'],
  [/^law '[^']*': /, 'ES0404'],
  [/^contract '[^']*' (requires|ensures): expected bool/, 'ES0301'],
  [/^contract '[^']*': /, 'ES0405'],
  [/^duplicate contract for function /, 'ES0205'],
  [/search strategy/, 'ES0402'],
  [/objective .* must be numeric|bounds of dimension|empty range|must be finite|must be compile-time constant|must be a compile-time/, 'ES0401'],
  [/space '|profile '/, 'ES0401'],
  // A search that reads a profile field it never declared, and a cfg field no
  // space has: both used to fall through to ES0900, which tells an agent
  // nothing it can act on.
  [/^eigenstate search reads profile\./, 'ES0401'],
  [/^cfg has no dimension/, 'ES0205'],
  [/^eigenstate search inside /, 'ES0601'],
  // A store record's value is bytes in a chain both engines must compute
  // identically; a real has no text form they agree on (src/store.mjs).
  [/^store '.*record '.*': a store holds/, 'ES0407'],
  [/^cost model '[^']*': (calibration '[^']*' is a measured claim|'unit' must be|'calibration' must be|'samples' must be|'uncertainty' must be|declares measurement metadata)/, 'ES0408'],
  [/^objective 'energy' has no calibrated model/, 'ES0409'],
  // An effect declaration is checked against the body's derived closure, so a
  // refusal names the effect the declaration leaves out (ES0801) or the word
  // that is not in the vocabulary at all (ES0802).
  [/^fn '[^']*': the declaration '! [^']*' omits /, 'ES0801'],
  [/^task '[^']*': the declaration '! [^']*' omits /, 'ES0801'],
  [/ is not an effect; the vocabulary is /, 'ES0802'],
  [/reserved 'eig_'|reserved for the native backend/, 'ES0701'],
  [/no engine executes|no execution mode/, 'ES0601'],
  [/^operator |^unary |requires numbers|may complete without returning|non-boolean|cannot compare|used where|void/, 'ES0301'],
  [/cannot print a value of type|print of an array/, 'ES0301'],
];

/** Code for a checker message, or ES0900 when nothing matches. */
export function codeFor(message) {
  for (const [re, code] of RULES) if (re.test(message)) return code;
  return 'ES0900';
}

// A fix is extracted, never invented: each rule must capture text that is
// already in the message and that names an action the author can take.
const FIX_RULES = [
  [/e\.g\. '([^']+)'/, (m) => m[1]],
  [/;\s*(add 'requires \[[^\]]+\]' or widen the enclosing 'requires' list)/, (m) => m[1]],
  [/;\s*(convert one of them first[^;]*)/, (m) => m[1]],
  [/;\s*(fractional dimensions are not representable)/, (m) => m[1]],
  [/—\s*(remove the scope or run its body directly)/, (m) => m[1]],
  [/—\s*(add '[^']+' to the declaration, or remove it from the body)/, (m) => m[1]],
  [/;\s*(a field name must have the same type in every (space|profile))/, (m) => m[1]],
  [/(identifiers beginning with 'eig_' are reserved for the native backend)/, () => 'rename the identifier; eig_ is reserved'],
  [/(write it as a real literal or use a real-typed position)/, (m) => m[1]],
  [/(write it as a real literal)/, (m) => m[1]],
];

export function fixFrom(message) {
  for (const [re, build] of FIX_RULES) {
    const m = re.exec(message);
    if (m) return build(m);
  }
  return null;
}

/**
 * One diagnostic record.
 *
 * `line` is the line of the enclosing declaration or statement. The AST carries
 * declaration and statement lines, not per-expression spans, and this module
 * does not pretend otherwise: a diagnostic inside a long function points at the
 * statement, and the message names the operator and types involved.
 */
export function diagnosticFrom(message, { severity = 'error', line = null, declaration = null } = {}) {
  const code = codeFor(message);
  return {
    severity,
    code,
    category: (CODES[code] || CODES.ES0900).category,
    message,
    fix: fixFrom(message),
    line,
    declaration,
  };
}

/** True for the engine's own stack limit, which is a resource, not a bug. */
export function isStackOverflow(error) {
  return error instanceof RangeError && /Maximum call stack size exceeded/.test(error.message);
}

/**
 * The diagnostic for a walk that recursed past this engine's stack.
 *
 * `V8`'s limit is a property of the engine, not of the program's meaning: the
 * same source may check under a larger stack. The record says so, and names the
 * phase, rather than reporting a syntax error the source does not have.
 */
export function overflowDiagnostic(phase, file = null) {
  const message = `the ${phase} recursed past this engine's stack: the program nests deeper than the engine can follow`
    + ' (a resource limit, not a syntax error — split the expression into named values)';
  return {
    severity: 'error',
    code: 'ES0110',
    category: 'resource',
    message,
    fix: 'split the expression into named values, or flatten the nesting',
    line: null,
    file,
  };
}

/** Machine-readable diagnostic for a parse failure. */
export function parseDiagnostic(error, file = null) {
  const message = error && error.message ? error.message : String(error);
  return {
    severity: 'error',
    code: 'ES0100',
    category: 'parse',
    message,
    fix: null,
    line: Number.isInteger(error && error.line) ? error.line : null,
    column: Number.isInteger(error && error.column) ? error.column : null,
    file,
  };
}

/** `file:line: CODE: message` plus an optional fix line — one diagnostic. */
export function formatDiagnostic(d, file = null) {
  const where = d.file || file || '<source>';
  const at = Number.isInteger(d.line) ? `${where}:${d.line}` : where;
  const head = `${at}: ${d.code} ${d.message}`;
  return d.fix ? `${head}\n    fix: ${d.fix}` : head;
}
