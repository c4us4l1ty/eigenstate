// Seeded program generator for differential testing.
//
// Extracted from tests/differential.test.mjs so a failing seed can be
// reproduced directly:
//
//   node -e "import('./tests/generator.mjs').then(m => console.log(m.generate(6).src))"
//
// Shapes: arith, control, records, strings, recursion, dims, units, memo,
// search, strategy, enum_search, effects, refused, arrays, store, and the
// aggregate shapes (`arrays_records`, `arrays_strings`, `arrays_nested`,
// `copies`) that arrived with array slice 2: an array whose element is not a
// scalar, and a record or string copied and then reused. Those four are the
// boundaries the native backend used to fail to *build*, not to compute.

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// `replay`/`store` left this list with the persistence slice: both engines keep
// the chain now, so a store program is compared for *agreement* (shape
// 'store'), not for an asymmetric refusal.
// `admit` left this list on 2026-12-31 (docs/ESIR-v0.2.md §1.35): both native
// backends emit it now, so an `admit` program is compared for *agreement* (shape
// 'admission') instead of for a refusal. `service` left it the same way in
// §1.39 and became shape 'service' — it is the reason this list is the right
// place for a construct to *leave* from: the refusal shape is what proves a
// construct is refused by name, and its absence is what proves it is not.
// What remains here is the set of statements no backend lowers yet — `observe`
// and `fit`.
export const EFFECT_VARIANTS = ['observe', 'fit', 'all'];

export const SHAPES = [
  'arith', 'control', 'records', 'strings', 'recursion', 'dims', 'units', 'memo',
  'search', 'strategy', 'enum_search', 'effects', 'refused', 'arrays', 'store',
  // Certified searches whose constraint reads a profile, divides, or runs out of
  // budget before finding a point (docs/ESIR-v0.2.md §1.46–§1.50).
  'certify_profile_constraint',
  // Array slice 2 (aggregate element types and value semantics). The seed->shape
  // mapping is `seed % SHAPES.length`, so appending shapes re-maps seeds; each
  // generated program names the shape it actually produced, and `--fuzz` moves
  // past the re-mapping.
  // The truth shape (docs/ESIR-v0.2.md §1.58): a random linear program whose
  // optimum the generator computes itself, by vertex enumeration, so the seed
  // carries an independent answer and not just two engines to compare. It is the
  // only shape here whose oracle is not another implementation.
  'certify_truth',
  'arrays_records', 'arrays_strings', 'arrays_nested', 'copies',
  // Path assignment: writes into a field of an element, into a nested array, and
  // through a callee's copy of an array of records.
  'path_writes',
  // The container surface: printing arrays (one text contract across the three
  // engines), `len` (folded for arrays, bytes for strings), and `for x in xs`.
  'array_surface',
  // The record text form: a record printed with its fields spelled out of
  // declaration order, a record inside a record, an array of records, and a
  // record whose field is a nested array — the recursion, under seed control.
  'aggregate_text',
  // The journal primitives, lowered (docs/ESIR-v0.2.md §1.35): a program that
  // admits, refuses, and rebinds what it admitted. Both engines must print the
  // same numbers, which is what moved `admit` out of the refusal shapes.
  'admission',
  // `race`/`par`, lowered (docs/ESIR-v0.2.md §1.36). The seed decides which
  // branches print and which succeed, so the shape compares the ordering rule
  // itself: a scan that stops in the wrong place prints the wrong program.
  'concurrency',
  // A scope body, lowered (docs/ESIR-v0.2.md §1.40). The generated program has
  // two bodies (one granted, one not), a gated service called from the granted
  // one, an `admit` and a `while` with a `let` inside it, and a `main` that runs
  // after both — source order, the grant, the journal and the loop counter are
  // the four things a printer can get wrong.
  'scope',
  // A layout dimension, lowered in both backends (docs/ESIR-v0.2.md §1.41). The
  // seed decides the layout dimension's position — first, last, or between two
  // counters — because that is what a decoder gets wrong: the position fixes the
  // stride the forward decoder must use, and the backward decoder has to agree
  // with it configuration for configuration, not just on the first one.
  'layout',
  // A *constrained* `certify` search (docs/ESIR-v0.2.md §1.43). The seed picks
  // the space (one or two real dimensions), the constraint form — a half-plane,
  // a product, a difference, a square — and the tolerance, because each form
  // exercises a different narrowing rule: the half-plane is bisection, the
  // product and the square are inverse passes, and the square is the one whose
  // rule is not its own hull. What the shape compares is the whole record,
  // counters included, so a narrowed box in one engine and not the other is a
  // failing seed rather than a plausible-looking certificate.
  'certify_constrained',
  // Services, lowered (docs/ESIR-v0.2.md §1.39). The generated program uses the
  // two calls a printer can get wrong: a method of one service calling a method
  // of another, and a method calling a *sibling* by bare name (which the
  // interpreter resolves through the method's own environment first). This
  // shape is what found the sibling case: the emitter wrote `get(k)` and rustc
  // reported `cannot find function 'get'`.
  'service',
];

