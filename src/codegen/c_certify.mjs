// `certify` in the C backend — branch and bound over interval enclosures.
//
// This is the third emission of one algorithm: `src/certify.mjs` runs it in the
// interpreter, `src/codegen/rust.mjs` spells it in Rust, and this module spells
// it in C. The three must agree *bit for bit* on the numbers they report — a
// certificate that two engines compute differently and both call proven is
// worse than one engine that proves anything — so every rule here is copied
// from the reference rather than re-derived:
//
//   * the enclosure is outward-rounded by one representable float per
//     operation, exactly as `src/interval.mjs` rounds (`nextafter`, which is
//     `nextUp`/`nextDown` in C);
//   * the sample points inside a box are the reference's points, in its order,
//     deduplicated the way it deduplicates;
//   * the queue is the reference's min-heap, with its exact sift rules, because
//     a different pop order splits the space in a different order and the
//     box/split/evaluation counters are part of the certificate;
//   * the stopping rule and the proven gap are the reference's `provenGap` and
//     `cannotBeat`, in the same order.
//
// **The fragment this slice certifies is algebraic**: numbers, `PI`, casts,
// unit conversions, `+ - * /`, unary minus, `cfg.<real|int dim>`, `abs`, `min`,
// `max`, `sqrt` and `pow` with a literal integer exponent, over a space with no
// `subject to` and no profile. Everything else is refused *by name* before
// emission (`src/esir.mjs`, `certifyCBlockers`), because the reference's
// enclosures for `exp`, `log`, `sin` and `cos` are not emitted here (the scalar
// functions are, since §1.29 — an enclosure is a different computation), and
// because its constraint pass (bisection narrowing plus HC4 inverse
// propagation) is not emitted here yet.
//
// What the emitted code is allowed to claim is therefore exactly what the
// interpreter claims for the same program, and `tests/certify_c.test.mjs`
// compares the two records field by field.

/**
 * Interval arithmetic, coordinates, box splitting, the heap, number text.
 *
 * `needsFdlibm` emits the enclosure rules for `exp`, `log`, `sin` and `cos`
 * (docs/ESIR-v0.2.md §1.42). They are the reference's rules — the same ones
 * `src/interval.mjs` states and the Rust backend embeds — because an enclosure
 * built from a host `libm` would be a *different* interval under the same name:
 * glibc's `exp` differs from V8's fdlibm by an ulp on some arguments, and an
 * ulp of enclosure is the whole difference between proving a bound and
 * reporting one. The scalar functions themselves are already emitted (§1.29);
 * this is the arithmetic that wraps them.
 */
