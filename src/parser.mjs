// Eigenstate — Parser
// Recursive-descent parser. Produces a plain-object AST consumed by the
// evaluator, the solver, and the code generators.

import { tokenize, TT } from './lexer.mjs';
import { UNIT_SCALE } from './units.mjs';

// Unit names a literal may be suffixed with. `UNIT_SCALE` is the table of units
// with a known conversion factor; the parser accepts exactly those, so an
// unknown name stays an identifier and is reported by the checker (which knows
// the declared units) rather than being silently read as a unit here.
const KNOWN_UNITS = new Set(Object.keys(UNIT_SCALE));

/** For the message: the units a literal may be suffixed with, spelled out. */
const UNIT_LIST = [...KNOWN_UNITS].join(', ');

export class ParseError extends Error {
  constructor(message, line = null, column = null) {
    super(message);
    this.name = 'ParseError';
    this.line = line;
    this.column = column;
  }
}

export function parse(src) {
  const tokens = tokenize(src);
  const p = new Parser(tokens, src);
  const program = p.parseProgram();
  p.expectEOF();
  return program;
}

class Parser {
  constructor(tokens, src = '') {
    // The source text is kept only for one question: does a unit suffix sit on
    // the same line as its number? (`0 s` on one line is "zero seconds";
    // `0` then a variable `s` on the next line is an assignment.) Without that
    // test, a single-letter unit name like `s` swallows a statement's target —
    // which is exactly what happened the first time this was written.
    this.src = src;
    this.toks = tokens;
    this.pos = 0;
    // Record type names declared so far in this file. Record literals
    // (`OrbitState { x: ... }`) are only recognized for known, capitalized
    // record names, so an identifier followed by a block (e.g. an `if`
    // test) is never misread as a record literal.
    this.recordNames = new Set();
  }

  // ---- token helpers ----
  peek(k = 0) { return this.toks[this.pos + k]; }
  cur() { return this.toks[this.pos]; }
  at(type, value) {
    const t = this.cur();
    if (t.type !== type) return false;
    if (value !== undefined) return t.value === value;
    return true;
  }
  eat() { return this.toks[this.pos++]; }
  /**
   * A unit suffix belongs to the statement it ends: `admit g = 9.81 m`,
   * `observe run: alt = 400 km`. Two tests decide it, and both are needed: the
   * name must be a **known** unit, and it must sit on the **same line** as the
   * statement that started at `startPos`. Without them the parser read the first
   * identifier of the *next* statement as a unit, so
   *
   *     admit d = i + i
   *     total = total + d
   *
   * became `admit d = i + i total` and failed at the `=` on the next line
   * (`ES0100 unexpected token PUNCT '='`) — a program no engine could run and no
   * author could see. This is the rule the number lexer already states for
   * `0 s` (`0` then a variable `s` on the next line is an assignment, not zero
   * seconds), applied where a *statement* ends rather than where a literal does.
   * It was found twice: once in `parseAdmit` (docs/ESIR-v0.2.md §1.35) and again
   * in `parseObserve` when the effect corpus first wrote two statements in a row.
   */
  unitSuffixAfter(startPos) {
    if (!this.at(TT.IDENT)) return null;
    if (!KNOWN_UNITS.has(this.cur().value)) return null;
    if (this.src.slice(startPos, this.cur().pos).indexOf(String.fromCharCode(10)) !== -1) return null;
    return this.eat().value;
  }

  /**
   * Inside a literal, a value cannot be followed by an identifier: `[1 degC]`,
   * `C { T: 2 degC }`. The two things it can be are a missing `,` and a unit
   * this language does not know — `degC` is not in the table, so the number
   * parser correctly refused to swallow it and, without this, the reader got
   * `expected PUNCT ',' but got IDENT 'degC'`. Naming both causes costs one
   * token of lookahead and keeps the refusal a sentence about units. This is
   * only checked where a statement *cannot* start (literal element lists), so
   * `let a: int = 1 b = 2` on one line is unaffected.
   */
  noValueFollows() {
    if (!this.at(TT.IDENT)) return;
    const name = this.cur().value;
    throw new ParseError(
      `'${name}' cannot follow a value here: either a ',' is missing, or '${name}' is a unit this language does not know (known units: ${UNIT_LIST})`,
      this.cur().line ?? null,
      this.cur().column ?? null,
    );
  }

  /** Throw a parse error that names the line, not a character offset. */
  fail(where, t = this.cur()) {
    throw new ParseError(
      `Parser: ${where} at line ${t.line} (position ${t.pos})`, t.line, null
    );
  }