/** Generate one program from a seed. */
export function generate(seed) {
  const rnd = mulberry32(seed);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const shape = SHAPES[seed % SHAPES.length];

  switch (shape) {
    case 'arith': return generateArith(rnd, pick, int, seed);
    case 'control': return generateControl(rnd, pick, int, seed);
    case 'records': return generateRecords(rnd, pick, int, seed);
    case 'strings': return generateStrings(rnd, pick, seed);
    case 'recursion': return generateRecursion(rnd, pick, int, seed);
    case 'dims': return generateDims(rnd, pick, int, seed);
    case 'units': return generateUnits(rnd, pick, int, seed);
    case 'memo': return generateMemo(rnd, pick, int, seed);
    case 'strategy': return generateStrategy(rnd, pick, int, seed);
    case 'certify_constrained': return generateCertifyConstrained(rnd, pick, int, seed);
    case 'certify_profile_constraint': return generateCertifyProfileConstraint(rnd, pick, int, seed);
    case 'certify_truth': return generateCertifyTruth(rnd, pick, int, seed);
    case 'enum_search': return generateEnumSearch(rnd, pick, int, seed);
    case 'effects': return generateEffects(rnd, pick, int, seed);
    case 'refused': return generateRefused(rnd, pick, int, seed);
    case 'arrays': return generateArrays(rnd, pick, int, seed);
    case 'arrays_records': return generateArrayRecords(rnd, pick, int, seed);
    case 'arrays_strings': return generateArrayStrings(rnd, pick, int, seed);
    case 'arrays_nested': return generateArrayNested(rnd, pick, int, seed);
    case 'copies': return generateCopies(rnd, pick, int, seed);
    case 'path_writes': return generatePathWrites(rnd, pick, int, seed);
    case 'array_surface': return generateArraySurface(rnd, pick, int, seed);
    case 'aggregate_text': return generateAggregateText(rnd, pick, int, seed);
    case 'store': return generateStore(rnd, pick, int, seed);
    case 'admission': return generateAdmission(rnd, pick, int, seed);
    case 'concurrency': return generateConcurrency(rnd, pick, int, seed);
    case 'service': return generateService(rnd, pick, int, seed);
    case 'scope': return generateScope(rnd, pick, int, seed);
    case 'layout': return generateLayout(rnd, pick, int, seed);
    default: return generateSearch(rnd, pick, int, seed);
  }
}

const header = (seed, shape) => `// generated by tests/differential.test.mjs seed=${seed} shape=${shape}\n`;

// Fixed arrays: a literal, a dynamic element write, and reads through a
// computed index. Every index here is in range, so the shape exercises the
// value path (not the bounds path, which `arrays.test.mjs` pins separately) —
// the two engines must print the same digits for the same sequence of writes.
function generateArrays(rnd, pick, int, seed) {
  const n = int(2, 5);
  const num = () => `${int(0, 9)}.${int(0, 9)}`;
  const values = Array.from({ length: n }, num);
  const k = int(0, n - 1);
  const delta = num();
  const other = `(k + ${int(1, n - 1)}) % ${n}`;
  return {
    shape: 'arrays',
    expect: null,
    src: `${header(seed, 'arrays')}fn sum(a: [real; ${n}]) -> real {
    let s: real = 0.0
    let i: int = 0
    while i < ${n} {
        s = s + a[i]
        i = i + 1
    }
    return s
}

fn main {
    let a: [real; ${n}] = [${values.join(', ')}]
    let k: int = ${k}
    a[k] = a[${other}] + ${delta}
    print sum(a)
    print a[k]
    print a[${other}]
}
`,
  };
}

// An array whose elements are records: the element type the checker used to
// refuse by name. The interesting part is not the arithmetic, it is that every
// engine copies the record at the same three boundaries (bind, call, return) and
// that a whole-record element write is a value write, not a reference one.
function generateArrayRecords(rnd, pick, int, seed) {
  const n = int(2, 4);
  const cells = Array.from({ length: n }, (_, i) => `Cell { v: ${int(1, 9)}.${int(0, 9)}, hits: ${i * int(1, 3)} }`);
  const k = int(0, n - 1);
  const total = `fn total(cs: [Cell; ${n}]) -> real {
    let s: real = 0.0
    let i: int = 0
    while i < ${n} {
        s = s + cs[i].v
        i = i + 1
    }
    return s
}`;
  return {
    shape: 'arrays_records',
    expect: null,
    src: `${header(seed, 'arrays_records')}record Cell { v: real, hits: int }

${total}

fn main {
    let cs: [Cell; ${n}] = [${cells.join(', ')}]
    let copy: [Cell; ${n}] = cs
    copy[${k}] = Cell { v: 42.5, hits: 99 }
    cs[${k}] = Cell { v: cs[0].v + 0.25, hits: cs[${n - 1}].hits }
    print total(cs)
    print total(copy)
    print cs[${k}].v
    print copy[${k}].v
}
`,
  };
}

// String elements: `[string; N]` was refused with the same reason as records. A
// string is immutable in this language, so the only thing to agree on is which
// value each slot holds after a copy and a write.
function generateArrayStrings(rnd, pick, int, seed) {
  const n = int(2, 4);
  const words = ['"alpha"', '"beta"', '"gamma"', '"delta"', '"epsilon"'];
  const elems = Array.from({ length: n }, (_, i) => words[(seed + i) % words.length]);
  const k = int(1, n - 1);
  return {
    shape: 'arrays_strings',
    expect: null,
    src: `${header(seed, 'arrays_strings')}fn first(xs: [string; ${n}]) -> string {
    return xs[0]
}

fn main {
    let s: [string; ${n}] = [${elems.join(', ')}]
    let t: [string; ${n}] = s
    t[${k}] = "written"
    s[0] = first(t)
    print s[0]
    print s[${k}]
    print t[${k}]
    print first(s)
}
`,
  };
}

// Nested arrays: the element is itself an array, so a copy is a copy of the
// whole container and an element write replaces a row.
function generateArrayNested(rnd, pick, int, seed) {
  const rows = int(2, 3);
  const cols = int(2, 3);
  const grid = Array.from({ length: rows }, () =>
    `[${Array.from({ length: cols }, () => String(int(1, 9))).join(', ')}]`);
  const r = int(0, rows - 1);
  const c = int(0, cols - 1);
  return {
    shape: 'arrays_nested',
    expect: null,
    src: `${header(seed, 'arrays_nested')}fn trace(g: [[int; ${cols}]; ${rows}]) -> int {
    let s: int = 0
    let i: int = 0
    while i < ${rows} {
        s = s + g[i][0]
        i = i + 1
    }
    return s
}

fn main {
    let g: [[int; ${cols}]; ${rows}] = [${grid.join(', ')}]
    let h: [[int; ${cols}]; ${rows}] = g
    h[${r}] = [${Array.from({ length: cols }, () => String(int(10, 19))).join(', ')}]
    print g[${r}][${c}]
    print h[${r}][${c}]
    print trace(g)
    print trace(h)
}
`,
  };
}