export function certifyPrelude(needsFdlibm = false) {
  const out = [
    '/* ---- certified search: interval arithmetic (src/interval.mjs) ---- */',
    'typedef struct { double lo, hi; } EigIv;',
    'static double eig_dn(double x) { return nextafter(x, -INFINITY); }',
    'static double eig_up(double x) { return nextafter(x, INFINITY); }',
    'static EigIv eig_iv(double lo, double hi) { EigIv r; if (lo <= hi) { r.lo = lo; r.hi = hi; } else { r.lo = hi; r.hi = lo; } return r; }',
    'static EigIv eig_whole(void) { return eig_iv(-INFINITY, INFINITY); }',
    'static EigIv eig_point(double x) { return eig_iv(x, x); }',
    'static EigIv eig_iv_add(EigIv a, EigIv b) { return eig_iv(eig_dn(a.lo + b.lo), eig_up(a.hi + b.hi)); }',
    'static EigIv eig_iv_sub(EigIv a, EigIv b) { return eig_iv(eig_dn(a.lo - b.hi), eig_up(a.hi - b.lo)); }',
    'static EigIv eig_iv_neg(EigIv a) { return eig_iv(-a.hi, -a.lo); }',
    'static EigIv eig_iv_scale(EigIv a, double k) {',
    '    double p = a.lo * k, q = a.hi * k;',
    '    if (isnan(p) || isnan(q)) return eig_whole();',
    '    return k >= 0.0 ? eig_iv(eig_dn(p), eig_up(q)) : eig_iv(eig_dn(q), eig_up(p));',
    '}',
    'static EigIv eig_iv_mul(EigIv a, EigIv b) {',
    '    double p[4]; double lo = INFINITY, hi = -INFINITY;',
    '    p[0] = a.lo * b.lo; p[1] = a.lo * b.hi; p[2] = a.hi * b.lo; p[3] = a.hi * b.hi;',
    '    for (int i = 0; i < 4; i++) { if (isnan(p[i])) return eig_whole(); if (p[i] < lo) lo = p[i]; if (p[i] > hi) hi = p[i]; }',
    '    return eig_iv(eig_dn(lo), eig_up(hi));',
    '}',
    'static EigIv eig_iv_div(EigIv a, EigIv b) {',
    '    double p[4]; double lo = INFINITY, hi = -INFINITY;',
    '    if (b.lo <= 0.0 && b.hi >= 0.0) return eig_whole();',
    '    p[0] = a.lo / b.lo; p[1] = a.lo / b.hi; p[2] = a.hi / b.lo; p[3] = a.hi / b.hi;',
    '    for (int i = 0; i < 4; i++) { if (isnan(p[i])) return eig_whole(); if (p[i] < lo) lo = p[i]; if (p[i] > hi) hi = p[i]; }',
    '    return eig_iv(eig_dn(lo), eig_up(hi));',
    '}',
    'static EigIv eig_iv_abs(EigIv a) {',
    '    if (a.lo >= 0.0) return a;',
    '    if (a.hi <= 0.0) return eig_iv_neg(a);',
    '    return eig_iv(0.0, (-a.lo > a.hi) ? -a.lo : a.hi);',
    '}',
    'static EigIv eig_iv_min(EigIv a, EigIv b) { return eig_iv(a.lo < b.lo ? a.lo : b.lo, a.hi < b.hi ? a.hi : b.hi); }',
    'static EigIv eig_iv_max(EigIv a, EigIv b) { return eig_iv(a.lo > b.lo ? a.lo : b.lo, a.hi > b.hi ? a.hi : b.hi); }',
    'static EigIv eig_iv_sqrt(EigIv a) {',
    '    if (a.lo < 0.0 || a.hi < 0.0) return eig_whole();',
    '    return eig_iv(eig_dn(sqrt(a.lo)), eig_up(sqrt(a.hi)));',
    '}',
    'static EigIv eig_iv_square(EigIv a) {',
    '    if (a.lo <= 0.0 && a.hi >= 0.0) {',
    '        double m = (a.lo * a.lo > a.hi * a.hi) ? a.lo * a.lo : a.hi * a.hi;',
    '        return eig_iv(0.0, eig_up(m));',
    '    }',
    '    {',
    '        double al = fabs(a.lo), ah = fabs(a.hi);',
    '        double lo = al < ah ? al : ah, hi = al > ah ? al : ah;',
    '        return eig_iv(eig_dn(lo * lo), eig_up(hi * hi));',
    '    }',
    '}',
    'static EigIv eig_iv_pow_int(EigIv a, long long n) {',
    '    EigIv acc = eig_point(1.0);',
    '    if (n == 0) return acc;',
    '    if (n < 0) return eig_iv_div(eig_point(1.0), eig_iv_pow_int(a, -n));',
    '    for (long long i = 0; i < n; i++) acc = eig_iv_mul(acc, a);',
    '    if (n % 2 == 0 && acc.lo < 0.0) acc = eig_iv(0.0, acc.hi);',
    '    return acc;',
    '}',
    '',
    '/* ---- box coordinates and splitting (src/certify.mjs) ---- */',
    'typedef struct { double lo, hi; int is_int; } EigCoord;',
    'static int eig_settled(EigCoord c) { return c.lo == c.hi; }',
    'static double eig_coord_width(EigCoord c) {',
    '    double w = c.hi - c.lo;',
    '    if (c.is_int) return w;',
    '    return isfinite(w) ? w : INFINITY;',
    '}',
    'static EigIv eig_iv_coord(EigCoord c) { return eig_iv(c.lo, c.hi); }',
    'static double eig_mid_coord(EigCoord c) {',
    '    if (isfinite(c.lo) && isfinite(c.hi)) return c.lo + (c.hi - c.lo) / 2.0;',
    '    return c.lo;',
    '}',
    '/* Split at coordinate `i`: returns 0 when the coordinate cannot be halved. */',
    'static int eig_split_at(const EigCoord *b, int n, int i, EigCoord *left, EigCoord *right) {',
    '    EigCoord c = b[i];',
    '    if (eig_settled(c)) return 0;',
    '    for (int k = 0; k < n; k++) { left[k] = b[k]; right[k] = b[k]; }',
    '    if (c.is_int) {',
    '        double m;',
    '        if (c.hi - c.lo < 1.0) return 0;',
    '        m = floor((c.lo + c.hi) / 2.0);',
    '        left[i].lo = c.lo; left[i].hi = m;',
    '        right[i].lo = m + 1.0; right[i].hi = c.hi;',
    '    } else {',
    '        double m = eig_mid_coord(c);',
    '        if (!(m > c.lo && m < c.hi)) return 0;',
    '        left[i].lo = c.lo; left[i].hi = m;',
    '        right[i].lo = m; right[i].hi = c.hi;',
    '    }',
    '    return 1;',
    '}',
    '/* Split along the widest unsettled coordinate. */',
    'static int eig_split_box(const EigCoord *b, int n, EigCoord *left, EigCoord *right) {',
    '    int best = -1; double best_width = 0.0;',
    '    for (int i = 0; i < n; i++) {',
    '        double w;',
    '        if (eig_settled(b[i])) continue;',
    '        w = eig_coord_width(b[i]);',
    '        if (w > best_width) { best_width = w; best = i; }',
    '    }',
    '    if (best < 0) return 0;',
    '    return eig_split_at(b, n, best, left, right);',
    '}',
    'static int eig_all_settled(const EigCoord *b, int n) {',
    '    for (int i = 0; i < n; i++) if (!eig_settled(b[i])) return 0;',
    '    return 1;',
    '}',
    '',
    '/* ---- the proof queue: a min-heap, sifted exactly as the reference ---- */',
    'typedef struct { double key; size_t idx; } EigHeapItem;',
    'typedef struct { EigHeapItem *items; size_t n, cap; } EigHeap;',
    'static void eig_heap_init(EigHeap *h) { h->items = NULL; h->n = 0; h->cap = 0; }',
    'static void eig_heap_push(EigHeap *h, double key, size_t idx) {',
    '    size_t i;',
    '    if (h->n == h->cap) {',
    '        size_t cap = h->cap ? h->cap * 2 : 64;',
    '        EigHeapItem *items = realloc(h->items, sizeof(EigHeapItem) * cap);',
    '        if (!items) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }',
    '        h->items = items; h->cap = cap;',
    '    }',
    '    h->items[h->n].key = key; h->items[h->n].idx = idx;',
    '    i = h->n; h->n += 1;',
    '    while (i > 0) {',
    '        size_t p = (i - 1) >> 1;',
    '        EigHeapItem tmp;',
    '        if (h->items[p].key <= h->items[i].key) break;',
    '        tmp = h->items[p]; h->items[p] = h->items[i]; h->items[i] = tmp;',
    '        i = p;',
    '    }',
    '}',
    'static int eig_heap_pop(EigHeap *h, double *key, size_t *idx) {',
    '    EigHeapItem top, last;',
    '    if (h->n == 0) return 0;',
    '    top = h->items[0];',
    '    h->n -= 1;',
    '    last = h->items[h->n];',
    '    if (h->n > 0) {',
    '        size_t i = 0;',
    '        h->items[0] = last;',
    '        for (;;) {',
    '            size_t l = 2 * i + 1, r = l + 1, m = i;',
    '            EigHeapItem tmp;',
    '            if (l < h->n && h->items[l].key < h->items[m].key) m = l;',
    '            if (r < h->n && h->items[r].key < h->items[m].key) m = r;',
    '            if (m == i) break;',
    '            tmp = h->items[i]; h->items[i] = h->items[m]; h->items[m] = tmp;',
    '            i = m;',
    '        }',
    '    }',
    '    *key = top.key; *idx = top.idx;',
    '    return 1;',
    '}',
    'static double eig_heap_peek(const EigHeap *h) { return h->items[0].key; }',
    '/* `provenGap` (src/certify.mjs): the best value still hiding, in score units. */',
    'static double eig_proven_gap(const EigHeap *h, int has_inc, double inc, double sign) {',
    '    double best, g;',
    '    if (h->n == 0) return 0.0;',
    '    if (!has_inc) return INFINITY;',
    '    best = eig_heap_peek(h);',
    '    if (!isfinite(best)) return INFINITY;',
    '    g = sign * inc - best;',
    '    return g > 0.0 ? g : 0.0;',
    '}',
    '/* `cannotBeat`: the box cannot beat the incumbent by more than the tolerance. */',
    'static int eig_cannot_beat(double upper, int has_inc, double inc, double sign, double tol) {',
    '    if (!has_inc) return 0;',
    '    return isfinite(upper) && upper <= sign * inc + tol;',
    '}',
    ...numTextLines(),
  ];
  if (needsFdlibm) {
    // The reference's transcendental enclosure rules (src/interval.mjs), in the
    // same order and with the same outward rounding. `eig_fd_*` is V8's fdlibm
    // translated to C (§1.29), so the endpoints are the interpreter's endpoints.
    out.push(
      '/* ---- transcendental enclosures (src/interval.mjs) ---- */',
      'static double eig_down_to(double x) { return (x == 0.0 || !isfinite(x)) ? x : eig_dn(x); }',
      'static double eig_up_to(double x) { return (x == 0.0 || !isfinite(x)) ? x : eig_up(x); }',
      'static int eig_phase_contains(double lo, double hi, double phase, double period) {',
      '    double q_lo, q_hi, first, last, k;',
      '    EigIv period_iv, phase_iv;',
      '    if (!isfinite(lo) || !isfinite(hi)) return 1;',
      '    q_lo = (lo - phase) / period;',
      '    q_hi = (hi - phase) / period;',
      '    if (!isfinite(q_lo) || !isfinite(q_hi) || fabs(q_lo) > 1125899906842624.0 || fabs(q_hi) > 1125899906842624.0) return 1;',
      '    first = floor(q_lo) - 2.0;',
      '    last = ceil(q_hi) + 2.0;',
      '    if (last - first > 16.0) return 1;',
      '    period_iv = eig_iv(eig_dn(period), eig_up(period));',
      '    phase_iv = (phase == 0.0) ? eig_point(0.0) : eig_iv(eig_dn(phase), eig_up(phase));',
      '    for (k = first; k <= last; k += 1.0) {',
      '        EigIv point = eig_iv_add(phase_iv, eig_iv_scale(period_iv, k));',
      '        if (!(point.hi < lo || point.lo > hi)) return 1;',
      '    }',
      '    return 0;',
      '}',
      'static EigIv eig_iv_exp(EigIv a) {',
      '    if (isnan(a.lo) || isnan(a.hi)) return eig_whole();',
      '    return eig_iv(eig_down_to(eig_fd_exp(a.lo)), eig_up_to(eig_fd_exp(a.hi)));',
      '}',
      'static EigIv eig_iv_log(EigIv a) {',
      '    double hi;',
      '    if (isnan(a.lo) || isnan(a.hi) || a.hi <= 0.0) return eig_whole();',
      '    hi = eig_up_to(eig_fd_log(a.hi));',
      '    if (a.lo <= 0.0) return eig_iv(-INFINITY, hi);',
      '    return eig_iv(eig_down_to(eig_fd_log(a.lo)), hi);',
      '}',
      'static EigIv eig_iv_sin(EigIv a) {',
      '    double two_pi = 2.0 * EIG_PI, x, y, lo, hi;',
      '    if (isnan(a.lo) || isnan(a.hi)) return eig_whole();',
      '    if (!isfinite(a.lo) || !isfinite(a.hi) || a.hi - a.lo >= two_pi) return eig_iv(-1.0, 1.0);',
      '    x = eig_fd_sin(a.lo); y = eig_fd_sin(a.hi);',
      '    lo = x < y ? x : y; hi = x > y ? x : y;',
      '    if (eig_phase_contains(a.lo, a.hi, EIG_PI / 2.0, two_pi)) hi = 1.0;',
      '    if (eig_phase_contains(a.lo, a.hi, -EIG_PI / 2.0, two_pi)) lo = -1.0;',
      '    return eig_iv(eig_down_to(lo), eig_up_to(hi));',
      '}',
      'static EigIv eig_iv_cos(EigIv a) {',
      '    double two_pi = 2.0 * EIG_PI, x, y, lo, hi;',
      '    if (isnan(a.lo) || isnan(a.hi)) return eig_whole();',
      '    if (!isfinite(a.lo) || !isfinite(a.hi) || a.hi - a.lo >= two_pi) return eig_iv(-1.0, 1.0);',
      '    x = eig_fd_cos(a.lo); y = eig_fd_cos(a.hi);',
      '    lo = x < y ? x : y; hi = x > y ? x : y;',
      '    if (eig_phase_contains(a.lo, a.hi, 0.0, two_pi)) hi = 1.0;',
      '    if (eig_phase_contains(a.lo, a.hi, EIG_PI, two_pi)) lo = -1.0;',
      '    return eig_iv(eig_down_to(lo), eig_up_to(hi));',
      '}',
    );
  }
  return out;
}

