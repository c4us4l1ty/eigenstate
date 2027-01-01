// Reading an evidence record as *text*, not as data.
//
// Every parity test in this repository parses the record and compares values, and
// that is the right thing for a value-level claim: 0 and 0.0 are the same number.
// It is the wrong thing for the record itself, because the record is a document —
// it is written to stdout, quoted in reports, and hashed into lineage — so two
// engines that agree about the number and disagree about its spelling produce two
// different documents. The record's numbers are therefore checked here as text:
// this module walks a record's JSON source and hands back every number token with
// the path it sits at, so a test can say `"objective": 0.0006249999999999997` is
// spelled the way `JSON.stringify` spells that double (docs/ESIR-v0.2.md §1.28).

/**
 * Every number token in a JSON text, with its path.
 *
 * The record is machine-written JSON, so a small recursive-descent reader is
 * enough, and reading the *source* is the point: `JSON.parse` would throw the
 * spelling away. A number is consumed per the JSON grammar (`-?int(.frac)?(e±int)?`)
 * and returned raw; everything else is only walked far enough to know where the
 * next number is.
 */
export function numberTokens(text) {
  const out = [];
  let i = 0;

  const fail = (why) => {
    throw new Error(`record text: ${why} at byte ${i}: ${JSON.stringify(text.slice(i, i + 40))}`);
  };

  const skip = () => {
    while (i < text.length) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i += 1;
      else break;
    }
  };

  const readString = () => {
    if (text[i] !== '"') fail('expected a string');
    i += 1;
    let value = '';
    while (i < text.length) {
      const c = text[i];
      if (c === '"') { i += 1; return value; }
      if (c === '\\') {
        const esc = text[i + 1];
        if (esc === 'u') { value += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16)); i += 6; }
        else {
          value += ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[esc];
          i += 2;
        }
        continue;
      }
      value += c;
      i += 1;
    }
    return fail('unterminated string');
  };

  const readNumber = () => {
    const start = i;
    if (text[i] === '-') i += 1;
    while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    if (text[i] === '.') {
      i += 1;
      while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i += 1;
      if (text[i] === '+' || text[i] === '-') i += 1;
      while (i < text.length && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    return text.slice(start, i);
  };

  const readValue = (path) => {
    skip();
    const c = text[i];
    if (c === '{') {
      i += 1;
      skip();
      if (text[i] === '}') { i += 1; return; }
      for (;;) {
        skip();
        const key = readString();
        skip();
        if (text[i] !== ':') fail('expected :');
        i += 1;
        readValue(path ? `${path}.${key}` : key);
        skip();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return; }
        fail('expected , or }');
      }
    }
    if (c === '[') {
      i += 1;
      skip();
      if (text[i] === ']') { i += 1; return; }
      for (let index = 0; ; index += 1) {
        readValue(`${path}[${index}]`);
        skip();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === ']') { i += 1; return; }
        fail('expected , or ]');
      }
    }
    if (c === '"') { readString(); return; }
    if (c === 't' || c === 'f' || c === 'n') {
      const word = text.slice(i, i + 4);
      for (const literal of ['true', 'false', 'null']) {
        if (text.slice(i, i + literal.length) === literal) { i += literal.length; return; }
      }
      fail(`expected a literal, saw ${JSON.stringify(word)}`);
    }
    if (c === '-' || (c >= '0' && c <= '9')) { out.push({ path, raw: readNumber() }); return; }
    fail('expected a value');
  };

  readValue('');
  skip();
  if (i !== text.length) fail('trailing bytes after the record');
  return out;
}

/**
 * The numbers of a record, each spelled the way `JSON.stringify` spells it.
 *
 * `JSON.stringify` is the interpreter's writer and the reference dialect
 * (docs/ESIR-v0.2.md §1.28): the shortest decimal that round-trips, positional
 * between 1e-6 and 1e21, `e±N` outside it, no trailing `.0` on an integral value.
 * Comparing a token with `JSON.stringify(JSON.parse(token))` asks the token a
 * question about itself, so the check needs no second engine and no fixed corpus.
 *
 * @returns {string[]} the offending tokens, as `<path>: <text> (expected <text>)`
 */
export function nonCanonicalNumbers(recordText) {
  const bad = [];
  for (const { path, raw } of numberTokens(recordText)) {
    const want = JSON.stringify(JSON.parse(raw));
    if (raw !== want) bad.push(`${path}: ${raw} (expected ${want})`);
  }
  return bad;
}

/**
 * The one field whose job is to differ between backends.
 *
 * Everything else in a record is a function of the program and the resolution:
 * the configuration, the objectives, the constraint evidence, the reuse counters
 * and the lineage closure are the same bytes whichever engine wrote them. So the
 * cross-engine comparison normalises exactly this and asserts equality on the
 * rest — which is what makes it a claim about the record and not about the
 * fields.
 */
export const normaliseBackend = (text) => text.replace(/"backend":"[^"]*"/g, '"backend":"<backend>"');