// Records and strings copied into a second binding and then both used. This is
// the shape that did not compile natively at all before array slice 2: a read of
// a non-`Copy` place moves it in Rust, while an Eigenstate value stays usable.
function generateCopies(rnd, pick, int, seed) {
  const x = int(1, 9);
  const y = int(1, 9);
  const k = int(1, 5);
  return {
    shape: 'copies',
    expect: null,
    src: `${header(seed, 'copies')}record Point { x: real, y: real }

fn shift(p: Point, d: real) -> Point {
    return Point { x: p.x + d, y: p.y }
}

fn main {
    let a: Point = Point { x: ${x}.0, y: ${y}.5 }
    let b: Point = a
    let text: string = "seed ${seed}"
    let echo: string = text
    print a.x
    print b.y
    print shift(b, ${k}.0).x
    print a.x
    print text
    print echo
    print shift(a, 0.5).y
}
`,
  };
}

function generateArraySurface(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = int(1, 9);
  const c = int(1, 9);
  // Values chosen so a formatter has to work: an exact small real, a fraction that
  // does not round-trip in decimal, and a negative.
  return {
    shape: 'array_surface',
    expect: null,
    src: `${header(seed, 'array_surface')}record Sample { q: int, r: real }

fn main {
    let xs: [int; 3] = [${a}, ${b}, ${c}]
    let rs: [real; 3] = [${a}.5, 1.0 / 3.0, -${b}.25]
    let bs: [bool; 2] = [true, false]
    print xs
    print rs
    print bs
    print len(xs)
    print len("seed ${seed}")
    let sum: int = 0
    for v in xs {
        sum = sum + v
        print v
    }
    print sum
    let table: [[int; 2]; 2] = [[${a}, ${b}], [${c}, 1]]
    for row in table { print row }
    let ss: [Sample; 2] = [Sample { q: ${a}, r: 1.5 }, Sample { q: ${b}, r: 2.5 }]
    for smp in ss { smp.q = smp.q + 1 print smp.q }
    print ss[0].q
}
`,
  };
}

// The record text form. The fields a literal can spell are permuted per seed, so
// a program whose output depended on the *literal's* order (instead of the type's
// declaration order) would disagree between engines — or, worse, between seeds —
// rather than agreeing by luck.
function generateAggregateText(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = int(1, 9);
  const c = int(1, 9);
  const n = int(2, 4);
  // The nested array's length is `n` and its literal has exactly `n` elements: a
  // literal one element short is refused (ES0306), which would make this shape
  // test the checker instead of the printer.
  const cells = Array.from({ length: n }, (_, i) => (i === 0 ? 'q' : `${int(1, 9)}`));
  // Every field of `Row`, in the order a permuted literal will spell them. The
  // values are chosen so the text is not uniform: an int, a real that is not a
  // whole number, a string with a space, a nested record and a nested array.
  const fields = [
    'q: q',
    'r: r',
    'tag: tag',
    `leaf: Leaf { w: r * 2.0, ok: q > ${b} }`,
    `cells: [${cells.join(', ')}]`,
  ];
  for (let i = fields.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [fields[i], fields[j]] = [fields[j], fields[i]];
  }
  return {
    shape: 'aggregate_text',
    expect: null,
    src: `${header(seed, 'aggregate_text')}record Leaf { ok: bool, w: real }
record Row { q: int, r: real, tag: string, leaf: Leaf, cells: [int; ${n}] }

fn row(q: int, r: real, tag: string) -> Row {
    return Row { ${fields.join(', ')} }
}

fn main {
    let first: Row = row(${a}, ${b}.5, "row ${seed}")
    print first
    let many: [Row; 2] = [first, row(${c}, -0.0 - ${a}.75, "")]
    print many
    for x in many { print x.leaf }
    let grid: [[Row; 2]; 2] = [[first, row(${b}, ${a}.125, "")], [many[1], many[0]]]
    print grid
    print grid[1][0].cells
    let leaf: Leaf = Leaf { ok: false, w: 1.0 / 3.0 }
    print leaf
}
`,
  };
}

function generatePathWrites(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = int(1, 9);
  const c = int(1, 9);
  const k = int(1, 9);
  const n = int(1, 9);
  return {
    shape: 'path_writes',
    expect: null,
    src: `${header(seed, 'path_writes')}record Cell { q: int, r: real }

fn bump(cs: [Cell; 3], i: int) -> int {
    cs[i].q = cs[i].q + ${k}
    return cs[i].q
}

fn main {
    let cs: [Cell; 3] = [Cell { q: ${a}, r: ${a}.5 }, Cell { q: ${b}, r: ${b}.5 }, Cell { q: ${c}, r: ${c}.5 }]
    let copy: [Cell; 3] = cs
    copy[0].q = 100
    cs[1].q = cs[0].q + ${k}
    cs[2].r = cs[2].r + 0.25
    let m: [[int; 2]; 2] = [[${a}, ${b}], [${c}, ${n}]]
    m[1][1] = m[1][0] + ${k}
    print cs[0].q
    print copy[0].q
    print cs[1].q
    print cs[2].r
    print bump(cs, 2)
    print cs[2].q
    print m[1][1]
    print m[1][0]
}
`,
  };
}

function generateArith(rnd, pick, int, seed) {
  // '%' is integer-only in Eigenstate (a real remainder is refused), so it
  // appears only in the explicit integer expression below.
  const op = () => pick(['+', '-', '*', '/']);
  const atoms = [
    () => String(int(-9, 9)),
    () => `${int(0, 9)}.${int(0, 9)}`,
    () => `${int(1, 4)}.0`,
    () => `(${int(1, 9)} + ${int(1, 9)})`,
  ];
  const expr = () => {
    const depth = int(0, 2);
    let e = atoms[int(0, atoms.length - 1)]();
    for (let i = 0; i < depth; i++) {
      const o = op();
      const rhs = atoms[int(0, atoms.length - 1)]();
      // never divide or mod by a bare literal zero: refused by the checker
      if ((o === '/' || o === '%') && /^0+$/.test(rhs)) continue;
      e = `(${e} ${o} ${rhs})`;
    }
    return e;
  };
  const mod = `(${int(1, 20)} % ${int(1, 7)})`;
  const body = [expr(), expr(), expr(), mod].map((e) => `print ${e}`).join('\n    ');
  const cmp = `print (${expr()}) < (${expr()})`;
  return {
    shape: 'arith',
    src: `${header(seed, 'arith')}fn main {
    ${body}
    ${cmp}
}
`,
  };
}