/**
 * `Number::toString`, which `JSON.stringify` also uses: positional between
 * 1e-6 and 1e21, exponent notation outside that. The certificate's claim
 * sentence embeds numbers with it, and the interpreter's sentence is built by
 * template literal, so a C that prints `1e-05` where the reference prints
 * `0.00001` would produce a record that says something else.
 */
function numTextLines() {
  return [
    '',
    '/* ---- the shortest round-tripping decimal, formatted as JS prints it ---- */',
    'static void eig_num_text(char *out, size_t cap, double v) {',
    '    char tmp[64]; char digits[40]; int ndig = 0, seen_dot = 0, pt = 0, exp10 = 0, prec, i;',
    '    const char *q; const char *epos; int n, k;',
    '    if (v != v) { snprintf(out, cap, "NaN"); return; }',
    '    if (v == 0.0) { snprintf(out, cap, "0"); return; }',
    '    if (!isfinite(v)) { snprintf(out, cap, v > 0 ? "Infinity" : "-Infinity"); return; }',
    '    for (prec = 1; prec <= 17; prec++) {',
    '        snprintf(tmp, sizeof tmp, "%.*e", prec - 1, v);',
    '        if (strtod(tmp, NULL) == v) break;',
    '    }',
    '    epos = strchr(tmp, \'e\');',
    '    if (!epos) epos = strchr(tmp, \'E\');',
    '    exp10 = epos ? atoi(epos + 1) : 0;',
    '    for (q = tmp; epos && q < epos; q++) {',
    '        if (*q == \'-\' || *q == \'+\') continue;',
    '        if (*q == \'.\') { seen_dot = 1; pt = ndig; continue; }',
    '        digits[ndig++] = *q;',
    '    }',
    '    if (!seen_dot) pt = ndig;',
    '    while (ndig > 1 && digits[ndig - 1] == \'0\') ndig -= 1;',
    '    k = ndig;',
    '    n = pt + exp10;',
    '    {',
    '        char body[96]; size_t o = 0;',
    '        if (k <= n && n <= 21) {',
    '            for (i = 0; i < k; i++) body[o++] = digits[i];',
    '            for (i = k; i < n; i++) body[o++] = \'0\';',
    '        } else if (0 < n && n <= 21) {',
    '            for (i = 0; i < n; i++) body[o++] = digits[i];',
    '            body[o++] = \'.\';',
    '            for (i = n; i < k; i++) body[o++] = digits[i];',
    '        } else if (-6 < n && n <= 0) {',
    '            body[o++] = \'0\'; body[o++] = \'.\';',
    '            for (i = n; i < 0; i++) body[o++] = \'0\';',
    '            for (i = 0; i < k; i++) body[o++] = digits[i];',
    '        } else {',
    '            body[o++] = digits[0];',
    '            if (k > 1) { body[o++] = \'.\'; for (i = 1; i < k; i++) body[o++] = digits[i]; }',
    '            o += (size_t)snprintf(body + o, sizeof body - o, "e%c%d", n - 1 < 0 ? \'-\' : \'+\', abs(n - 1));',
    '        }',
    '        body[o] = \'\\0\';',
    '        snprintf(out, cap, "%s%s", v < 0 ? "-" : "", body);',
    '    }',
    '}',
  ];
}