  expect(type, value) {
    const t = this.cur();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      const want = value !== undefined ? `${type} '${value}'` : type;
      throw new ParseError(
        `Parser: expected ${want} but got ${t.type} '${t.value}' at line ${t.line} (position ${t.pos})`,
        t.line
      );
    }
    return this.eat();
  }
  expectKw(kw) { return this.expect(TT.KEYWORD, kw); }
  expectAnyKw() { return this.expect(TT.KEYWORD, undefined); }
  expectPunct(op) { return this.expect(TT.PUNCT, op); }

  // ---- top-level ----
  parseProgram() {
    const decls = [];
    while (!this.at(TT.EOF)) {
      decls.push(this.parseDecl());
    }
    return { kind: 'Program', decls };
  }

  parseDecl() {
    const start = this.cur();
    const decl = this.parseDeclBody();
    if (decl && decl.line === undefined && start) decl.line = start.line;
    return decl;
  }

  parseDeclBody() {
    // @derive decorator prefix (Blood-style compile-time codegen)
    // Syntax: @derive <Name> <decl>  — the keyword names the codegen,
    // the following identifier is the name being derived.
    if (this.at(TT.PUNCT, '@')) {
      this.eat();
      this.expectKw('derive');
      const deriveName = this.expect(TT.IDENT).value;
      const decl = this.parseDecl();
      decl.derives = decl.derives || [];
      decl.derives.push(deriveName);
      return decl;
    }
    const t = this.cur();
    if (t.type !== TT.KEYWORD) {
      this.fail('expected a declaration keyword', t);
    }
    switch (t.value) {
      case 'space': return this.parseSpace();
      case 'constraint': return this.parseConstraint();
      case 'eigenstate': return this.parseEigenstate();
      case 'contract': return this.parseContract();
      case 'service': return this.parseService();
      case 'quantity': return this.parseQuantity();
      case 'law': return this.parseLaw();
      case 'store': return this.parseStore();
      case 'capability': return this.parseCapability();
      case 'scope': return this.parseScope();
      case 'budget': return this.parseBudget();
      case 'cost': return this.parseCost();
      case 'record': return this.parseRecord();
      case 'profile': return this.parseProfile();
      case 'fn': return this.parseFn(false);
      case 'task': return this.parseFn(true);
      default:
        this.fail(`unknown declaration '${t.value}'`, t);
    }
  }

  // ---- design-space core ----
  parseSpace() {
    this.expectKw('space');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const dims = [];
    while (!this.at(TT.PUNCT, '}')) {
      dims.push(this.parseDim());
      this.optPunct(',');
    }
    this.expectPunct('}');
    return { kind: 'Space', name, dims };
  }

  parseDim() {
    const start = this.cur();
    const dim = this.parseDimBody();
    if (dim && dim.line === undefined && start) dim.line = start.line;
    return dim;
  }

  parseDimBody() {
    const name = this.expect(TT.IDENT).value;
    this.expectPunct(':');
    const typ = this.parseDimType();
    let bounds = null;
    // enum dims carry their variants in { }, so they have no bounds.
    // bool dims are always `[false, true]`, so their bounds are optional and
    // ignored: requiring numeric bounds made every bool dimension unusable
    // (without `in [...]` it did not parse; with it, the checker demanded
    // numeric constants).
    if (!(typ && (typ.enum || typ.layout))) {
      const base = typeof typ === 'string' ? typ : (typ && typ.base);
      if (base === 'bool') {
        if (this.at(TT.KEYWORD, 'in')) { this.eat(); bounds = this.parseBounds(); }
      } else {
        this.expectKw('in');
        bounds = this.parseBounds();
      }
    }
    return { kind: 'Dim', name, type: typ, bounds };
  }

  parseDimType() {
    const t = this.cur();
    if (t.type === TT.KEYWORD && (t.value === 'real' || t.value === 'int' || t.value === 'bool')) {
      this.eat();
      // A dimension of a design space can name its unit exactly as a parameter
      // can: `thickness: real<mm> in [0.5, 5.0]`. The bounds are then in that
      // unit, which is what makes units usable where they matter most — the
      // space being searched.
      if (t.value !== 'bool' && this.at(TT.PUNCT, '<')) {
        this.eat();
        let unit = '';
        while (!this.at(TT.PUNCT, '>') && !this.at(TT.EOF)) unit += this.eat().value;
        this.expectPunct('>');
        return { base: t.value, unit };
      }
      return t.value;
    }
    if (t.type === TT.KEYWORD && t.value === 'enum') {
      this.eat();
      this.expectPunct('{');
      const variants = [];
      while (!this.at(TT.PUNCT, '}')) {
        variants.push(this.expect(TT.IDENT).value);
        this.optPunct(',');
      }
      this.expectPunct('}');
      return { enum: variants };
    }
    // The first realization-layout dimension is deliberately a small, closed
    // grammar: `layout: layout { aos, soa }`. It is an enum at the value level,
    // but the IR retains the layout marker so a backend must choose an actual
    // representation instead of treating it as an arbitrary enum.
    if (t.type === TT.IDENT && t.value === 'layout') {
      this.eat();
      this.expectPunct('{');
      const variants = [];
      while (!this.at(TT.PUNCT, '}')) {
        variants.push(this.expect(TT.IDENT).value);
        this.optPunct(',');
      }
      this.expectPunct('}');
      return { layout: variants };
    }
    throw new ParseError(`Parser: expected dim type at ${t.pos}`);
  }

  parseBounds() {
    this.expectPunct('[');
    const lo = this.parseExpr();
    this.expectPunct(',');
    const hi = this.parseExpr();
    this.expectPunct(']');
    return { lo, hi };
  }

  parseConstraint() {
    this.expectKw('constraint');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const body = [];
    while (!this.at(TT.PUNCT, '}')) {
      body.push(this.parseExpr());
    }
    this.expectPunct('}');
    return { kind: 'Constraint', name, body };
  }

  // profile phone { energy_bound: real = 0.0000001, agreement_bound_km: real<km> = 0.01 }
  parseProfile() {
    this.expectKw('profile');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const fields = [];
    while (!this.at(TT.PUNCT, '}')) {
      const fname = this.expect(TT.IDENT).value;
      this.expectPunct(':');
      const type = this.parseTypeRef();
      this.expectPunct('=');
      const expr = this.parseExpr();
      fields.push({ name: fname, type, expr });
      this.optPunct(',');
    }
    this.expectPunct('}');
    return { kind: 'Profile', name, fields };
  }

  parseEigenstate() {
    this.expectKw('eigenstate');
    this.expectPunct('{');
    let space = null;
    let profile = null;
    const subjectTo = [];
    const objectives = [];
    let mode = 'pareto';
    let limit = null;
    let evidence = 'full';
    let costName = null;
    let strategyName = null;
    let strategyCount = null;
    let strategyBudget = null;

    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'space') {
        this.eat();
        space = this.expect(TT.IDENT).value;
      } else if (t.type === TT.KEYWORD && t.value === 'profile') {
        this.eat();
        profile = this.expect(TT.IDENT).value;
      } else if (t.type === TT.KEYWORD && t.value === 'subject') {
        this.eat();
        this.expectKw('to');
        this.expectPunct('[');
        while (!this.at(TT.PUNCT, ']')) {
          subjectTo.push(this.expect(TT.IDENT).value);
          this.optPunct(',');
        }
        this.expectPunct(']');
      } else if (t.type === TT.KEYWORD && (t.value === 'minimize' || t.value === 'maximize')) {
        const dir = this.eat().value;
        const expr = this.parseExpr();
        // Optional objective name: minimize <expr> as <name>
        let name = null;
        if (this.at(TT.KEYWORD, 'as')) {
          this.eat();
          name = this.expect(TT.IDENT).value;
        }
        objectives.push({ dir, expr, name });
      } else if (t.type === TT.KEYWORD && t.value === 'mode') {
        this.eat();
        mode = this.expectAnyKw().value;
      } else if (t.type === TT.KEYWORD && t.value === 'limit') {
        this.eat();
        limit = this.parseExpr();
      } else if (t.type === TT.KEYWORD && t.value === 'strategy') {
        // `strategy grid` (default, exhaustive over the enumerated grid),
        // `strategy subsample <k>` (k distinct points, seeded), or
        // `strategy certify <tolerance> [budget]` (branch and bound over
        // interval enclosures; the optional budget caps the number of boxes).
        this.eat();
        strategyName = this.expect(TT.IDENT).value;
        if (this.at(TT.NUMBER) || this.at(TT.PUNCT, '-')) strategyCount = this.parseExpr();
        if (this.at(TT.NUMBER)) strategyBudget = this.parseExpr();
      } else if (t.type === TT.KEYWORD && t.value === 'cost') {
        this.eat();
        costName = this.expect(TT.IDENT).value;
      } else if (t.type === TT.KEYWORD && t.value === 'evidence') {
        this.eat();
        evidence = this.expectAnyKw().value;
      } else {
        throw new ParseError(`Parser: unexpected keyword in eigenstate '${t.value}' at ${t.pos}`);
      }
    }
    this.expectPunct('}');
    // `objective` (first) is retained for backward compatibility with
    // single-objective consumers; `objectives` is the full list.
    return {
      kind: 'Eigenstate', space, profile, subjectTo,
      objective: objectives[0] || null, objectives,
      mode, limit, evidence, costName,
      strategyName, strategyCount, strategyBudget,
    };
  }

  // `cost <name> { unit: "<what it counts>" calibration: "<none|measured|...>"
  //                 measured_on: "<machine/toolchain>" method: "<how>"
  //                 samples: <int> uncertainty: <number> }`
  //
  // A cost model is a *declared* claim about what an objective counts. ESIR
  // records it with the objective so a reader can tell a counted iteration
  // from a measured second (ESIR v0.2 C-3). It has no executable effect.
  // The four measurement fields (ARCHITECTURE-v1 §8 I5) are the price of a
  // calibration claim: `calibration` other than `"none"` must declare where
  // (`measured_on`), how (`method`), on how many samples (`samples`) and
  // with what `uncertainty` the model was measured — the checker refuses a
  // measured claim without them (ES0408), and refuses the metadata beside
  // `"none"`. Fields appear on the node only when written, so an
  // uncalibrated model's AST (and therefore its lineage digest) is unchanged.
  parseCost() {
    this.expectKw('cost');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    let unit = 'uncalibrated';
    let calibration = 'none';
    const extra = {};
    while (!this.at(TT.PUNCT, '}')) {
      const field = this.expect(TT.IDENT).value;
      this.expectPunct(':');
      if (field === 'samples' || field === 'uncertainty') {
        const value = Number(this.expect(TT.NUMBER).value);
        extra[field] = value;
      } else if (field === 'unit' || field === 'calibration' || field === 'measured_on' || field === 'method') {
        const value = this.expect(TT.STRING).value;
        if (field === 'unit') unit = value;
        else if (field === 'calibration') calibration = value;
        else extra[field] = value;
      } else {
        throw new ParseError(`Parser: unknown cost-model field '${field}' at ${this.cur().pos}`);
      }
      this.optPunct(',');
    }
    this.expectPunct('}');
    const decl = { kind: 'Cost', name, unit, calibration };
    if (extra.measured_on !== undefined) decl.measuredOn = extra.measured_on;
    if (extra.method !== undefined) decl.method = extra.method;
    if (extra.samples !== undefined) decl.samples = extra.samples;
    if (extra.uncertainty !== undefined) decl.uncertainty = extra.uncertainty;
    return decl;
  }

  // ---- contract / service ----
  // `contract adder for add { requires x >= 0.0, ensures result >= x }`
  //
  // A contract is only enforceable if it knows *which function* it constrains:
  // without a target it was a paragraph nothing could check. `for <fn>` names
  // the function, and the clauses are typed against that function's parameters
  // (and `result` for `ensures`), so a clause is a checked boolean rather than
  // an opaque expression. A contract with no `for` still parses, so the refusal
  // can name the fix instead of failing in the grammar.
  parseContract() {
    this.expectKw('contract');
    const name = this.expect(TT.IDENT).value;
    let params = [];
    if (this.at(TT.PUNCT, '(')) {
      this.eat(); // consume '(' — parseParams stops at ')'
      params = this.parseParams();
      this.expectPunct(')');
    }
    let forFn = null;
    const nx = this.cur();
    if ((nx.type === TT.KEYWORD || nx.type === TT.IDENT) && nx.value === 'for') {
      this.eat();
      forFn = this.expect(TT.IDENT).value;
    }
    this.expectPunct('{');
    let requires = null;
    let ensures = null;
    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'requires') {
        this.eat();
        requires = this.parseExpr();
        this.optPunct(',');
      } else if (t.type === TT.KEYWORD && t.value === 'ensures') {
        this.eat();
        ensures = this.parseExpr();
        this.optPunct(',');
      } else {
        throw new ParseError(`Parser: expected requires/ensures in contract '${name}' at ${t.pos}`);
      }
    }
    this.expectPunct('}');
    return { kind: 'Contract', name, params, forFn, requires, ensures };
  }

  parseService() {
    this.expectKw('service');
    const name = this.expect(TT.IDENT).value;
    // `service db requires [net] { ... }`: capabilities a caller must hold
    // before any method of this service is callable.
    const capabilities = this.parseRequires();
    this.expectPunct('{');
    const methods = [];
    while (!this.at(TT.PUNCT, '}')) {
      methods.push(this.parseServiceMethod());
    }
    this.expectPunct('}');
    return { kind: 'Service', name, capabilities, methods };
  }

  // ---- capability requirements -------------------------------------------------
  /**
   * `requires net` or `requires [net, disk]`, optionally present.
   *
   * Used by `service` (what a caller must hold) and by `fn`/`task` (what the
   * body holds: an explicit list *narrows* the program's authority rather than
   * adding to it).
   */
  /**
   * `! {a, b}` — the declared effect set of a function body.
   *
   * A list of effect names from the closed vocabulary (src/effects.mjs), or the
   * empty set `! {}`. The names are *not* interpreted here: an unknown name is
   * a checker diagnostic (ES0802), not a parse error, so the message can list
   * the vocabulary the author was choosing from.
   */
  parseEffectDecl() {
    if (!this.at(TT.PUNCT, '!')) return null;
    this.eat(); // '!'
    this.expectPunct('{');
    const effects = [];
    while (!this.at(TT.PUNCT, '}')) {
      // Nine of the ten effect names are keywords (`print`, `race`, `par`, …),
      // so this is a *word*, not an identifier: the vocabulary decides, not the
      // lexer's keyword table (an unknown word is ES0802, listing the ten).
      const t = this.cur();
      if (t.type !== TT.IDENT && t.type !== TT.KEYWORD) {
        this.fail(`expected an effect name, got ${t.type} '${t.value}'`, t);
      }
      effects.push(this.eat().value);
      // `optPunct` returns nothing, so the separator must be tested directly.
      if (!this.at(TT.PUNCT, ',')) break;
      this.eat();
    }
    this.expectPunct('}');
    return effects;
  }

  parseRequires() {
    // `requires` is a keyword in the lexer (contracts use it), so it arrives as
    // KEYWORD, not IDENT. Absent returns null, which is *not* the same as an
    // empty list: `fn f` inherits the program's authority, while
    // `fn f requires []` explicitly holds none.
    const t = this.cur();
    if (!((t.type === TT.IDENT || t.type === TT.KEYWORD) && t.value === 'requires')) return null;
    this.eat();
    const names = [];
    if (this.at(TT.PUNCT, '[')) {
      this.eat();
      while (!this.at(TT.PUNCT, ']')) {
        names.push(this.expect(TT.IDENT).value);
        // `optPunct` returns nothing, so the separator must be tested directly.
        if (!this.at(TT.PUNCT, ',')) break;
        this.eat();
      }
      this.expectPunct(']');
    } else {
      names.push(this.expect(TT.IDENT).value);
    }
    return names;
  }

  parseServiceMethod() {
    // methods may be declared with or without the `fn` keyword
    if (this.at(TT.KEYWORD, 'fn')) this.eat();
    const name = this.expect(TT.IDENT).value;
    let params = [];
    if (this.at(TT.PUNCT, '(')) {
      this.eat(); // consume '('
      params = this.parseParams();
      this.expectPunct(')');
    }
    let ret = 'void';
    if (this.at(TT.PUNCT, '->')) {
      this.eat();
      ret = this.parseTypeRef();
    }
    this.expectPunct('{');
    const body = this.parseBlock();
    this.expectPunct('}');
    return { name, params, ret, body };
  }

  parseTypeRef() {
    const t = this.cur();
    // Fixed-size array type: [elem; N]. The size is a literal, not an
    // expression: an array whose length is decided at run time would need a
    // different value model (and a heap allocation on every constructor), and
    // neither engine has one.
    if (t.type === TT.PUNCT && t.value === '[') {
      this.eat();
      const elem = this.parseTypeRef();
      this.expectPunct(';');
      const sizeTok = this.expect(TT.NUMBER);
      this.expectPunct(']');
      return { array: { elem, size: sizeTok.value, line: sizeTok.line } };
    }
    if (t.type === TT.KEYWORD && (t.value === 'real' || t.value === 'int' || t.value === 'bool')) {
      this.eat();
      // Optional dimensional annotation: real<km>, real<km^3/s^2>, int<...>.
      // Only meaningful in type position, where '<' cannot be a comparison.
      if (t.value !== 'bool' && this.at(TT.PUNCT, '<')) {
        this.eat();
        let unit = '';
        while (!this.at(TT.PUNCT, '>') && !this.at(TT.EOF)) {
          unit += this.eat().value;
        }
        this.expectPunct('>');
        return { base: t.value, unit };
      }
      return t.value;
    }
    if (t.type === TT.IDENT) {
      this.eat();
      return t.value;
    }
    this.fail('expected a type', t);
  }

  // ---- records ( §5 state abstraction, minimal form ) ----
  // record OrbitState { x: real<km>, vx: real<km/s> }
  parseRecord() {
    this.expectKw('record');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const fields = [];
    while (!this.at(TT.PUNCT, '}')) {
      const fname = this.expect(TT.IDENT).value;
      this.expectPunct(':');
      const type = this.parseTypeRef();
      fields.push({ name: fname, type });
      this.optPunct(',');
    }
    this.expectPunct('}');
    this.recordNames.add(name);
    return { kind: 'Record', name, fields };
  }

  // ---- 2501-grade declarations ----
  //
  // `quantity` names ONE dimension and the unit its values are written in:
  //
  //   quantity velocity {
  //       dimension speed: km/s
  //       escape = 11.2 km/s          // checked constant, usable by name
  //   }
  //
  // The dimension payload is a *unit spelling*, not an expression: the
  // dimension of a value is always stated by naming a unit of it (there is no
  // "L T^-1" syntax that could be printed back to a reader), and a unit
  // spelling is exactly what `real<km/s>` already accepts. Anything the unit
  // table does not know is refused by the checker, not silently zeroed.
  parseQuantity() {
    this.expectKw('quantity');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const dims = [];
    const facts = [];
    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'dimension') {
        this.eat();
        const dname = this.expect(TT.IDENT).value;
        this.expectPunct(':');
        const spelling = this.parseUnitSpelling(`quantity '${name}' dimension '${dname}'`);
        this.optSemi();
        dims.push({ name: dname, unit: spelling.unit, line: spelling.line });
      } else {
        facts.push(this.parseFact());
      }
    }
    this.expectPunct('}');
    return { kind: 'Quantity', name, dims, facts };
  }

  /**
   * A unit spelling in declaration position: `km`, `km/s`, `km^3/s^2`,
   * `m*s^-1`. Read with the same shape a literal's unit suffix has, so the
   * two cannot drift.
   */
  parseUnitSpelling(what) {
    const first = this.cur();
    if (first.type !== TT.IDENT) this.fail(`${what}: expected a unit name, e.g. 'km/s'`, first);
    let unit = this.eat().value;
    while (this.at(TT.PUNCT, '^')) {
      this.eat();
      unit += `^${this.expect(TT.NUMBER).value}`;
    }
    while (this.at(TT.PUNCT, '/') || this.at(TT.PUNCT, '*')) {
      const op = this.cur().value;
      this.eat();
      const next = this.cur();
      if (next.type !== TT.IDENT) this.fail(`${what}: expected a unit name after '${op}'`, next);
      unit += op + this.eat().value;
      while (this.at(TT.PUNCT, '^')) {
        this.eat();
        unit += `^${this.expect(TT.NUMBER).value}`;
      }
    }
    return { unit, line: first.line };
  }

  parseFact() {
    const line = this.cur().line;
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('=');
    const expr = this.parseExpr();
    // A trailing unit is accepted only when it is a *known* unit on the same
    // line; otherwise the next fact's name would be swallowed as a unit.
    let unit = null;
    if (this.at(TT.IDENT) && KNOWN_UNITS.has(this.cur().value) && this.cur().line === line) {
      unit = this.eat().value;
    }
    this.optSemi();
    return { name, expr, unit, line };
  }

  // `law conservation { invariant { cfg.mass * cfg.dv <= mu_earth } }`
  //
  // A law is a *named predicate*. The enforceable form is one both engines can
  // evaluate on a configuration — `invariant { <bool over cfg> }` — because
  // that is the only form whose truth value an engine can actually compute.
  // Two other shapes are parsed so they can be refused with an accurate reason
  // instead of a parse error:
  //
  //   * `invariant over (s, s2) { <bool over two states> }` — a two-state
  //     invariant is a statement about a stepper, and nothing in this
  //     repository evaluates or proves one;
  //   * `name = <expr> tolerance <t>` — the original "equation" form, which
  //     recorded an intent and evaluated nothing.
  parseLaw() {
    this.expectKw('law');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    let invariant = null;
    let over = null;
    let target = null;
    let form = null;
    let tolerance = null;
    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'invariant') {
        this.eat();
        // `over` is deliberately *not* a reserved word: reserving it would
        // break every program that uses it as an identifier, and the law body
        // is the only place it means anything.
        const ov = this.cur();
        if ((ov.type === TT.KEYWORD || ov.type === TT.IDENT) && ov.value === 'over') {
          this.eat();
          if (this.at(TT.PUNCT, '(')) {
            this.eat();
            const names = [];
            while (!this.at(TT.PUNCT, ')')) {
              names.push(this.expect(TT.IDENT).value);
              this.optPunct(',');
            }
            this.expectPunct(')');
            over = { kind: 'pair', names };
          } else {
            over = { kind: 'target', name: this.expect(TT.IDENT).value };
          }
        }
        if (this.at(TT.PUNCT, '{')) {
          this.eat();
          invariant = this.parseExpr();
          this.expectPunct('}');
        } else {
          invariant = this.parseExpr();
        }
      } else if (t.type === TT.KEYWORD && t.value === 'tolerance') {
        this.eat();
        tolerance = this.parseExpr();
      } else if (target === null) {
        target = this.expect(TT.IDENT).value;
        this.expectPunct('=');
        form = this.parseExpr();
      } else {
        throw new ParseError(`Parser: unexpected token in law at ${t.pos}`);
      }
    }
    this.expectPunct('}');
    // `body` is the constraint-shaped view of the invariant: a law with an
    // invariant *is* a named bucket of boolean expressions, which is exactly
    // what a constraint is. The engines register it under its own name, so the
    // search machinery needs no new path — and the IR can still say the
    // predicate came from a law (see src/esir.mjs).
    return {
      kind: 'Law', name, invariant, over, target, form, tolerance,
      body: invariant ? [invariant] : [],
    };
  }

  parseStore() {
    this.expectKw('store');
    const name = this.expect(TT.IDENT).value;
    let chained = true;
    // optional `chained` modifier before the body
    if (this.at(TT.KEYWORD, 'chained')) {
      this.eat();
      chained = true;
      if (this.at(TT.PUNCT, '(')) {
        this.eat();
        chained = this.parseExpr();
        this.expectPunct(')');
      }
    }
    this.expectPunct('{');
    const records = [];
    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'record') {
        this.eat();
        const rname = this.expect(TT.IDENT).value;
        this.expectPunct('=');
        const rexpr = this.parseExpr();
        records.push({ name: rname, expr: rexpr });
        this.optSemi();
      } else {
        throw new ParseError(`Parser: unexpected token in store at ${t.pos}`);
      }
    }
    this.expectPunct('}');
    return { kind: 'Store', name, chained, records };
  }

  parseCapability() {
    this.expectKw('capability');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const grants = [];
    while (!this.at(TT.PUNCT, '}')) {
      grants.push(this.parseGrant());
    }
    this.expectPunct('}');
    return { kind: 'Capability', name, grants };
  }

  parseGrant() {
    const name = this.expect(TT.IDENT).value;
    let arg = null;
    if (this.at(TT.PUNCT, '(')) {
      this.eat();
      arg = this.parseExpr();
      this.expectPunct(')');
    }
    return { name, arg };
  }

  parseScope() {
    this.expectKw('scope');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('{');
    const capabilities = [];
    const body = [];
    while (!this.at(TT.PUNCT, '}')) {
      const t = this.cur();
      if (t.type === TT.KEYWORD && t.value === 'capability') {
        this.eat();
        capabilities.push(this.expect(TT.IDENT).value);
      } else {
        body.push(this.parseStmt());
      }
    }
    this.expectPunct('}');
    return { kind: 'Scope', name, capabilities, body };
  }

  parseBudget() {
    this.expectKw('budget');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('=');
    const limit = this.parseExpr();
    this.optSemi();
    return { kind: 'Budget', name, limit };
  }

  // ---- functions / tasks ----
  parseFn(isTask) {
    const kw = this.eat(); // fn or task
    const line = kw.line;
    const name = this.expect(TT.IDENT).value;
    let params = [];
    if (this.at(TT.PUNCT, '(')) {
      this.eat(); // consume '('
      params = this.parseParams();
      this.expectPunct(')');
    }
    // `requires [a, b]` is accepted on either side of the return arrow, because
    // both read naturally: `fn f(x: int) requires [net] -> int` and
    // `fn f(x: int) -> int requires [net]`.
    const before = this.parseRequires();
    let ret = null;
    if (this.at(TT.PUNCT, '->')) {
      this.eat();
      ret = this.parseTypeRef();
    }
    const after = this.parseRequires();
    const capabilities = before === null && after === null
      ? null
      : [...(before || []), ...(after || [])];
    // `! {print, replay}` declares the effects the body may perform
    // (docs/SYNTAX-v0.2.md §4.14, ESIR-v0.2 §1.38). It comes last, after the
    // return type and any `requires` list, so reading the signature left to
    // right gives name, arguments, result, authority, effects — the same order
    // `f : A → B ! ℰ` reads. Absent is `null` (inferred, unchecked); `! {}` is
    // the empty set, which is a claim the checker verifies.
    const effects = this.parseEffectDecl();
    this.expectPunct('{');
    const body = this.parseBlock();
    this.expectPunct('}');
    return { kind: isTask ? 'Task' : 'Fn', name, params, ret, capabilities, effects, body, line };
  }

  parseParams() {
    const params = [];
    while (!this.at(TT.PUNCT, ')')) {
      const name = this.expect(TT.IDENT).value;
      this.expectPunct(':');
      const type = this.parseTypeRef();
      params.push({ name, type });
      this.optPunct(',');
    }
    return params;
  }

  // ---- blocks & statements ----
  parseBlock() {
    const stmts = [];
    while (!this.at(TT.PUNCT, '}') && !this.at(TT.EOF)) {
      stmts.push(this.parseStmt());
    }
    return stmts;
  }

  parseStmt() {
    const start = this.cur();
    const stmt = this.parseStmtBody();
    if (stmt && stmt.line === undefined && start) stmt.line = start.line;
    return stmt;
  }

  parseStmtBody() {
    const t = this.cur();
    if (t.type === TT.KEYWORD) {
      switch (t.value) {
        case 'let': return this.parseLet();
        case 'if': return this.parseIf();
        case 'for': return this.parseFor();
        case 'while': return this.parseWhile();
        case 'return': {
          this.eat();
          const expr = this.at(TT.PUNCT, ';') ? null : this.parseExpr();
          this.optSemi();
          return { kind: 'Return', expr };
        }
        case 'race': return this.parseConcurrency('race');
        case 'par': return this.parseConcurrency('par');
        case 'provide': return this.parseProvide();
        case 'admit': return this.parseAdmit();
        case 'refuse': return this.parseRefuse();
        case 'observe': return this.parseObserve();
        case 'fit': return this.parseFit();
        case 'replay': return this.parseReplay();
        case 'eigenstate': return this.parseEigenstateStmt();
        case 'print': {
          this.eat();
          const expr = this.parseExpr();
          this.optSemi();
          return { kind: 'PrintStmt', expr };
        }
        case 'space': return this.parseSpace();
        case 'constraint': return this.parseConstraint();
        case 'contract': return this.parseContract();
        case 'service': return this.parseService();
        default:
          this.fail(`unexpected keyword '${t.value}'`, t);
      }
    }
    // Assignment through a path: Ident ( '.' IDENT | '[' expr ']' )* '=' expr.
    // A path of no steps is a plain rebinding (`x = e`); one index step is
    // element assignment; a field step or a longer path writes into the storage
    // the path names (`r.f = e`, `cs[i].f = e`, `m[i][j] = e`). The path form is
    // tried first and backtracked when no `=` follows it, so a bare `r.f` or
    // `m[i]` on its own line is still an expression statement.
    if (t.type === TT.IDENT) {
      const target = this.parseAssignPath();
      if (target) {
        const expr = this.parseExpr();
        this.optSemi();
        if (target.steps.length === 0) return { kind: 'Assign', name: target.name, expr };
        return { kind: 'PathAssign', name: target.name, steps: target.steps, expr };
      }
    }
    const expr = this.parseExpr();
    this.optSemi();
    return { kind: 'ExprStmt', expr };
  }

  /**
   * Parse `Ident ( '.' IDENT | '[' expr ']' )* '='` and consume the `=`.
   *
   * Returns null and restores the position when the statement is not an
   * assignment, so the caller falls through to an expression statement. The
   * index expressions are parsed by the ordinary expression parser: `a[i]` in a
   * statement position is the same shape as `a[i]` in a value position, which
   * is why the old token scan for the matching `]` is gone.
   */
  parseAssignPath() {
    const save = this.pos;
    const head = this.peek(0);
    if (!head || head.type !== TT.IDENT) return null;
    const name = head.value;
    this.eat();
    const steps = [];
    for (;;) {
      const tok = this.peek(0);
      if (!tok || tok.type !== TT.PUNCT) break;
      if (tok.value === '[') {
        this.eat();
        const index = this.parseExpr();
        const close = this.peek(0);
        if (!close || close.type !== TT.PUNCT || close.value !== ']') {
          this.pos = save;
          return null;
        }
        this.eat();
        steps.push({ k: 'index', expr: index });
        continue;
      }
      if (tok.value === '.') {
        this.eat();
        const field = this.peek(0);
        if (!field || field.type !== TT.IDENT) {
          this.pos = save;
          return null;
        }
        this.eat();
        steps.push({ k: 'field', name: field.value });
        continue;
      }
      break;
    }
    const eq = this.peek(0);
    if (!eq || eq.type !== TT.PUNCT || eq.value !== '=') {
      this.pos = save;
      return null;
    }
    this.eat(); // '='
    return { name, steps };
  }

  parseLet() {
    this.expectKw('let');
    const name = this.expect(TT.IDENT).value;
    // Optional annotation: let x: real<km> = expr
    let annotation = null;
    if (this.at(TT.PUNCT, ':')) {
      this.eat();
      annotation = this.parseTypeRef();
    }
    this.expectPunct('=');
    const expr = this.parseExpr();
    this.optSemi();
    return { kind: 'Let', name, expr, annotation };
  }

  parseIf() {
    this.expectKw('if');
    if (this.at(TT.PUNCT, '(')) this.eat();
    const test = this.parseExpr();
    if (this.at(TT.PUNCT, ')')) this.eat();
    this.expectPunct('{');
    const then = this.parseBlock();
    this.expectPunct('}');
    let else_ = null;
    if (this.at(TT.KEYWORD, 'else')) {
      this.eat();
      this.expectPunct('{');
      else_ = this.parseBlock();
      this.expectPunct('}');
    }
    return { kind: 'If', test, then, else_ };
  }

  parseFor() {
    this.expectKw('for');
    const name = this.expect(TT.IDENT).value;
    this.expect(TT.KEYWORD, 'in');
    let iter;
    const lo = this.parseExpr();
    if (this.at(TT.PUNCT, '..')) {
      // range form: lo..hi
      this.eat();
      const hi = this.parseExpr();
      iter = { kind: 'Range', lo, hi };
    } else {
      iter = lo;
    }
    this.expectPunct('{');
    const body = this.parseBlock();
    this.expectPunct('}');
    return { kind: 'For', name, iter, body };
  }

  parseWhile() {
    this.expectKw('while');
    if (this.at(TT.PUNCT, '(')) this.eat();
    const test = this.parseExpr();
    if (this.at(TT.PUNCT, ')')) this.eat();
    this.expectPunct('{');
    const body = this.parseBlock();
    this.expectPunct('}');
    return { kind: 'While', test, body };
  }

  parseConcurrency(kind) {
    this.eat(); // race / par
    this.expectPunct('{');
    const branches = [];
    while (!this.at(TT.PUNCT, '}')) {
      branches.push(this.parseExpr());
    }
    this.expectPunct('}');
    return { kind, branches };
  }

  parseProvide() {
    this.expectKw('provide');
    const name = this.expect(TT.IDENT).value;
    this.optSemi();
    return { kind: 'Provide', name };
  }

  parseAdmit() {
    const start = this.expectKw('admit');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('=');
    const expr = this.parseExpr();
    // A unit suffix belongs to *this* statement: `admit g = 9.81 m`
    // (`unitSuffixAfter` states the rule and why it exists).
    const unit = this.unitSuffixAfter(start.pos);
    this.optSemi();
    return { kind: 'Admit', name, expr, unit };
  }

  parseRefuse() {
    this.expectKw('refuse');
    const name = this.expect(TT.IDENT).value;
    this.expectPunct('=');
    const expr = this.parseExpr();
    let reason = null;
    if (this.at(TT.IDENT)) reason = this.eat().value;
    this.optSemi();
    return { kind: 'Refuse', name, expr, reason };
  }

  parseObserve() {
    const start = this.expectKw('observe');
    const id = this.expect(TT.IDENT).value;
    this.expectPunct(':');
    const pairs = [];
    while (!this.at(TT.PUNCT, ';') && !this.at(TT.EOF)) {
      const name = this.expect(TT.IDENT).value;
      this.expectPunct('=');
      const value = this.parseExpr();
      // The same rule `parseAdmit` needed: a pair's unit ends the *statement*, so
      // an identifier on the next line starts a new statement rather than being
      // read as `... = 1 b` (docs/ESIR-v0.2.md §1.37).
      const unit = this.unitSuffixAfter(start.pos);
      pairs.push({ name, value, unit });
      if (this.at(TT.PUNCT, ',')) this.eat();
      else break;
    }
    this.optSemi();
    return { kind: 'Observe', id, pairs };
  }

  parseFit() {
    this.expectKw('fit');
    const target = this.expect(TT.IDENT).value;
    this.expectKw('from');
    const inputs = [];
    while (!this.at(TT.PUNCT, ';') && !this.at(TT.EOF)) {
      inputs.push(this.expect(TT.IDENT).value);
      if (this.at(TT.PUNCT, ',')) this.eat();
      else break;
    }
    this.optSemi();
    return { kind: 'Fit', target, inputs };
  }

  parseReplay() {
    this.expectKw('replay');
    const store = this.expect(TT.IDENT).value;
    this.optSemi();
    return { kind: 'Replay', store };
  }

  /**
   * `replay <store>` as an *expression*: the chain head, as an int.
   *
   * The statement form throws its value away, which left the store with no
   * observable result at all — so no test could tell the two engines' chains
   * apart, and the feature stayed `registered` for exactly that reason. As an
   * expression it can be printed, compared and stored in a variable.
   */
  parseReplayExpr() {
    this.expectKw('replay');
    const store = this.expect(TT.IDENT).value;
    return { kind: 'Replay', store, asExpr: true };
  }

  parseEigenstateStmt() {
    return this.parseEigenstate();
  }

  optSemi() {
    if (this.at(TT.PUNCT, ';')) this.eat();
  }

  optPunct(op) {
    if (this.at(TT.PUNCT, op)) this.eat();
  }

  // ---- expressions (precedence climbing) ----
  parseExpr() { return this.parseOr(); }

  parseOr() {
    let left = this.parseAnd();
    while (this.at(TT.PUNCT, '||')) {
      this.eat();
      left = { kind: 'Binary', op: '||', left, right: this.parseAnd() };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseEq();
    while (this.at(TT.PUNCT, '&&')) {
      this.eat();
      left = { kind: 'Binary', op: '&&', left, right: this.parseEq() };
    }
    return left;
  }

  parseEq() {
    let left = this.parseRel();
    while (this.at(TT.PUNCT, '==') || this.at(TT.PUNCT, '!=')) {
      const op = this.eat().value;
      left = { kind: 'Binary', op, left, right: this.parseRel() };
    }
    return left;
  }

  parseRel() {
    let left = this.parseAdd();
    while (this.at(TT.PUNCT, '<') || this.at(TT.PUNCT, '>') ||
           this.at(TT.PUNCT, '<=') || this.at(TT.PUNCT, '>=')) {
      const op = this.eat().value;
      left = { kind: 'Binary', op, left, right: this.parseAdd() };
    }
    return left;
  }

  parseAdd() {
    let left = this.parseMul();
    while (this.at(TT.PUNCT, '+') || this.at(TT.PUNCT, '-')) {
      const op = this.eat().value;
      left = { kind: 'Binary', op, left, right: this.parseMul() };
    }
    return left;
  }

  parseMul() {
    let left = this.parseUnary();
    while (this.at(TT.PUNCT, '*') || this.at(TT.PUNCT, '/') || this.at(TT.PUNCT, '%')) {
      const op = this.eat().value;
      left = { kind: 'Binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  parseUnary() {
    if (this.at(TT.PUNCT, '-') || this.at(TT.PUNCT, '!')) {
      const op = this.eat().value;
      return { kind: 'Unary', op, operand: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let expr = this.parsePrimary();
    while (true) {
      if (this.at(TT.PUNCT, '.')) {
        this.eat();
        expr = { kind: 'Field', object: expr, field: this.expect(TT.IDENT).value };
      } else if (this.at(TT.PUNCT, '[')) {
        this.eat();
        const index = this.parseExpr();
        this.expectPunct(']');
        expr = { kind: 'Index', object: expr, index };
      } else if (this.at(TT.PUNCT, '(')) {
        this.eat();
        const args = this.parseArgs();
        this.expectPunct(')');
        expr = { kind: 'Call', callee: expr, args };
      } else {
        break;
      }
    }
    return expr;
  }

  parseArgs() {
    const args = [];
    while (!this.at(TT.PUNCT, ')')) {
      args.push(this.parseExpr());
      this.optPunct(',');
    }
    return args;
  }

  parsePrimary() {
    const line = this.cur() ? this.cur().line : null;
    const expr = this.parsePrimaryBody();
    if (expr && expr.line === undefined && line !== null) expr.line = line;
    return expr;
  }

  parsePrimaryBody() {
    const t = this.cur();
    // `replay <store>` is also an expression: its value is the chain head as an
    // int (docs/SYNTAX-v0.2.md §4.10). The statement form stays, so an existing
    // `replay log` on its own line keeps its meaning.
    if (t.type === TT.KEYWORD && t.value === 'replay') return this.parseReplayExpr();
    if (t.type === TT.NUMBER) {
      this.eat();
      // Keep the spelling: `1.0` and `1e21` are real by how they are
      // written, even though their numeric value is an integer. The checker
      // otherwise typed them `int`, so `1.0 * 1e21` emitted `1i64 * 1e+21f64`
      // (a rustc error) and `-0.0` lost its sign on the way to `i64`.
      // A literal may name its own unit: `5 min`, `9800 km`, `0.5 km/s`.
      // Only a *known* unit name is consumed, so this cannot swallow an
      // identifier by accident (`x` is not a unit), and the unit is a plain
      // name with an optional exponent chain that the checker resolves.
      let unit = null;
      const sameLine = (tokPos) => this.src.slice(t.pos, tokPos).indexOf(String.fromCharCode(10)) === -1;
      if (this.at(TT.IDENT) && KNOWN_UNITS.has(this.cur().value) && sameLine(this.cur().pos)) {
        unit = this.eat().value;
        // `km^3`, `km^3/s^2`: exponents and further factors are part of the
        // unit, and they are read the same way a declared `real<km^3/s^2>` is.
        while (this.at(TT.PUNCT, '^')) {
          this.eat();
          const exp = this.expect(TT.NUMBER).value;
          unit += `^${exp}`;
        }
        while (this.at(TT.PUNCT, '/') || this.at(TT.PUNCT, '*')) {
          const op = this.cur().value;
          const save = this.pos;
          this.eat();
          if (this.at(TT.IDENT) && KNOWN_UNITS.has(this.cur().value) && sameLine(this.cur().pos)) {
            unit += op + this.eat().value;
            while (this.at(TT.PUNCT, '^')) { this.eat(); unit += `^${this.expect(TT.NUMBER).value}`; }
          } else {
            // Not a unit continuation (`5 km / 2`): rewind so the operator is
            // parsed as arithmetic. Without the rewind the `/` is swallowed and
            // the `2` becomes a statement of its own — a silent loss of an
            // operation, which is worse than any error message.
            this.pos = save;
            break;
          }
        }
      }
      return { kind: 'Number', value: Number(t.value), isReal: /[.eE]/.test(t.value), unit };
    }
    if (t.type === TT.STRING) {
      this.eat();
      return { kind: 'String', value: t.value };
    }
    if (t.type === TT.KEYWORD && t.value === 'true') {
      this.eat();
      return { kind: 'Bool', value: true };
    }
    if (t.type === TT.KEYWORD && t.value === 'false') {
      this.eat();
      return { kind: 'Bool', value: false };
    }
    // `profile` is a keyword (declaration head) but a value root in
    // expressions: profile.<field> inside constraints/objectives.
    if (t.type === TT.KEYWORD && t.value === 'profile') {
      this.eat();
      return { kind: 'Ident', name: 'profile' };
    }
    if (t.type === TT.PUNCT && t.value === '(') {
      this.eat();
      const expr = this.parseExpr();
      this.expectPunct(')');
      return expr;
    }
    if (t.type === TT.PUNCT && t.value === '[') {
      this.eat();
      const elements = [];
      while (!this.at(TT.PUNCT, ']') && !this.at(TT.EOF)) {
        elements.push(this.parseExpr());
        this.noValueFollows();
        if (!this.at(TT.PUNCT, ']')) this.expectPunct(',');
      }
      this.expectPunct(']');
      return { kind: 'ArrayLit', elements };
    }
    if (t.type === TT.IDENT) {
      // Record literal: KnownRecordName { field: expr, ... }
      if (this.recordNames.has(t.value) && /[A-Z]/.test(t.value[0]) &&
          this.peek(1).type === TT.PUNCT && this.peek(1).value === '{') {
        const name = this.eat().value;
        this.eat(); // '{'
        const fields = [];
        while (!this.at(TT.PUNCT, '}')) {
          const fname = this.expect(TT.IDENT).value;
          this.expectPunct(':');
          const expr = this.parseExpr();
          this.noValueFollows();
          fields.push({ name: fname, expr });
          this.optPunct(',');
        }
        this.expectPunct('}');
        return { kind: 'RecordLit', name, fields };
      }
      this.eat();
      return { kind: 'Ident', name: t.value };
    }
    this.fail(`unexpected token ${t.type} '${t.value}'`, t);
  }

  expectEOF() {
    if (!this.at(TT.EOF)) {
      this.fail(`trailing input '${this.cur().value}'`, this.cur());
    }
  }
}