function generateControl(rnd, pick, int, seed) {
  const n = int(1, 6);
  const style = pick(['for', 'while', 'if']);
  let body;
  if (style === 'for') {
    body = `let s = 0
    for i in 0..${n} { s = s + i * ${int(1, 3)} }
    print s`;
  } else if (style === 'while') {
    body = `let s = 0
    let i = 0
    while i < ${n} { s = s + i i = i + 1 }
    print s`;
  } else {
    body = `if ${n} > ${int(0, 3)} { print ${n} * ${int(1, 4)} } else { print ${int(0, 9)} }`;
  }
  return {
    shape: 'control',
    src: `${header(seed, 'control')}fn main {
    ${body}
}
`,
  };
}

function generateRecords(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = `${int(0, 4)}.${int(1, 9)}`;
  const use = pick(['sum', 'scale', 'compare']);
  const tail = {
    sum: `print v.a + ${int(1, 5)}`,
    scale: `print v.b * 2.0`,
    compare: `print v.a > ${int(0, 9)}`,
  }[use];
  return {
    shape: 'records',
    src: `${header(seed, 'records')}record Pair { a: int b: real }

fn make(a: int, b: real) -> Pair {
    return Pair { a: a, b: b }
}

fn main {
    let v = make(${a}, ${b})
    print v.a
    print v.b
    ${tail}
}
`,
  };
}

function generateStrings(rnd, pick, seed) {
  const s = pick(['hello', 'a b', 'tab\\there', 'quote\\"inside', 'nb\\u{00e9}']);
  const n = seed % 7;
  return {
    shape: 'strings',
    src: `${header(seed, 'strings')}fn label() -> string {
    return "${s}"
}

fn main {
    print label()
    print "count"
    print ${n}
}
`,
  };
}

function generateRecursion(rnd, pick, int, seed) {
  const n = int(1, 9);
  const kind = pick(['fact', 'fib', 'gcd']);
  const src = kind === 'fact'
    ? `fn fact(n: int) -> int {
    if n <= 1 { return 1 }
    return n * fact(n - 1)
}
fn main { print fact(${n}) }`
    : kind === 'fib'
      ? `fn fib(n: int) -> int {
    if n < 2 { return n }
    return fib(n - 1) + fib(n - 2)
}
fn main { print fib(${n}) }`
      : `fn gcd(a: int, b: int) -> int {
    if b == 0 { return a }
    return gcd(b, a % b)
}
fn main { print gcd(${int(4, 60)}, ${int(4, 60)}) }`;
  return { shape: 'recursion', src: `${header(seed, 'recursion')}${src}\n` };
}

function generateDims(rnd, pick, int, seed) {
  const a = `${int(1, 9)}.0`;
  const b = `${int(2, 9)}.0`;
  const variant = pick(['speed', 'sum', 'area', 'compare', 'sqrt_len']);
  // Units live in types (`real<km>`) and, since unit conversion landed, may also
  // suffix a literal (`5 min`). The `units` shape below exercises the
  // conversions themselves; here the dimension is stated in the signature and
  // the checker enforces it through the body.
  const src = {
    speed: `fn speed(d: real<km>, t: real<s>) -> real<km/s> { return d / t }
fn main { print speed(${a}, ${b}) print speed(${b}, ${a}) }`,
    sum: `fn add(a: real<km>, b: real<km>) -> real<km> { return a + b }
fn main { print add(${a}, ${b}) }`,
    area: `fn area(a: real<km>, b: real<km>) -> real<km^2> { return a * b }
fn main { print area(${a}, ${b}) }`,
    compare: `fn cmp(a: real<km>, b: real<km>) -> bool { return a > b }
fn main { print cmp(${a}, ${b}) print cmp(${b}, ${a}) }`,
    sqrt_len: `fn side(area: real<km^2>) -> real<km> { return sqrt(area) }
fn main { print side(${a}) }`,
  }[variant];
  return {
    shape: 'dims',
    src: `${header(seed, `dims: ${variant}`)}${src}\n`,
  };
}

/**
 * Unit conversion (SYNTAX-v0.2 §3.1). Every variant converts across a real
 * boundary — km/m, min/s, a compound km/min -> m/s — so the two engines have to
 * agree on the *multiplied* value, not just on a value both read from the same
 * annotation. Both directions appear because `x * 1000` and `x * 0.001` round
 * differently from each other, and a conversion is one multiplication in the
 * IR, so any disagreement is a disagreement about that multiplication.
 */
function generateUnits(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = int(2, 9);
  // No search variant here on purpose: a search's evidence is compared as JSON
  // by the harness, and that comparison is its own shape (`search`, `strategy`).
  // Unit conversions inside a constraint are covered by tests/units.test.mjs,
  // which compares both engines on a unit-typed search directly.
  const variant = pick(['to_m', 'to_km', 'minutes', 'compound', 'literal_suffix', 'record_field']);
  const src = {
    to_m: `fn conv(a: real<km>) -> real<m> { return a }\nfn main { print conv(${a}.0) print conv(${a}.5) }`,
    to_km: `fn conv(a: real<m>) -> real<km> { return a }\nfn main { print conv(${a}00.0) print conv(${a}.5) }`,
    minutes: `fn secs(t: real<min>) -> real<s> { return t }\nfn main { print secs(${a}.0) print secs(${a}.25) }`,
    compound: `fn pace(d: real<km>, t: real<min>) -> real<m/s> { return d / t }\nfn main { print pace(${a}.0, ${b}.0) }`,
    literal_suffix: `fn main {\n  let x: real<m> = ${a} km\n  let y: real<km> = ${b}00 m\n  let t: real<s> = ${a} min\n  print x\n  print y\n  print t\n}`,
    record_field: `record Leg { length: real<km>, duration: real<s> }\nfn main {\n  let l = Leg { length: ${a}00 m, duration: ${b} min }\n  print l.length\n  print l.duration\n}`,
  }[variant];
  return {
    shape: 'units',
    src: `${header(seed, `units: ${variant}`)}${src}\n`,
  };
}

/**
 * `@derive Memo` chains. Both engines must agree on the values *and* on the
 * per-function hit/miss record: memoization is an optimisation whose evidence
 * is part of the contract (docs/SYNTAX-v0.2.md §4.1), so a hit-count
 * difference is a defect even when every printed number matches.
 */