const sameIr = (a, b) => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameIr(x, b[i]));
  const keysA = Object.keys(a).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  const keysB = Object.keys(b).filter((k) => k !== 't' && k !== 'lt' && k !== 'rt' && k !== 'text');
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => keysB.includes(k) && sameIr(a[k], b[k]));
};

/**
 * Emit C for the enclosure of one IR expression over a box.
 *
 * The forms are the ones `src/certify.mjs` can enclose and `certifyCBlockers`
 * admits: anything else reaching here is a codegen bug, so it throws instead of
 * emitting a plausible-looking whole interval.
 */
export function ivExpr(node, { dimIndex, dims, cDouble, where }) {
  const fail = () => {
    throw new Error(`codegen: '${node && node.k}' has no interval form in ${where} (the C certify refusal should have caught it)`);
  };
  const gen = (n) => {
    switch (n.k) {
      case 'num':
        return `eig_point(${Number.isInteger(n.v) && n.t && n.t.base !== 'real' ? `${n.v}.0` : cDouble(n.v)})`;
      case 'const':
        return 'eig_point(EIG_PI)';
      case 'cast':
        return gen(n.e);
      case 'convert':
        return `eig_iv_scale(${gen(n.e)}, ${cDouble(n.factor)})`;
      case 'unary':
        if (n.op === '-') return `eig_iv_neg(${gen(n.e)})`;
        return fail();
      case 'binary': {
        if (n.op === '*' && sameIr(n.l, n.r)) return `eig_iv_square(${gen(n.l)})`;
        const fn = { '+': 'eig_iv_add', '-': 'eig_iv_sub', '*': 'eig_iv_mul', '/': 'eig_iv_div' }[n.op];
        if (!fn) return fail();
        return `${fn}(${gen(n.l)}, ${gen(n.r)})`;
      }
      case 'field': {
        const obj = n.obj;
        if (obj && obj.k === 'ident' && obj.name === 'cfg') {
          const i = dimIndex.get(n.name);
          if (i === undefined) throw new Error(`codegen: certify objective reads cfg.${n.name}, which is not a dimension of '${where}'`);
          return `eig_iv_coord(b[${i}])`;
        }
        return fail();
      }
      case 'builtin': {
        const a0 = n.args && n.args[0];
        if (n.name === 'abs') return `eig_iv_abs(${gen(a0)})`;
        if (n.name === 'min') return `eig_iv_min(${gen(a0)}, ${gen(n.args[1])})`;
        if (n.name === 'max') return `eig_iv_max(${gen(a0)}, ${gen(n.args[1])})`;
        if (n.name === 'sqrt') return `eig_iv_sqrt(${gen(a0)})`;
        // The reference's enclosure rules, not the host's (docs/ESIR-v0.2.md
        // §1.42): each of these wraps the fdlibm endpoint (§1.29) in the outward
        // rounding `src/interval.mjs` states.
        if (n.name === 'exp') return `eig_iv_exp(${gen(a0)})`;
        if (n.name === 'log') return `eig_iv_log(${gen(a0)})`;
        if (n.name === 'sin') return `eig_iv_sin(${gen(a0)})`;
        if (n.name === 'cos') return `eig_iv_cos(${gen(a0)})`;
        if (n.name === 'pow') {
          const k = literalInt(n.args[1]);
          if (k === null) throw new Error('codegen: certify enclosure needs a literal integer exponent for pow');
          return `eig_iv_pow_int(${gen(a0)}, ${k}LL)`;
        }
        return fail();
      }
      default: return fail();
    }
  };
  void dims;
  return gen(node);
}

