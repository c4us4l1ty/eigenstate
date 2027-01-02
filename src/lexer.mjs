// Eigenstate — Lexer
// Tokenizes `.es` source into a flat token stream for the parser.
// No dependencies; runs on plain Node.js.

export const TT = Object.freeze({
  NUMBER: 'NUMBER',
  STRING: 'STRING',
  IDENT: 'IDENT',
  KEYWORD: 'KEYWORD',
  PUNCT: 'PUNCT',
  EOF: 'EOF',
});

// Multi-character operators are matched greedily, longest first.
const PUNCT_OPS = [
  '==', '!=', '<=', '>=', '&&', '||', '->', '=>', '..',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '&', '|', '.', '^',
  '(', ')', '{', '}', '[', ']', ',', ';', ':', '@', '#',
];

// Full keyword set for the Eigenstate grammar (v0.2).
const KEYWORDS = new Set([
  // design-space core
  'space', 'constraint', 'eigenstate', 'evidence', 'objective',
  'minimize', 'maximize', 'mode', 'all', 'one', 'pareto', 'limit',
  // NOTE: `min` is deliberately absent. It used to be reserved here, which
  // made the documented `min(a, b)` builtin unparseable (a KEYWORD cannot
  // start a call) while `max(a, b)` worked — an asymmetry no test caught.
  // Search modes are `minimize`/`maximize`; neither needs `min` reserved.
  'subject', 'to', 'full', 'cost', 'strategy',
  // state & transformation
  'state', 'transform', 'law', 'invariant', 'observe', 'variation',
  'fidelity', 'profile', 'evolve', 'replay',
  // 2501-grade primitives
  'quantity', 'dimension', 'admit', 'refuse', 'store', 'record',
  'capability', 'scope', 'budget', 'fit', 'derive', 'from',
  'chained', 'tolerance',
  // rattle/blood-style
  'contract', 'requires', 'ensures', 'service', 'provide', 'needs',
  'race', 'par',
  // reversibility / thermodynamics
  'reversible', 'thermo', 'target', 'von_neumann', 'dataflow',
  'cellular', 'neuromorphic',
  // types & control
  'real', 'int', 'bool', 'enum', 'in', 'fn', 'task', 'let',
  'if', 'else', 'for', 'while', 'return', 'true', 'false', 'of', 'as',
  'print',
]);

function isDigit(c) { return c >= '0' && c <= '9'; }
function isIdentStart(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
}
function isIdentPart(c) { return isIdentStart(c) || isDigit(c); }

export function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;

  // Line starts, so every token carries the line an author (or an agent) can
  // jump to. A character offset is not actionable; `file:line` is.
  const lineStarts = [0];
  for (let k = 0; k < n; k++) if (src[k] === '\n') lineStarts.push(k + 1);
  const lineAt = (pos) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };

  const push = (type, value, pos) => tokens.push({ type, value, pos, line: lineAt(pos) });

  while (i < n) {
    const c = src[i];

    // whitespace
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }

    // comments: // line and /* block */
    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    const pos = i;

    // numbers: 3, 3.5, 1e-4, 0.5e3 (underscores allowed as digit separators)
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1]))) {
      let j = i;
      while (j < n && (isDigit(src[j]) || src[j] === '_')) j++;
      if (j < n && src[j] === '.' && isDigit(src[j + 1])) {
        j++;
        while (j < n && (isDigit(src[j]) || src[j] === '_')) j++;
      }
      if (j < n && (src[j] === 'e' || src[j] === 'E')) {
        j++;
        if (src[j] === '+' || src[j] === '-') j++;
        while (j < n && isDigit(src[j])) j++;
      }
      const raw = src.slice(i, j).replace(/_/g, '');
      push(TT.NUMBER, raw, pos);
      i = j;
      continue;
    }

    // strings
    if (c === '"') {
      let j = i + 1;
      let out = '';
      const failString = (why) => {
        throw new Error(`Lexer: ${why} at line ${lineAt(j)} (position ${j})`);
      };
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\') {
          const nx = src[j + 1];
          const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };
          // An escape the language does not define used to lose its backslash
          // silently: `"C:\path"` became `"C:path"` and `"\u00e9"` became
          // `"u00e9"`, while docs/ESIR-v0.2.md advertised `\u{…}` (§1.80). A
          // string literal is the one place where a quiet rewrite is hardest to
          // notice, so an unknown escape is refused and the two unicode forms the
          // documentation advertises are implemented.
          if (nx === 'u') {
            if (src[j + 2] === '{') {
              const BS = String.fromCharCode(92);
              // Read only the digits that are there: scanning to the next `}` in
              // the file would swallow the closing quote of the literal and report
              // the swallowed source as if it were the code point.
              let k = j + 3;
              while (k < n && k < j + 9 && /[0-9a-fA-F]/.test(src[k])) k += 1;
              const hex = src.slice(j + 3, k);
              if (src[k] !== '}') {
                if (hex === '') failString(`${BS}u{…} needs 1 to 6 hex digits (got '${src[k] ?? ''}')`);
                failString(`unterminated ${BS}u{…} escape: expected '}' after '${hex}'`);
              }
              if (hex === '') failString(`empty ${BS}u{…} escape: write 1 to 6 hex digits`);
              const code = parseInt(hex, 16);
              if (code > 0x10ffff) failString(`code point U+${hex.toUpperCase()} is beyond U+10FFFF`);
              out += String.fromCodePoint(code);
              j = k + 1;
            } else {
              const raw = src.slice(j + 2, j + 6);
              const hex = raw.split('"')[0]; // do not read past the closing quote
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                const BS = String.fromCharCode(92);
                failString(`${BS}u needs four hex digits` + (hex === '' ? '' : ` (got '${hex}')`)
                  + `; write ${BS}u{…} for a longer code point`);
              }
              out += String.fromCodePoint(parseInt(hex, 16));
              j += 6;
            }
          } else if (Object.prototype.hasOwnProperty.call(map, nx)) {
            out += map[nx];
            j += 2;
          } else {
            // Spelled with String.fromCharCode(92) so this message cannot be
            // mangled by the escaping it is describing.
            const BACKSLASH = String.fromCharCode(92);
            const supported = ['n', 't', 'r', '"', BACKSLASH, 'uXXXX', 'u{…}']
              .map((e) => BACKSLASH + e).join(' ');
            failString(`unknown escape '${BACKSLASH}${nx ?? ''}' in a string literal (supported: ${supported})`);
          }
        } else {
          out += src[j];
          j++;
        }
      }
      j++; // closing quote
      push(TT.STRING, out, pos);
      i = j;
      continue;
    }

    // identifiers / keywords
    if (isIdentStart(c)) {
      let j = i;
      while (j < n && isIdentPart(src[j])) j++;
      const word = src.slice(i, j);
      push(KEYWORDS.has(word) ? TT.KEYWORD : TT.IDENT, word, pos);
      i = j;
      continue;
    }

    // punctuation (longest match)
    let matched = null;
    for (const op of PUNCT_OPS) {
      if (src.startsWith(op, i)) { matched = op; break; }
    }
    if (matched) {
      push(TT.PUNCT, matched, pos);
      i += matched.length;
      continue;
    }

    throw new Error(`Lexer: unexpected character '${c}' at line ${lineAt(i)} (position ${i})`);
  }

  push(TT.EOF, null, n);
  return tokens;
}