function generateMemo(rnd, pick, int, seed) {
  const depth = int(1, 3);
  const calls = int(2, 5);
  const ks = [];
  let prev = null;
  let fns = '';
  for (let i = 1; i <= depth; i++) {
    const k = int(1, 4);
    ks.push(k);
    const body = prev ? `${prev}(x) * ${k}` : `x * ${k}`;
    fns += `@derive Memo\nfn m${i}(x: int) -> int { return ${body} }\n\n`;
    prev = `m${i}`;
  }
  const args = Array.from({ length: calls }, () => int(0, 5));
  const prints = args.map((a) => `print ${prev}(${a})`).join('\n    ');
  return {
    shape: 'memo',
    src: `${header(seed, 'memo')}${fns}fn main {
    ${prints}
}
`,
  };
}

/**
 * Explicit search strategies: `grid` (exhaustive over the enumerated space) and
 * `subsample k` (k seeded points). Both engines must choose the *same* k
 * configurations — a shared PRNG and draw order — or the evidence records
 * disagree about which points were examined.
 */
function generateStrategy(rnd, pick, int, seed) {
  const lo = int(-4, 2);
  const hi = lo + int(2, 8);
  const k = int(1, 12);
  const name = pick(['grid', 'subsample', 'subsample']);
  const clause = name === 'grid' ? 'strategy grid' : `strategy subsample ${k}`;
  const mode = pick(['one', 'all']);
  const limit = mode === 'all' ? '\n    limit 3' : '';
  return {
    shape: 'strategy',
    src: `${header(seed, `strategy: ${name}`)}space s {
  n: int in [${lo}, ${hi}]
}
constraint c { cfg.n >= ${lo + 1} }
eigenstate {
    space s
    subject to [c]
    ${clause}
    minimize cfg.n * 1.0 as n
    mode ${mode}${limit}
}
fn main {
    print "s"
}
`,
  };
}

/**
 * A constrained certified search: the shape docs/ESIR-v0.2.md §1.43 is about.
 *
 * Kept small on purpose (a loose tolerance and a declared box budget), because
 * the differential runner builds and runs three engines per seed; what matters
 * is that the *narrowing* is what the seed varies, not that the search is large.
 */
function generateCertifyConstrained(rnd, pick, int, seed) {
  const two = int(0, 1) === 1;
  const form = pick(['sum', 'prod', 'diff', 'square']);
  const tol = pick(['0.001', '0.01']);
  const space = two
    ? `space s {\n  x: real in [0.0, 1.0]\n  y: real in [0.0, 1.0]\n}`
    : `space s {\n  x: real in [0.25, 1.0]\n}`;
  const constraint = two
    ? {
      sum: 'cfg.x + cfg.y >= 1.1',
      prod: 'cfg.x * cfg.y >= 0.05',
      diff: 'cfg.x - cfg.y >= 0.3',
      square: 'cfg.x * cfg.x >= 0.5',
    }[form]
    : {
      sum: 'cfg.x >= 0.5',
      prod: 'cfg.x * cfg.x >= 0.5',
      diff: 'cfg.x >= 0.4',
      square: 'cfg.x * cfg.x >= 0.25',
    }[form];
  const objective = two
    ? '(cfg.x - 0.9) * (cfg.x - 0.9) + (cfg.y - 0.2) * (cfg.y - 0.2)'
    : 'abs(cfg.x - 0.6)';
  return {
    shape: 'certify_constrained',
    src: `${header(seed, `certify_constrained: ${form}`)}${space}
constraint c { ${constraint} }
eigenstate {
    space s
    subject to [c]
    minimize ${objective} as err
    strategy certify ${tol} 400
    mode one
}
fn main {
    print "c"
}
`,
  };
}

/**
 * A certified search whose constraint is written in terms of a profile, or as a
 * quotient, or under a budget too small to close — the three shapes §1.46–§1.50
 * added (docs/ESIR-v0.2.md). The record carries a `narrowing` list, so a backend
 * that folded the profile differently, or enumerated the wrong constraint as
 * invertible, differs here before any number is compared.
 */
function generateCertifyProfileConstraint(rnd, pick, int, seed) {
  const variant = pick(['profile', 'quotient', 'squeezed', 'foldable_and_not']);
  const alpha = pick(['0.5', '0.25', '0.75']);
  const space = 'space s {\n  x: real in [0.0, 1.0]\n  y: real in [0.0, 1.0]\n}';
  const body = {
    profile: `profile p {\n  alpha: real = ${alpha}\n}\n${space}\nconstraint c {\n  profile.alpha * (cfg.x + cfg.y) >= 0.6\n}`,
    quotient: `${space}\nconstraint c {\n  cfg.x / (cfg.y + 1.0) <= 0.5\n}`,
    squeezed: `${space}\nconstraint c {\n  cfg.x + cfg.y >= 0.6 && cfg.x + cfg.y <= 0.65\n}`,
    foldable_and_not: `profile p {\n  alpha: real = ${alpha}\n}\n${space}\nconstraint c {\n  profile.alpha * cfg.x >= 0.3\n}\nconstraint d {\n  sin(cfg.y) >= 0.0\n}`,
  }[variant];
  const profileClause = variant === 'profile' || variant === 'foldable_and_not' ? ' profile p' : '';
  const subject = variant === 'foldable_and_not' ? '[c, d]' : '[c]';
  const budget = variant === 'squeezed' ? ' 1' : ' 400';
  return {
    shape: 'certify_profile_constraint',
    src: `${header(seed, `certify_profile_constraint: ${variant}`)}${body}\neigenstate {\n    space s${profileClause}\n    subject to ${subject}\n    minimize (cfg.x - 0.7) * (cfg.x - 0.7) + (cfg.y - 0.4) * (cfg.y - 0.4) as err\n    strategy certify 0.01${budget}\n    mode one\n}\nfn main {\n    print "c"\n}\n`,
  };
}