/** A folded integer literal from an IR node, or null. */
function literalInt(node) {
  if (!node) return null;
  if (node.k === 'num') return Number.isInteger(node.v) ? node.v : null;
  if (node.k === 'unary' && node.op === '-') {
    const v = literalInt(node.e);
    return v === null ? null : -v;
  }
  return null;
}

/** The sample fractions, in the reference's order (`sampleConfigs`). */
export function sampleFracs(n) {
  const out = [Array(n).fill(0.5), Array(n).fill(0), Array(n).fill(1)];
  for (let i = 0; i < n; i += 1) {
    for (const f of [0.5, 0, 1, 0.25, 0.75]) {
      out.push(Array.from({ length: n }, (_, j) => (j === i ? f : 0.5)));
    }
  }
  return out;
}

/**
 * The whole emission for one `certify` search: the enclosure, the exact
 * evaluation, the branch-and-bound loop, and the record.
 *
 * `ctx` carries what the emitter already knows (struct name, dimensions with
 * their declared bounds, tolerance, budget, the meta tail the record shares
 * with every other strategy) so this file never re-derives a decision the rest
 * of the backend has already made.
 */
export function emitCertifySearch(ctx) {
  const {
    idx, decl, structName, dims, objectiveName, direction, tolerance, budget,
    limit, resolution, mode, spaceName, profile, metaTail, cString, escIdent,
    ivOf, objectiveExpr,
  } = ctx;
  const N = dims.length;
  const sign = direction === 'maximize' ? '-1.0' : '1.0';
  const L = [];
  const S = `eig_s${idx}`;
  const absTol = Math.abs(tolerance);
  // The claim sentence names the direction in words, exactly as the reference
  // builds it: "no configuration ... is larger/smaller than the reported value".
  const dirWord = direction === 'maximize' ? 'larger' : 'smaller';
  // A C string literal. `JSON.stringify` escapes exactly the characters a C
  // literal needs (quotes and backslashes) for the ASCII this emitter produces,
  // so record text is written once, as JSON, instead of through two layers of
  // escaping.
  const cLit = (value) => JSON.stringify(String(value));

  const coordInit = (d) => {
    const [lo, hi] = d.bounds;
    const isInt = d.kind === 'int';
    const loLit = isInt ? `${Math.ceil(lo)}.0` : ctx.cDouble(lo);
    const hiLit = isInt ? `${Math.floor(hi)}.0` : ctx.cDouble(hi);
    return `{ ${loLit}, ${hiLit}, ${isInt ? 1 : 0} }`;
  };

  // ---- enclosure of the objective over a box ----
  L.push(`static EigIv eig_iv_obj_${idx}(const EigCoord *b) { return ${ivOf(objectiveExpr)}; }`);
  L.push(`static void eig_bounds_${idx}(const EigCoord *b, double sign, double *upper, double *floor) {`);
  L.push(`    EigIv enc = eig_iv_obj_${idx}(b);`);
  L.push('    if (sign == 1.0) { *upper = enc.hi; *floor = enc.lo; } else { *upper = -enc.lo; *floor = -enc.hi; }');
  L.push('}');

  // ---- exact evaluation of one sampled point ----
  L.push(`static void eig_cfg_${idx}(const double *vals, ${structName} *cfg) {`);
  dims.forEach((d, i) => {
    L.push(`    cfg->${d.ident} = ${d.kind === 'int' ? `(int64_t)vals[${i}]` : `vals[${i}]`};`);
  });
  L.push('}');
  L.push(`static void eig_cfg_json_${idx}(const ${structName} *cfg, char *out, size_t cap) {`);
  L.push('    size_t o = 0; int first = 1;');
  L.push('    for (size_t i = 0; i < 1; i++) { (void)i; }');
  dims.forEach((d, i) => {
    L.push(`    o += (size_t)snprintf(out + o, cap - o, "%s\\"${cString(d.name)}\\":", first ? "" : ","); first = 0; (void)first;`);
    if (d.kind === 'int') {
      L.push(`    o += (size_t)snprintf(out + o, cap - o, "%lld", (long long)cfg->${d.ident});`);
    } else {
      L.push(`    { char t[64]; eig_num_text(t, sizeof t, cfg->${d.ident}); o += (size_t)snprintf(out + o, cap - o, "%s", t); }`);
    }
  });
  L.push('}');
  L.push(`static int eig_consider_${idx}(const double *vals, size_t *evaluated, int *has_inc, ${structName} *inc_cfg, double *inc_val, double sign) {`);
  L.push(`    ${structName} cfg;`);
  L.push('    double v;');
  L.push('    *evaluated += 1;');
  L.push(`    eig_cfg_${idx}(vals, &cfg);`);
  L.push(`    v = eig_objective_${idx}_0(&cfg);`);
  L.push('    if (!isfinite(v)) return 0;');
  L.push('    if (!*has_inc || sign * v < sign * (*inc_val)) { *has_inc = 1; *inc_cfg = cfg; *inc_val = v; }');
  L.push('    return 1;');
  L.push('}');

  // ---- sample points, deduplicated the way the reference deduplicates ----
  const fracs = sampleFracs(N);
  L.push(`static const double eig_fracs_${idx}[${fracs.length}][${N}] = {`);
  for (const row of fracs) L.push(`    { ${row.map((f) => ctx.cDouble(f)).join(', ')} },`);
  L.push('};');
  L.push(`static size_t eig_samples_${idx}(const EigCoord *box, double *out, size_t limit) {`);
  L.push('    size_t produced = 0;');
  L.push(`    for (size_t c = 0; c < ${fracs.length} && produced < limit; c++) {`);
  L.push('        double vals[64]; int dup = 0;');
  L.push(`        for (int d = 0; d < ${N}; d++) {`);
  L.push('            double lo = box[d].lo, hi = box[d].hi, f = eig_fracs_' + idx + '[c][d];');
  L.push('            if (box[d].is_int) vals[d] = floor(lo + (hi - lo) * f + 0.5);');
  L.push('            else vals[d] = lo + (hi - lo) * f;');
  L.push('        }');
  L.push('        for (size_t p = 0; p < produced && !dup; p++) {');
  L.push(`            int same = 1; for (int d = 0; d < ${N}; d++) if (out[p * ${N} + d] != vals[d]) { same = 0; break; } dup = same;`);
  L.push('        }');
  L.push('        if (dup) continue;');
  L.push(`        for (int d = 0; d < ${N}; d++) out[produced * ${N} + d] = vals[d];`);
  L.push('        produced += 1;');
  L.push('    }');
  L.push('    return produced;');
  L.push('}');

  // ---- the search ----
  //
  // The loop below is `branchAndBound` (src/certify.mjs) in C, statement for
  // statement: narrow (identity here — no constraints in this fragment), sample
  // the root, push it with its floor as the heap key, then pop the most
  // promising box, prune it on the bound, split it, sample each child, and push
  // what survives. Every counter the certificate reports is incremented in the
  // same place the reference increments it.
  const errorJson = JSON.stringify({
    space: spaceName, profile: null, mode, resolution,
    error: 'non-finite objective value at configuration {%s}; search refused',
  });
  const errorLine = (indent, cfgExpr) => `${indent}printf(${cLit(`${errorJson.slice(0, -2)}%s}; search refused"}\\n`)}, ${cfgExpr});`;

  L.push(`static void eig_search_${idx}(void) {`);
  L.push(`    const double sign = ${sign};`);
  L.push(`    const double tol = ${ctx.cDouble(absTol)};`);
  L.push(`    const size_t box_budget = ${budget};`);
  L.push('    size_t evaluated = 0, boxes = 1, splits = 0, pruned_by_bound = 0, pruned_infeasible = 0, narrowed = 0, revised = 0;');
  L.push('    int exhausted = 0, has_inc = 0;');
  L.push(`    ${structName} inc_cfg; double inc_val = 0.0;`);
  L.push('    typedef struct { EigCoord *box; double upper; } EigNode;');
  L.push('    EigNode *arena = NULL; size_t arena_n = 0, arena_cap = 0;');
  L.push(`    EigCoord root[${N}] = { ${dims.map(coordInit).join(', ')} };`);
  L.push('    EigHeap heap;');
  L.push('    eig_heap_init(&heap);');
  L.push('    {');
  L.push(`        double vals[12 * ${N}];`);
  L.push(`        size_t got = eig_samples_${idx}(root, vals, 12);`);
  L.push('        for (size_t s = 0; s < got; s++) {');
  L.push(`            if (!eig_consider_${idx}(vals + s * ${N}, &evaluated, &has_inc, &inc_cfg, &inc_val, sign)) {`);
  L.push(`                char cfgtxt[512]; ${structName} c0;`);
  L.push(`                eig_cfg_${idx}(vals + s * ${N}, &c0); eig_cfg_json_${idx}(&c0, cfgtxt, sizeof cfgtxt);`);
  L.push('                ' + errorLine('', 'cfgtxt').trim());
  L.push('                exit(1);');
  L.push('            }');
  L.push('        }');
  L.push('    }');
  L.push(`    if (!eig_all_settled(root, ${N})) {`);
  L.push('        double upper, floor;');
  L.push(`        EigCoord *copy = malloc(sizeof(EigCoord) * ${N});`);
  L.push('        if (!copy) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push(`        for (int d = 0; d < ${N}; d++) copy[d] = root[d];`);
  L.push('        arena = malloc(sizeof(EigNode) * 64);');
  L.push('        if (!arena) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push('        arena_cap = 64;');
  L.push(`        eig_bounds_${idx}(root, sign, &upper, &floor);`);
  L.push('        arena[0].box = copy; arena[0].upper = upper; arena_n = 1;');
  L.push('        eig_heap_push(&heap, floor, 0);');
  L.push('    }');
  L.push('    while (heap.n > 0) {');
  L.push('        double node_key; size_t node_idx;');
  L.push('        if (has_inc && eig_proven_gap(&heap, has_inc, inc_val, sign) <= tol) break;');
  L.push('        if (!eig_heap_pop(&heap, &node_key, &node_idx)) break;');
  L.push('        (void)node_key;');
  L.push('        if (eig_cannot_beat(arena[node_idx].upper, has_inc, inc_val, sign, tol)) { pruned_by_bound += 1; continue; }');
  L.push('        if (boxes >= box_budget) {');
  L.push('            double upper, floor;');
  L.push('            exhausted = 1;');
  L.push(`            eig_bounds_${idx}(arena[node_idx].box, sign, &upper, &floor);`);
  L.push('            eig_heap_push(&heap, floor, node_idx);');
  L.push('            break;');
  L.push('        }');
  L.push('        {');
  L.push(`            EigCoord left[${N}], right[${N}];`);
  L.push(`            if (!eig_split_box(arena[node_idx].box, ${N}, left, right)) continue;`);
  L.push('            for (int side = 0; side < 2; side++) {');
  L.push('                EigCoord *child = side == 0 ? left : right;');
  L.push('                double upper, floor;');
  L.push(`                double vals[3 * ${N}];`);
  L.push('                size_t got;');
  L.push('                boxes += 1; splits += 1;');
  L.push(`                got = eig_samples_${idx}(child, vals, 3);`);
  L.push('                for (size_t s = 0; s < got; s++) {');
  L.push(`                    if (!eig_consider_${idx}(vals + s * ${N}, &evaluated, &has_inc, &inc_cfg, &inc_val, sign)) {`);
  L.push(`                        char cfgtxt[512]; ${structName} c0;`);
  L.push(`                        eig_cfg_${idx}(vals + s * ${N}, &c0); eig_cfg_json_${idx}(&c0, cfgtxt, sizeof cfgtxt);`);
  L.push('                        ' + errorLine('', 'cfgtxt').trim());
  L.push('                        exit(1);');
  L.push('                    }');
  L.push('                }');
  L.push(`                eig_bounds_${idx}(child, sign, &upper, &floor);`);
  L.push('                if (eig_cannot_beat(upper, has_inc, inc_val, sign, tol)) { pruned_by_bound += 1; continue; }');
  L.push('                {');
  L.push(`                    EigCoord *copy = malloc(sizeof(EigCoord) * ${N});`);
  L.push('                    if (!copy) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push(`                    for (int d = 0; d < ${N}; d++) copy[d] = child[d];`);
  L.push('                    if (arena_n == arena_cap) {');
  L.push('                        EigNode *grown = realloc(arena, sizeof(EigNode) * arena_cap * 2);');
  L.push('                        if (!grown) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push('                        arena = grown; arena_cap *= 2;');
  L.push('                    }');
  L.push('                    arena[arena_n].box = copy; arena[arena_n].upper = upper;');
  L.push('                    eig_heap_push(&heap, floor, arena_n);');
  L.push('                    arena_n += 1;');
  L.push('                }');
  L.push('            }');
  L.push('        }');
  L.push('    }');
  L.push('    {');
  L.push('        double gap = eig_proven_gap(&heap, has_inc, inc_val, sign);');
  L.push('        const char *status;');
  L.push('        const char *guarantee;');
  L.push('        char toltext[64], gaptext[64], claim[512];');
  L.push('        size_t admissible = has_inc ? 1 : 0;');
  L.push('        size_t returned = admissible;');
  if (limit !== null && limit !== undefined) L.push(`        if (returned > ${limit}) returned = ${limit};`);
  L.push('        if (!has_inc) status = exhausted ? "no_feasible_point_found" : "proven_infeasible";');
  L.push('        else if (gap <= tol) status = "certified_optimal";');
  L.push('        else status = "certified_gap";');
  L.push('        if (strcmp(status, "certified_optimal") == 0) guarantee = "certified_optimal_within_tolerance";');
  L.push('        else if (strcmp(status, "proven_infeasible") == 0) guarantee = "proven_infeasible_over_the_whole_space";');
  L.push('        else if (strcmp(status, "no_feasible_point_found") == 0) guarantee = "no_feasible_point_found";');
  L.push('        else guarantee = "certified_gap";');
  L.push('        eig_num_text(toltext, sizeof toltext, tol);');
  L.push('        eig_num_text(gaptext, sizeof gaptext, gap);');
  L.push('        if (strcmp(status, "certified_optimal") == 0) {');
  L.push(`            snprintf(claim, sizeof claim, "no configuration in the space is ${dirWord} than the reported value by more than the %s tolerance", toltext);`);
  L.push('        } else if (strcmp(status, "certified_gap") == 0) {');
  L.push(`            snprintf(claim, sizeof claim, "no configuration in the space is ${dirWord} than the reported value by more than %s (proven bound, budget exhausted before the %s tolerance)", gaptext, toltext);`);
  L.push('        } else if (strcmp(status, "proven_infeasible") == 0) {');
  L.push('            snprintf(claim, sizeof claim, "the constraints admit no configuration anywhere in the space");');
  L.push('        } else {');
  L.push('            snprintf(claim, sizeof claim, "no configuration satisfying the constraints was found, and the budget ran out before infeasibility was proven");');
  L.push('        }');
  // The record: constant JSON via `fputs`, run-dependent numbers via `printf`.
  const headJson = JSON.stringify({
    space: spaceName, profile: profile ?? null, mode, resolution, total: null,
  }).slice(0, -1); // drop the closing brace: the record continues
  L.push(`        fputs(${cLit(`${headJson},"considered":`)}, stdout);`);
  L.push('        printf("%zu", evaluated);');
  L.push(`        fputs(${cLit(',"admissible":')}, stdout);`);
  L.push('        printf("%zu", admissible);');
  L.push(`        fputs(${cLit(',"returned":')}, stdout);`);
  L.push('        printf("%zu", returned);');
  L.push(`        fputs(${cLit(',"reuse":{"enabled":false,"hits":0,"misses":0,"evaluations":0,"constraints":{}},')}, stdout);`);
  L.push(`        fputs(${cLit('"strategy":"certify","guarantee":')}, stdout);`);
  L.push('        printf("\\"%s\\"", guarantee);');
  L.push(`        fputs(${cLit(',"sample":{"tolerance":')}, stdout);`);
  L.push('        fputs(toltext, stdout);');
  L.push(`        fputs(${cLit(',"budget":')}, stdout);`);
  L.push('        printf("%zu", box_budget);');
  L.push(`        fputs(${cLit('},"certified":{"method":"branch_and_bound_over_intervals","tolerance":')}, stdout);`);
  L.push('        fputs(toltext, stdout);');
  L.push(`        fputs(${cLit(',"budget":')}, stdout);`);
  L.push('        printf("%zu", box_budget);');
  L.push(`        fputs(${cLit(',"gap":')}, stdout);`);
  L.push('        fputs(gaptext, stdout);');
  L.push(`        fputs(${cLit(',"boxes":')}, stdout); printf("%zu", boxes);`);
  L.push(`        fputs(${cLit(',"splits":')}, stdout); printf("%zu", splits);`);
  L.push(`        fputs(${cLit(',"evaluated":')}, stdout); printf("%zu", evaluated);`);
  L.push(`        fputs(${cLit(',"remaining":')}, stdout); printf("%zu", heap.n);`);
  L.push(`        fputs(${cLit(',"pruned_by_bound":')}, stdout); printf("%zu", pruned_by_bound);`);
  L.push(`        fputs(${cLit(',"pruned_infeasible":')}, stdout); printf("%zu", pruned_infeasible);`);
  L.push(`        fputs(${cLit(',"narrowed":')}, stdout); printf("%zu", narrowed);`);
  L.push(`        fputs(${cLit(',"revised":')}, stdout); printf("%zu", revised);`);
  L.push(`        fputs(${cLit(',"status":"')}, stdout); fputs(status, stdout);`);
  L.push(`        fputs(${cLit(`","objective":${JSON.stringify(objectiveName)},"direction":${JSON.stringify(direction)},"claim":"`)}, stdout);`);
  L.push('        fputs(claim, stdout);');
  // Close the claim string and the `certified` object. `metaTail` carries the
  // rest of the record (cost model, provenance, lineage) without its braces.
  L.push('        fputs("\\"},", stdout);');
  L.push(`        fputs(${cLit(metaTail)}, stdout);`);
  L.push(`        fputs(${cLit(',"eigenstates":[')}, stdout);`);
  L.push('        for (size_t r = 0; r < returned; r++) {');
  L.push('            char numtext[64]; int first = 1;');
  L.push('            if (r > 0) fputc(\',\', stdout);');
  L.push(`            fputs(${cLit('{"config":{')}, stdout);`);
  dims.forEach((d, di) => {
    const sep = di > 0 ? '"' + ',' + '"' : '';
    if (di > 0) L.push('            fputc(\',\', stdout);');
    L.push(`            fputs(${cLit(`"${d.name}":`)}, stdout);`);
    if (d.kind === 'int') {
      L.push(`            printf("%lld", (long long)inc_cfg.${d.ident});`);
    } else {
      L.push(`            eig_num_text(numtext, sizeof numtext, inc_cfg.${d.ident});`);
      L.push('            fputs(numtext, stdout);');
    }
    void sep;
  });
  L.push(`            fputs(${cLit(`},"objective":`)}, stdout);`);
  L.push('            eig_num_text(numtext, sizeof numtext, inc_val); fputs(numtext, stdout);');
  L.push(`            fputs(${cLit(`,"objectives":{"${objectiveName}":`)}, stdout);`);
  L.push('            eig_num_text(numtext, sizeof numtext, inc_val); fputs(numtext, stdout);');
  L.push(`            fputs(${cLit('},"constraint_results":[],"classification":{}}')}, stdout);`);
  L.push('            (void)first;');
  L.push('        }');
  L.push(`        fputs(${cLit(']}\n')}, stdout);`);
  L.push('    }');
  L.push('    for (size_t i = 0; i < arena_n; i++) free(arena[i].box);');
  L.push('    free(arena); free(heap.items);');
  L.push('}');
  L.push('');
  return L;
}