/**
 * A random linear program whose optimum the *generator* can compute.
 *
 * Every other shape in this file describes two implementations to compare. This
 * one describes an answer: a box cut by one or two half-planes, a random linear
 * objective, and a direction, whose optimum is found by enumerating the polygon's
 * vertices — a linear objective over a compact convex set attains it at a vertex,
 * and the enumeration is computed from the coefficients, not from the search.
 * docs/ESIR-v0.2.md §1.58 is why: a certificate can agree with a second engine
 * and be wrong (§1.55), so at least one shape has to carry what is true.
 */
function polygonVertices(lo, hi, halfPlanes) {
  const lines = [];
  for (let d = 0; d < 2; d += 1) {
    for (const v of [lo[d], hi[d]]) lines.push({ a: d === 0 ? [1, 0] : [0, 1], b: v });
  }
  for (const hp of halfPlanes) lines.push(hp);
  const inside = (x) => {
    for (let d = 0; d < 2; d += 1) if (x[d] < lo[d] - 1e-9 || x[d] > hi[d] + 1e-9) return false;
    for (const hp of halfPlanes) {
      const v = hp.a[0] * x[0] + hp.a[1] * x[1];
      if (hp.le ? v > hp.b + 1e-9 : v < hp.b - 1e-9) return false;
    }
    return true;
  };
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const det = lines[i].a[0] * lines[j].a[1] - lines[i].a[1] * lines[j].a[0];
      if (Math.abs(det) < 1e-12) continue;
      const x = [
        (lines[i].b * lines[j].a[1] - lines[j].b * lines[i].a[1]) / det,
        (lines[i].a[0] * lines[j].b - lines[j].a[0] * lines[i].b) / det,
      ];
      if (inside(x)) out.push(x);
    }
  }
  return out;
}

function generateCertifyTruth(rnd, pick, int, seed) {
  const snap = (x) => Math.round(x * 20) / 20;
  const fmt = (x) => (Number.isInteger(x) ? `${x}.0` : String(x));
  for (;;) {
    const lo = [snap(rnd() * 0.4 - 0.2), snap(rnd() * 0.4 - 0.2)];
    const hi = [lo[0] + snap(0.4 + rnd()), lo[1] + snap(0.4 + rnd())];
    const halfPlanes = [];
    for (let i = 0; i < 1 + Math.floor(rnd() * 2); i += 1) {
      const a = [snap(rnd() * 4 - 2), snap(rnd() * 4 - 2)];
      if (a[0] === 0 && a[1] === 0) continue;
      const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
      const base = a[0] * mid[0] + a[1] * mid[1];
      const le = rnd() < 0.5;
      halfPlanes.push({ a, b: snap(base + (le ? 1 : -1) * rnd() * 0.3), le });
    }
    const cost = [snap(rnd() * 4 - 2), snap(rnd() * 4 - 2)];
    if (cost[0] === 0 && cost[1] === 0) continue;
    const vertices = polygonVertices(lo, hi, halfPlanes);
    if (vertices.length === 0) continue;
    const direction = rnd() < 0.5 ? 'maximize' : 'minimize';
    const sign = direction === 'maximize' ? -1 : 1;
    const optimum = sign * vertices
      .map((x) => sign * (cost[0] * x[0] + cost[1] * x[1]))
      .reduce((m, v) => Math.min(m, v), Infinity);
    const terms = [];
    if (cost[0] !== 0) terms.push(`${fmt(cost[0])} * cfg.a`);
    if (cost[1] !== 0) terms.push(`${fmt(cost[1])} * cfg.b`);
    const declarations = halfPlanes.map((hp, i) => {
      const parts = [];
      if (hp.a[0] !== 0) parts.push(`${fmt(hp.a[0])} * cfg.a`);
      if (hp.a[1] !== 0) parts.push(`${fmt(hp.a[1])} * cfg.b`);
      return `constraint c${i} {\n  ${parts.join(' + ')} ${hp.le ? '<=' : '>='} ${fmt(hp.b)}\n}`;
    });
    const names = halfPlanes.map((_, i) => `c${i}`).join(', ');
    return {
      shape: 'certify_truth',
      tolerance: 0.001,
      oracle: { optimum, direction },
      src: `${header(seed, 'certify_truth')}space s {\n  a: real in [${fmt(lo[0])}, ${fmt(hi[0])}]\n  b: real in [${fmt(lo[1])}, ${fmt(hi[1])}]\n}\n${declarations.join('\n')}\neigenstate {\n    space s${names ? `\n    subject to [${names}]` : ''}\n    ${direction} ${terms.join(' + ')} as score\n    strategy certify 0.001\n    mode one\n}\nfn main {\n    print "t"\n}\n`,
    };
  }
}

/**
 * Enum design-space dimensions: `kind: enum { a, b }` with a constraint that
 * names a variant as a literal (`cfg.kind != slow`). The orbital example's
 * `solver` dimension is this shape, and it was previously only exercised by
 * that one program.
 */
function generateEnumSearch(rnd, pick, int, seed) {
  const variants = ['fast', 'slow', 'exact'].slice(0, int(2, 3));
  const rejected = pick(variants);
  const lo = int(1, 3);
  const hi = lo + int(1, 3);
  return {
    shape: 'enum_search',
    src: `${header(seed, 'enum_search')}space s {
  kind: enum { ${variants.join(', ')} }
  n: int in [${lo}, ${hi}]
}
constraint c { cfg.kind != ${rejected} }
eigenstate {
    space s
    subject to [c]
    minimize cfg.n * 1.0 as n
    mode all
    limit 4
}
fn main {
    print "e"
}
`,
  };
}

/**
 * Interpreter-only constructs: `admit`, `observe`, `fit`, `replay` (and the
 * `store` a replay needs). The contract these cases encode is an *asymmetry*,
 * not an equality: the interpreter executes them, and the native backend must
 * refuse to compile the program, naming every construct it cannot lower. A
 * refusal that stops naming the construct — or a compiler that silently
 * accepts one — is the defect (the H0b `admit`-as-a-comment bug).
 */
/**
 * A store: records seeded from literals of each encodable kind, then the chain
 * head printed. Both engines must print the same integer and (with --store)
 * write the same file, so this shape is compared like any other program.
 */
function generateStore(rnd, pick, int, seed) {
  const a = int(1, 99);
  const b = int(0, 1) === 1;
  const label = pick(['"boot"', '"idle"', '"warm"']);
  return {
    shape: 'store',
    expect: null,
    src: `${header(seed, 'store')}store log chained {
    record first = ${a}
    record flag = ${b}
    record label = ${label}
}
fn main {
    print replay log
}
`,
  };
}

function generateEffects(rnd, pick, int, seed) {
  // Variant chosen by seed block (not by rnd) so that consecutive effect seeds
  // cover the variants instead of repeating one at random.
  const use = EFFECT_VARIANTS[Math.floor(seed / SHAPES.length) % EFFECT_VARIANTS.length];
  const stmts = [];
  const constructs = new Set();
  const value = int(1, 9);
  if (use === 'observe' || use === 'all') {
    stmts.push(`observe run1: a = ${value}.5, b = ${int(1, 5)}`, 'print "observed"');
    constructs.add('observe');
  }
  if (use === 'fit' || use === 'all') {
    stmts.push('fit model from a, b', 'print "fitted"');
    constructs.add('fit');
  }

  if (stmts.length === 0) stmts.push('print "nothing"');
  return {
    shape: 'effects',
    constructs: [...constructs],
    src: `${header(seed, `effects: ${use}`)}fn main {
    ${stmts.join('\n    ')}
}
`,
  };
}

/**
 * `admit` and `refuse`, compared for agreement (docs/ESIR-v0.2.md §1.35).
 *
 * The shape exists because the accounting, not only the value, is the claim: an
 * admission binds the name for the rest of the body, a refusal evaluates its
 * expression and binds nothing, and both charge one bit — which both binaries
 * report in the same `{"thermo":...}` document when asked. The differential
 * harness compares stdout, so a program whose admission *bound the wrong value*
 * (the failure mode of a statement that used to be a comment) would print a
 * different number here.
 */
/**
 * A scope body, lowered (docs/ESIR-v0.2.md §1.40).
 *
 * The two bodies are the two authorities a scope can have: one that grants a
 * capability and may therefore call a gated service, and one that grants nothing
 * and may only print. Both run before `main`, in source order, and neither may
 * leak a binding — so the seed decides the numbers, not the shape, and any
 * disagreement about *when* a body runs reorders the output.
 */
/** A space whose storage is searched: `layout: layout { aos, soa }`. */
function generateLayout(rnd, pick, int, seed) {
  const lo = int(-4, 2);
  const hi = lo + int(1, 4);
  const position = pick(['first', 'last', 'middle']);
  const dims = ['n: int in [' + lo + ', ' + hi + ']'];
  if (position === 'middle') dims.push('m: int in [' + lo + ', ' + lo + ' + 1]');
  const layoutDim = 'layout: layout { aos, soa }';
  if (position === 'first') dims.unshift(layoutDim);
  else dims.push(layoutDim);
  const strategy = pick(['grid', 'subsample ' + int(1, 4)]);
  const mode = pick(['one', 'all']);
  const objective = pick(['cfg.n', 'cfg.n * 2', 'cfg.n * cfg.n + 1']);
  return {
    shape: 'layout',
    src: `${header(seed, 'layout')}space grid {
    ${dims.join('\n    ')}
}

constraint not_below { cfg.n >= ${lo + 1} }

eigenstate {
    space grid
    subject to [not_below]
    minimize ${objective} as a
    strategy ${strategy}
    mode ${mode}
}
`,
  };
}

function generateScope(rnd, pick, int, seed) {
  const a = int(2, 9);
  const b = int(2, 9);
  const loops = pick([0, 1, 2]);
  const body = [
    'capability net',
    `admit opening = db.get(${a})`,
    'print opening',
    `let total: int = opening + ${b}`,
    'total = total + 1',
    'print total',
  ];
  if (loops > 0) {
    body.push('let i: int = 0', `while i < ${loops} {`, '    let step: int = i', '    total = total + step', '    print total', '    i = i + 1', '}');
  }
  return {
    shape: 'scope',
    constructs: ['scope'],
    src: `${header(seed, 'scope')}capability net { connect(url) }
service db requires [net] {
    get(k: int) -> int { return k * 2 }
}
scope audited {
    ${body.join('\n    ')}
}
scope plain {
    print "plain"
}
fn main {
    print db.get(${a + b})
}
`,
  };
}

/**
 * A service, lowered (docs/ESIR-v0.2.md §1.39).
 *
 * Two calls, both of which a printer can get wrong in a way that still type
 * checks in the interpreter: a method calling another *service's* method
 * (`other.inc(k)`), and a method calling a *sibling* by bare name (`get(k)`),
 * which the interpreter resolves through the method's own environment before
 * any global. The second is the case this shape was added for: the first
 * emitter wrote `get(k)` into the Rust and rustc answered `cannot find
 * function 'get'` — the divergence was invisible until a generated program used
 * it.
 */
function generateService(rnd, pick, int, seed) {
  const a = int(2, 9);
  const b = int(2, 9);
  const nested = pick([
    `print db.get(${a})`,
    `print db.twice(${a})`,
    `print outer.inc(db.get(${a}))`,
    `print db.twice(outer.inc(${b}))`,
    `print db.get(${a}) + outer.inc(${b})`,
  ]);
  return {
    shape: 'service',
    constructs: ['service'],
    src: `${header(seed, 'service')}service db {
    get(k: int) -> int { return k * 3 }
    twice(k: int) -> int { return get(k) + get(k) }
}
service outer {
    inc(k: int) -> int { return k + ${b} }
}
fn main {
    ${nested}
}
`,
  };
}

function generateAdmission(rnd, pick, int, seed) {
  const a = int(1, 9);
  const b = int(1, 9);
  const stmts = [
    `admit reading = ${a} + ${b}`,
    'print reading',
  ];
  if (rnd() < 0.5) {
    // Rebind what was admitted: the admitted name is an ordinary local.
    stmts.push(`reading = reading * 2`, 'print reading');
  }
  if (rnd() < 0.5) {
    // A refusal of a call keeps the call's effect and binds nothing.
    stmts.push(`refuse discarded = bump(${a})`, 'print reading');
  }
  if (rnd() < 0.5) {
    // An admission inside a loop, charged once per execution.
    stmts.push(
      'let i: int = 0',
      'while i < 2 {',
      '    admit q = i + reading',
      '    print q',
      '    i = i + 1',
      '}',
    );
  }
  return {
    shape: 'admission',
    src: `${header(seed, 'admission')}fn bump(k: int) -> int {
    print k
    return k + 1
}
fn main {
    ${stmts.join('\n    ')}
}
`,
  };
}

/**
 * `race` and `par`, compared for agreement (docs/ESIR-v0.2.md §1.36).
 *
 * Every branch prints its tag, so the seed-to-output map is the ordering rule:
 * a `par` prints all its tags in source order, a `race` prints tags until the
 * first branch that cannot fail. The generator mixes void branches (never a
 * success), `bool` branches (success only on `true`) and value branches (always
 * a success), and puts a `par` inside a loop so the scan is exercised more than
 * once.
 */
function generateConcurrency(rnd, pick, int, seed) {
  const a = int(11, 19);
  const b = int(21, 29);
  const c = int(31, 39);
  const d = int(41, 49);
  const no = `fn no${seed % 7}() -> bool {
    print ${a}
    return false
}
fn yes${seed % 7}() -> bool {
    print ${b}
    return true
}
fn say${seed % 7}(k: int) {
    print k
}
`;
  const tag = seed % 7;
  const branches = pick([
    `race { say${tag}(${c}) no${tag}() yes${tag}() }`,
    `race { no${tag}() say${tag}(${c}) yes${tag}() }`,
    `race { no${tag}() no${tag}() yes${tag}() say${tag}(${d}) }`,
    `par { say${tag}(${c}) no${tag}() say${tag}(${d}) }`,
    `par { no${tag}() yes${tag}() }`,
  ]);
  return {
    shape: 'concurrency',
    src: `${header(seed, 'concurrency')}${no}fn main {
    ${branches}
    par { say${tag}(${a}) say${tag}(${b}) }
    let i: int = 0
    while i < 2 {
        race { no${tag}() yes${tag}() say${tag}(${c}) }
        i = i + 1
    }
    print ${d}
}
`,
  };
}

/** Programs the checker must refuse; both engines must refuse identically. */
function generateRefused(rnd, pick, int, seed) {
  const cases = [
    {
      why: 'dimension mismatch in +',
      // Units live in types, not as value multipliers (`1.0 * km` is not in the
      // grammar), so the mismatch is expressed through a signature.
      src: `fn add(a: real<km>, b: real<s>) -> real<km> { return a + b }\nfn main { print add(1.0, 2.0) }\n`,
      expect: /dimension mismatch/,
    },
    {
      why: 'void print',
      src: `fn v() { }\nfn main { print v() }\n`,
      expect: /void|nothing to print/i,
    },
    {
      why: 'literal % 0',
      src: `fn main { print 5 % 0 }\n`,
      expect: /divisor is zero|modulo by zero/i,
    },
    {
      why: 'main with parameters',
      src: `fn main(x: int) { print x }\n`,
      expect: /main/i,
    },
    {
      why: 'scope block narrowed past what a service requires',
      src: `capability net { io }\nservice db requires [net] { get(k: int) -> int { return k * 2 } }\nscope sandbox { capability io print db.get(2) }\n`,
      expect: /which scope 'sandbox' does not hold/,
    },
    {
      why: 'unknown cost model',
      src: `space s { x: int in [1, 2] }\neigenstate { space s cost nope minimize cfg.x as o mode one }\nfn main { print 1 }\n`,
      expect: /unknown cost model/,
    },
    {
      why: 'two objectives with mode one',
      src: `space s { x: int in [1, 2] }\neigenstate { space s minimize cfg.x as a minimize cfg.x as b mode one }\nfn main { print 1 }\n`,
      expect: /single total order|pareto/,
    },
  ];
  const c = cases[seed % cases.length];
  return { shape: 'refused', why: c.why, expect: c.expect, src: `${header(seed, `refused: ${c.why}`)}${c.src}` };
}

function generateSearch(rnd, pick, int, seed) {
  const lo = int(-8, 4);
  const hi = lo + int(1, 6);
  const nReal = int(0, 2);
  const dims = [`n: int in [${lo}, ${hi}]`];
  for (let i = 0; i < nReal; i++) {
    const a = int(-2, 0);
    const b = a + int(1, 3);
    dims.push(`x${i}: real in [${a}.0, ${b}.5]`);
  }
  const bounds = pick(['boolean', 'count']);
  if (rnd() < 0.5) dims.push('flag: bool');

  const profile = `profile p { cap: int = ${int(0, Math.max(1, hi - lo))} weight: real = 1.5 }`;
  const constraintBody = [];
  if (bounds === 'boolean') constraintBody.push(`cfg.n >= ${lo + 1}`);
  else constraintBody.push(`cfg.n <= ${hi - 1}`);
  if (nReal > 0) constraintBody.push('cfg.x0 >= 0.0');
  if (rnd() < 0.4) constraintBody.push('cfg.n * profile.weight >= 0.0');
  const constraint = `constraint c ${constraintBody.length > 1 ? '{\n  ' + constraintBody.join('\n  ') + '\n}' : '{ ' + constraintBody[0] + ' }'}`;

  const objective = pick(['cfg.n', 'cfg.n * 2', 'cfg.n * cfg.n']);
  const nObjectives = rnd() < 0.25 ? 2 : 1;
  // mode 'one' needs a single total order; two objectives require pareto.
  const mode = nObjectives === 2 ? 'pareto' : pick(['one', 'all']);
  const cost = rnd() < 0.5 ? 'cost m { unit: "count" calibration: "none" }' : '';
  const costRef = cost ? '\n    cost m' : '';
  const objectives = [`minimize ${objective} as a`];
  if (nObjectives === 2) objectives.push(`${pick(['maximize', 'minimize'])} cfg.n + 1.0 as b`);

  const showN = pick(['print "n"', 'print 1.5', 'print 2 * 3']);

  return {
    shape: 'search',
    src: `// generated by tests/differential.test.mjs seed=${seed} shape=search
space s {
  ${dims.join('\n  ')}
}
${profile}
${constraint}
${cost}
eigenstate {
    space s
    profile p
    subject to [c]${costRef}
    ${objectives.join('\n    ')}
    mode ${mode}
    limit 4
    evidence full
}
fn main {
    ${showN}
}
`,
  };
}

