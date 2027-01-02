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
// **The fragment this module certifies is the reference's**: numbers, `PI`,
// casts, unit conversions, `+ - * /`, unary minus, `cfg.<real|int dim>`, `abs`,
// `min`, `max`, `sqrt`, `pow` with a literal integer exponent, `exp`/`log`/
// `sin`/`cos` through the reference's own enclosure rules over the fdlibm
// endpoints of §1.29 (docs/ESIR-v0.2.md §1.42), and — since §1.43 — `subject
// to` constraints, narrowed by the same two passes the reference runs before
// sampling a box: HC4 inverse propagation over the neutral node table in
// `src/codegen/hc4-ir.mjs` (the one the native emitter also encodes, so the two
// compiled backends cannot disagree about which predicates have an inverse rule),
// then the six-round box-consistency bisection. A profile read encloses a point,
// because a profile is a compile-time constant record in every engine
// (docs/ESIR-v0.2.md §1.44) — the record is threaded through the emitted
// enclosure functions by pointer. With that, this backend refuses nothing about
// `certify` that the native one does not; `src/esir.mjs` says so in one list.
//
// What the emitted code is allowed to claim is therefore exactly what the
// interpreter claims for the same program, and `tests/certify_c.test.mjs`
// compares the two records field by field.

import { HC4_ROUNDS } from '../hc4.mjs';
import { HC4_RELATION_OPCODE, collectHc4IrPredicates } from './hc4-ir.mjs';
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
export function certifyPrelude(needsFdlibm = false, needsConstraints = false) {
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
    '/* `cannotBeat`: nothing in the box can beat the incumbent by more than the',
    '   tolerance. `best` is the box\'s smallest score (`score = sign * f`), never its',
    '   largest — docs/ESIR-v0.2.md §1.55. */',
    'static int eig_cannot_beat(double best, int has_inc, double inc, double sign) {',
    '    if (!has_inc) return 0;',
    '    return isfinite(best) && best >= sign * inc;',
    '}',
    ...numTextLines(),
  ];
  // ---- three-valued predicate images and HC4 inverse propagation ----
  //
  // The constraint half of a certified search (docs/ESIR-v0.2.md §1.43). These
  // are `src/certify.mjs`'s `tri()` and `src/hc4.mjs`'s revision algorithm in C,
  // emitted once for any search that declares constraints. Two engines that
  // narrow a box differently split different boxes, so the counters and the gap
  // would differ while both called the result proven: the code below is a
  // statement-for-statement port, not a second design.
  //
  // Emitted only when some certified search in the program declares a constraint
  // (docs/ESIR-v0.2.md §1.45): an unconstrained search runs no narrowing pass
  // and has no predicate to refuse, so carrying the pass would be dead code in
  // the binary and in the source a reader has to audit. The native backend gates
  // its own copy the same way.
  if (needsConstraints) out.push(
    '/* ---- three-valued relation images (src/certify.mjs tri) ---- */',
    'static int eig_iv_cmp(EigIv a, EigIv b, int op) {',
    '    int lower_wins = (op == 0 || op == 1);',
    '    int strict = (op == 0 || op == 2);',
    '    if (lower_wins) {',
    '        if (strict ? (a.hi < b.lo) : (a.hi <= b.lo)) return 1;',
    '    } else if (strict ? (a.lo > b.hi) : (a.lo >= b.hi)) return 1;',
    '    if (lower_wins) {',
    '        if (strict ? (b.hi <= a.lo) : (b.hi < a.lo)) return 0;',
    '    } else if (strict ? (b.lo >= a.hi) : (b.lo > a.hi)) return 0;',
    '    return -1;',
    '}',
    'static int eig_iv_eq(EigIv a, EigIv b) {',
    '    if (a.lo == a.hi && b.lo == b.hi) return a.lo == b.lo ? 1 : 0;',
    '    if (!(a.lo <= b.hi && b.lo <= a.hi)) return 0;',
    '    return -1;',
    '}',
    'static int eig_tri_and(int a, int b) { return (a == 0 || b == 0) ? 0 : ((a == 1 && b == 1) ? 1 : -1); }',
    'static int eig_tri_or(int a, int b) { return (a == 1 || b == 1) ? 1 : ((a == 0 && b == 0) ? 0 : -1); }',
    'static int eig_tri_not(int a) { return a < 0 ? -1 : (a == 1 ? 0 : 1); }',
    '',
    '/* ---- HC4 neutral node table (src/hc4.mjs, src/codegen/hc4-ir.mjs) ---- */',
    'enum { EIG_HC4_NUM = 0, EIG_HC4_VAR = 1, EIG_HC4_NEG = 2, EIG_HC4_SQUARE = 3, EIG_HC4_ADD = 4, EIG_HC4_SUB = 5, EIG_HC4_MUL = 6, EIG_HC4_DIV = 7 };',
    'typedef struct { int kind; double num; size_t a, b; } EigHc4Node;',
    'static int eig_hc4_valid(EigIv a) { return !isnan(a.lo) && !isnan(a.hi) && a.lo <= a.hi; }',
    'static EigIv eig_hc4_eval(const EigHc4Node *nodes, size_t index, const EigCoord *b) {',
    '    const EigHc4Node *n = &nodes[index];',
    '    switch (n->kind) {',
    '        case EIG_HC4_NUM: return eig_point(n->num);',
    '        case EIG_HC4_VAR: return eig_iv_coord(b[n->a]);',
    '        case EIG_HC4_NEG: return eig_iv_neg(eig_hc4_eval(nodes, n->a, b));',
    '        case EIG_HC4_SQUARE: return eig_iv_square(eig_hc4_eval(nodes, n->a, b));',
    '        case EIG_HC4_ADD: return eig_iv_add(eig_hc4_eval(nodes, n->a, b), eig_hc4_eval(nodes, n->b, b));',
    '        case EIG_HC4_SUB: return eig_iv_sub(eig_hc4_eval(nodes, n->a, b), eig_hc4_eval(nodes, n->b, b));',
    '        case EIG_HC4_MUL: return eig_iv_mul(eig_hc4_eval(nodes, n->a, b), eig_hc4_eval(nodes, n->b, b));',
    '        case EIG_HC4_DIV: return eig_iv_div(eig_hc4_eval(nodes, n->a, b), eig_hc4_eval(nodes, n->b, b));',
    '        default: return eig_whole();',
    '    }',
    '}',
    'static int eig_hc4_intersect(EigIv a, EigIv c, EigIv *out) {',
    '    double lo, hi;',
    '    if (!eig_hc4_valid(a) || !eig_hc4_valid(c)) return 0;',
    '    lo = a.lo > c.lo ? a.lo : c.lo;',
    '    hi = a.hi < c.hi ? a.hi : c.hi;',
    '    if (lo > hi) return 0;',
    '    out->lo = lo; out->hi = hi;',
    '    return 1;',
    '}',
    'static int eig_hc4_has_zero(EigIv a) { return a.lo <= 0.0 && a.hi >= 0.0; }',
    'static int eig_hc4_coord_eq(EigCoord a, EigCoord b) {',
    '    if (a.is_int != b.is_int) return 0;',
    '    return a.lo == b.lo && a.hi == b.hi;',
    '}',
    '/* Intersect a coordinate with what an inverse rule allows, rounding inward. */',
    'static int eig_hc4_narrow_coord(EigCoord c, EigIv allowed, EigCoord *out) {',
    '    if (!eig_hc4_valid(allowed)) { *out = c; return 1; }',
    '    if (!c.is_int) {',
    '        double nlo = c.lo > allowed.lo ? c.lo : allowed.lo;',
    '        double nhi = c.hi < allowed.hi ? c.hi : allowed.hi;',
    '        if (isnan(nlo) || isnan(nhi)) { *out = c; return 1; }',
    '        if (nlo > nhi) return 0;',
    '        out->lo = nlo; out->hi = nhi; out->is_int = 0;',
    '        return 1;',
    '    }',
    '    {',
    '        double nlo = c.lo, nhi = c.hi;',
    '        if (allowed.lo == INFINITY || allowed.hi == -INFINITY) return 0;',
    '        if (allowed.lo > c.lo) {',
    '            double v = ceil(allowed.lo);',
    '            if (!isfinite(v) || v > 9223372036854775807.0 || v < -9223372036854775808.0) return 0;',
    '            if (v > nlo) nlo = v;',
    '        }',
    '        if (allowed.hi < c.hi) {',
    '            double v = floor(allowed.hi);',
    '            if (!isfinite(v) || v > 9223372036854775807.0 || v < -9223372036854775808.0) return 0;',
    '            if (v < nhi) nhi = v;',
    '        }',
    '        if (nlo > nhi) return 0;',
    '        out->lo = nlo; out->hi = nhi; out->is_int = 1;',
    '        return 1;',
    '    }',
    '}',
    '/* Revise the interval a subtree may take; 0 means the box is infeasible. */',
    'static int eig_hc4_revise(const EigHc4Node *nodes, size_t index, EigIv allowed, EigCoord *b, int *changed, size_t *revised) {',
    '    EigIv current, narrowed;',
    '    const EigHc4Node *n;',
    '    if (!eig_hc4_valid(allowed)) return 1;',
    '    current = eig_hc4_eval(nodes, index, b);',
    '    if (!eig_hc4_valid(current)) return 1;',
    '    if (!eig_hc4_intersect(current, allowed, &narrowed)) return 0;',
    '    n = &nodes[index];',
    '    if (n->kind == EIG_HC4_NUM) return 1;',
    '    if (n->kind == EIG_HC4_VAR) {',
    '        EigCoord next;',
    '        EigCoord old = b[n->a];',
    '        if (!eig_hc4_narrow_coord(old, narrowed, &next)) return 0;',
    '        if (!eig_hc4_coord_eq(old, next)) { b[n->a] = next; *changed = 1; *revised += 1; }',
    '        return 1;',
    '    }',
    '    if (n->kind == EIG_HC4_NEG) return eig_hc4_revise(nodes, n->a, eig_iv_neg(narrowed), b, changed, revised);',
    '    if (n->kind == EIG_HC4_SQUARE) {',
    '        /* The reference rule (src/hc4.mjs): a square cannot be negative, and a',
    '           sign-changing input has two disjoint inverse branches whose hull is',
    '           sound while choosing one would not be. */',
    '        EigIv x, next;',
    '        double lo_root, hi_root;',
    '        if (narrowed.hi < 0.0) return 0;',
    '        x = eig_hc4_eval(nodes, n->a, b);',
    '        if (!eig_hc4_valid(x)) return 1;',
    '        lo_root = sqrt(narrowed.lo > 0.0 ? narrowed.lo : 0.0);',
    '        hi_root = sqrt(narrowed.hi > 0.0 ? narrowed.hi : 0.0);',
    '        if (x.lo >= 0.0 && narrowed.lo > 0.0) next = eig_iv(eig_dn(lo_root), eig_up(hi_root));',
    '        else if (x.hi <= 0.0 && narrowed.lo > 0.0) next = eig_iv(eig_dn(-hi_root), eig_up(-lo_root));',
    '        else if (x.lo >= 0.0) next = eig_iv(0.0, eig_up(hi_root));',
    '        else if (x.hi <= 0.0) next = eig_iv(eig_dn(-hi_root), 0.0);',
    '        else next = eig_iv(eig_dn(-hi_root), eig_up(hi_root));',
    '        return eig_hc4_revise(nodes, n->a, next, b, changed, revised);',
    '    }',
    '    {',
    '        EigIv a = eig_hc4_eval(nodes, n->a, b);',
    '        EigIv c = eig_hc4_eval(nodes, n->b, b);',
    '        EigIv left_allowed, right_allowed;',
    '        int have_left = 0, have_right = 0, ok = 1;',
    '        if (!eig_hc4_valid(a) || !eig_hc4_valid(c)) return 1;',
    '        left_allowed = eig_whole(); right_allowed = eig_whole();',
    '        if (n->kind == EIG_HC4_ADD) {',
    '            left_allowed = eig_iv_sub(narrowed, c); have_left = 1;',
    '            right_allowed = eig_iv_sub(narrowed, a); have_right = 1;',
    '        } else if (n->kind == EIG_HC4_SUB) {',
    '            left_allowed = eig_iv_add(narrowed, c); have_left = 1;',
    '            right_allowed = eig_iv_sub(a, narrowed); have_right = 1;',
    '        } else if (n->kind == EIG_HC4_MUL) {',
    '            if (!eig_hc4_has_zero(c)) { left_allowed = eig_iv_div(narrowed, c); have_left = 1; }',
    '            if (!eig_hc4_has_zero(a)) { right_allowed = eig_iv_div(narrowed, a); have_right = 1; }',
    '        } else if (n->kind == EIG_HC4_DIV) {',
    '            if (!eig_hc4_has_zero(c)) { left_allowed = eig_iv_mul(narrowed, c); have_left = 1; }',
    '            if (!eig_hc4_has_zero(narrowed)) { right_allowed = eig_iv_div(a, narrowed); have_right = 1; }',
    '        } else {',
    '            return 1;',
    '        }',
    '        if (have_left && !eig_hc4_revise(nodes, n->a, left_allowed, b, changed, revised)) ok = 0;',
    '        if (ok && have_right && !eig_hc4_revise(nodes, n->b, right_allowed, b, changed, revised)) ok = 0;',
    '        return ok;',
    '    }',
    '}',
    '/* The three-valued truth of `a op b` over two enclosures. */',
    'static int eig_hc4_relation(EigIv a, EigIv c, int op) {',
    '    if (op == 4 || op == 5) {',
    '        int eq = eig_iv_eq(a, c);',
    '        return op == 5 ? eig_tri_not(eq) : eq;',
    '    }',
    '    return eig_iv_cmp(a, c, op);',
    '}',
    'static int eig_hc4_compare(const EigHc4Node *nodes, size_t lhs, size_t rhs, int op, EigCoord *b, int *changed, size_t *revised) {',
    '    EigIv a = eig_hc4_eval(nodes, lhs, b);',
    '    EigIv c = eig_hc4_eval(nodes, rhs, b);',
    '    EigIv a_allowed, c_allowed;',
    '    int status;',
    '    if (!eig_hc4_valid(a) || !eig_hc4_valid(c)) return 1;',
    '    status = eig_hc4_relation(a, c, op);',
    '    if (status == 0) return 0;',
    '    if (status == 1 || op == 5) return 1;',
    '    a_allowed = a; c_allowed = c;',
    '    if (op == 0 || op == 1) {',
    '        double ahi = a.hi < c.hi ? a.hi : c.hi;',
    '        double clo = c.lo > a.lo ? c.lo : a.lo;',
    '        if (a.lo > ahi || clo > c.hi) return 0;',
    '        a_allowed = eig_iv(a.lo, ahi); c_allowed = eig_iv(clo, c.hi);',
    '    } else if (op == 2 || op == 3) {',
    '        double alo = a.lo > c.lo ? a.lo : c.lo;',
    '        double chi = c.hi < a.hi ? c.hi : a.hi;',
    '        if (alo > a.hi || chi < c.lo) return 0;',
    '        a_allowed = eig_iv(alo, a.hi); c_allowed = eig_iv(c.lo, chi);',
    '    } else if (op == 4) {',
    '        EigIv both;',
    '        if (!eig_hc4_intersect(a, c, &both)) return 0;',
    '        a_allowed = both; c_allowed = both;',
    '    } else {',
    '        return 1;',
    '    }',
    '    if (!eig_hc4_revise(nodes, lhs, a_allowed, b, changed, revised)) return 0;',
    '    if (!eig_hc4_revise(nodes, rhs, c_allowed, b, changed, revised)) return 0;',
    '    return 1;',
    '}',
  );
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
 * The forms are the ones `src/certify.mjs` can enclose and `certifyNativeBlockers`
 * admits: anything else reaching here is a codegen bug, so it throws instead of
 * emitting a plausible-looking whole interval.
 */
export function ivExpr(node, { dimIndex, dims, cDouble, where, profile = false, escIdent }) {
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
        // A profile is a compile-time constant record, so its read encloses a
        // point in every engine (src/certify.mjs does the same) — which is why a
        // certified search over a profile is a search over the space dimensions
        // only, and why the pointer is threaded rather than approximated.
        if (obj && obj.k === 'ident' && obj.name === 'profile') {
          if (!profile) throw new Error(`codegen: certify enclosure reads profile.${n.name} but the search declares no profile`);
          if (typeof escIdent !== 'function') throw new Error('codegen: ivExpr needs escIdent for a profile field');
          return `eig_point((double)(profile->${escIdent(n.name)}))`;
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

/**
 * The three-valued image of a predicate over a box, as a C expression of type
 * `int` (docs/ESIR-v0.2.md §1.43): 1 true, 0 false, -1 unknown.
 *
 * This is `src/certify.mjs`'s `tri()` and the native emitter's `triExprGen`,
 * over the same interval forms `ivExpr` produces. A constraint refutes a half of
 * a box only when this answers 0, so a wider answer here would not be a bug of
 * degree — it would discard feasible configurations.
 */
export function triExpr(node, { iv, where }) {
  const fail = (n) => {
    throw new Error(`codegen: '${n && n.k}' has no three-valued form in ${where} (the C certify refusal should have caught it)`);
  };
  const gen = (n) => {
    switch (n.k) {
      case 'bool': return n.v ? '1' : '0';
      case 'unary':
        if (n.op === '!') return `eig_tri_not(${gen(n.e)})`;
        return fail(n);
      case 'binary': {
        const op = n.op;
        if (op in HC4_RELATION_OPCODE && op !== '==' && op !== '!=') {
          return `eig_iv_cmp(${iv(n.l)}, ${iv(n.r)}, ${HC4_RELATION_OPCODE[op]})`;
        }
        if (op === '==') return `eig_iv_eq(${iv(n.l)}, ${iv(n.r)})`;
        if (op === '!=') return `eig_tri_not(eig_iv_eq(${iv(n.l)}, ${iv(n.r)}))`;
        if (op === '&&') return `eig_tri_and(${gen(n.l)}, ${gen(n.r)})`;
        if (op === '||') return `eig_tri_or(${gen(n.l)}, ${gen(n.r)})`;
        return fail(n);
      }
      default: return fail(n);
    }
  };
  return gen(node);
}

/** A neutral HC4 node as a C initializer. */
function cHc4Node(node) {
  const KIND = { num: 'EIG_HC4_NUM', var: 'EIG_HC4_VAR', neg: 'EIG_HC4_NEG', square: 'EIG_HC4_SQUARE', add: 'EIG_HC4_ADD', sub: 'EIG_HC4_SUB', mul: 'EIG_HC4_MUL', div: 'EIG_HC4_DIV' };
  const kind = KIND[node.kind];
  if (!kind) throw new Error(`codegen: unknown HC4 node '${node.kind}'`);
  if (node.kind === 'num') return `{ ${kind}, ${node.value === Math.PI ? '3.14159265358979323846' : Number(node.value)}, 0, 0 }`;
  if (node.kind === 'var') return `{ ${kind}, 0.0, ${node.index}, 0 }`;
  if (node.kind === 'neg' || node.kind === 'square') return `{ ${kind}, 0.0, ${node.arg}, 0 }`;
  return `{ ${kind}, 0.0, ${node.left}, ${node.right} }`;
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
    ivOf, objectiveExpr, dimIndex, profileValues,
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

  // ---- enclosures of the constraints, and the refutation they drive ----
  //
  // A certified search with constraints is the one place where the *search
  // order* depends on the program's own predicates: which half of a box survives
  // narrowing, and which box is pruned as infeasible, decide the whole
  // certificate (docs/ESIR-v0.2.md §1.43). So each predicate gets a
  // three-valued enclosure, the search keeps one `refutable` function over all
  // of them, and the HC4 pass runs over the predicates whose inverse rules exist
  // — exactly the split the reference makes.
  // A profile is a compile-time constant record in every engine, so a profile
  // read inside a certificate encloses a point (`src/certify.mjs` reads it the
  // same way). Threading it is all this needs: the emitted functions take the
  // record by pointer exactly where the constrained-strategy path already does,
  // and a search without a profile emits byte-identical code (the two strings
  // are empty), which the snapshot corpus checks.
  const profType = profile ? `, const EigProfile_${escIdent(profile)} *profile` : '';
  // `profArg` is for calls made *inside* the emitted functions, where `profile`
  // is already a pointer; `profPass` for calls made from the search itself,
  // where the record is a local value; `profDeref` for the scalar predicate and
  // objective functions the constrained-strategy path emits, which take the
  // record by value (their signatures are shared with that path, so they are not
  // ours to change).
  const profArg = profile ? ', profile' : '';
  const profPass = profile ? ', &profile' : '';
  const profDeref = profile ? ', *profile' : '';
  // ... and `profValue` for the record block, which is emitted inside the
  // search function, where the record is the local value again.
  const profValue = profile ? ', profile' : '';
  const constraintNames = decl.constraints || [];
  const constraintPredicates = constraintNames.map((cname, ci) => {
    const c = ctx.constraints && ctx.constraints.get(cname);
    if (!c) throw new Error(`codegen: unknown constraint '${cname}'`);
    return { name: cname, c, ci };
  });
  const iv = (node) => ctx.ivOf(node);
  constraintPredicates.forEach(({ name: cname, c }, ci) => {
    c.predicates.forEach((pred, k) => {
      L.push(`static int eig_iv_ck_${idx}_${ci}_${k}(const EigCoord *b${profType}) { return ${triExpr(pred, { iv, where: `certify search ${idx} constraint '${cname}'` })}; }`);
    });
  });
  const refutableParts = [];
  constraintPredicates.forEach(({ c }, ci) => {
    c.predicates.forEach((_, k) => refutableParts.push(`eig_iv_ck_${idx}_${ci}_${k}(b${profArg}) == 0`));
  });
  L.push(`static int eig_refutable_${idx}(const EigCoord *b${profType}) { return ${refutableParts.length ? refutableParts.join(' || ') : '0'}; }`);

  // ---- HC4-style inverse propagation (src/hc4.mjs) ----
  const hc4Predicates = collectHc4IrPredicates(decl, ctx.constraints || new Map(), dimIndex, profileValues ?? null);
  // The record says which pass each constraint gets (docs/ESIR-v0.2.md §1.48).
  // This list is derived from `collectHc4IrPredicates`, the same call that
  // decides which rules are emitted, so a constraint listed as `inverse_rules`
  // has an `eig_hc4_ck_*` and one listed as `bisection_only` does not.
  const narrowingJson = JSON.stringify(constraintNames.map((cname, ci) => ({
    constraint: cname,
    method: hc4Predicates.some((p) => p.ci === ci) ? 'inverse_rules' : 'bisection_only',
  })));
  if (hc4Predicates.length > 0) {
    for (const p of hc4Predicates) {
      L.push(`static const EigHc4Node eig_hc4_nodes_${idx}_${p.ci}_${p.k}[] = { ${p.nodes.map(cHc4Node).join(', ')} };`);
      L.push(`static int eig_hc4_ck_${idx}_${p.ci}_${p.k}(EigCoord *b, int *changed, size_t *revised) {`);
      L.push(`    return eig_hc4_compare(eig_hc4_nodes_${idx}_${p.ci}_${p.k}, ${p.lhs}, ${p.rhs}, ${HC4_RELATION_OPCODE[p.op]}, b, changed, revised);`);
      L.push('}');
    }
    L.push(`static int eig_hc4_${idx}(EigCoord *b, size_t *revised) {`);
    L.push(`    for (int round_ = 0; round_ < ${HC4_ROUNDS}; round_++) {`);
    L.push('        int changed = 0;');
    for (const p of hc4Predicates) {
      L.push(`        if (!eig_hc4_ck_${idx}_${p.ci}_${p.k}(b, &changed, revised)) return 0;`);
    }
    L.push('        if (!changed) break;');
    L.push('    }');
    L.push('    return 1;');
    L.push('}');
  }

  // ---- narrowing: HC4 then box consistency, in the reference's order ----
  const narrowRounds = refutableParts.length > 0 ? 6 : 0;
  // The two counters are collected locally and committed only on success. That
  // is not a style choice: the reference's `narrow()` returns `{ok:false}`
  // *before* adding what the failing pass had accumulated, so a box whose
  // narrowing gives out halfway contributes nothing to `narrowed` or `revised`.
  // Committing early would report one more tightening than the interpreter does
  // on exactly those boxes — found by a three-constraint chain whose narrowing
  // fails partway (tests/certify_c.test.mjs, `a chain that gives out partway`).
  L.push(`static int eig_narrow_${idx}(const EigCoord *box, EigCoord *out, size_t *narrowed, size_t *revised${profType}) {`);
  L.push(`    EigCoord cur[${N}];`);
  L.push('    size_t rev_local = 0, narrow_local = 0;');
  L.push(`    for (int d = 0; d < ${N}; d++) cur[d] = box[d];`);
  if (hc4Predicates.length > 0) L.push(`    if (!eig_hc4_${idx}(cur, &rev_local)) return 0;`);
  if (narrowRounds > 0) {
    L.push(`    for (int i = 0; i < ${N}; i++) {`);
    L.push(`        for (int round_ = 0; round_ < ${narrowRounds}; round_++) {`);
    L.push(`            EigCoord left[${N}], right[${N}];`);
    L.push(`            if (!eig_split_at(cur, ${N}, i, left, right)) break;`);
    L.push(`            if (eig_refutable_${idx}(left${profArg})) {`);
    L.push(`                if (eig_refutable_${idx}(right${profArg})) return 0;`);
    L.push(`                for (int d = 0; d < ${N}; d++) cur[d] = right[d];`);
    L.push('                narrow_local += 1; continue;');
    L.push('            }');
    L.push(`            if (eig_refutable_${idx}(right${profArg})) {`);
    L.push(`                for (int d = 0; d < ${N}; d++) cur[d] = left[d];`);
    L.push('                narrow_local += 1; continue;');
    L.push('            }');
    L.push('            break;');
    L.push('        }');
    L.push('    }');
  }
  L.push(`    for (int d = 0; d < ${N}; d++) out[d] = cur[d];`);
  L.push('    *narrowed += narrow_local;');
  L.push('    *revised += rev_local;');
  L.push('    return 1;');
  L.push('}');

  // ---- enclosure of the objective over a box ----
  L.push(`static EigIv eig_iv_obj_${idx}(const EigCoord *b${profType}) { return ${ivOf(objectiveExpr)}; }`);
  // `(best, worst)` in score space — docs/ESIR-v0.2.md §1.55. Until §1.55 the
  // pair was named `(upper, floor)` and `eig_cannot_beat` was handed `upper` (the
  // box's *largest* score), which discards exactly the boxes that are entirely
  // better than the incumbent.
  L.push(`static void eig_bounds_${idx}(const EigCoord *b, double sign, double *best, double *worst${profType}) {`);
  L.push(`    EigIv enc = eig_iv_obj_${idx}(b${profArg});`);
  L.push('    if (sign == 1.0) { *best = enc.lo; *worst = enc.hi; } else { *best = -enc.hi; *worst = -enc.lo; }');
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
  // Point truth reuses the scalar predicate functions the constrained-strategy
  // path already emits for this search (`eig_check_<idx>_<ci>_<k>` folded into
  // `eig_constraint_<idx>_<ci>`), so admissibility at a sample is the same
  // comparison the interpreter performs — not an interval image of it, which
  // would round outward and could admit a point the interpreter rejects.
  const admissibleParts = constraintPredicates.map(({ ci }) => `eig_constraint_${idx}_${ci}(cfg${profDeref})`);
  L.push(`static int eig_admissible_${idx}(const ${structName} *cfg${profType}) { return ${admissibleParts.length ? admissibleParts.join(' && ') : '1'}; }`);
  L.push(`static int eig_consider_${idx}(const double *vals, size_t *evaluated, int *has_inc, ${structName} *inc_cfg, double *inc_val, double sign${profType}) {`);
  L.push(`    ${structName} cfg;`);
  L.push('    double v;');
  L.push('    *evaluated += 1;');
  L.push(`    eig_cfg_${idx}(vals, &cfg);`);
  // A sampled point that violates a constraint is not evaluated at all: the
  // reference counts it in `evaluated` and returns before the objective, so the
  // counter has to be charged first and the objective must not run (a non-finite
  // value there would be an error the interpreter never reports).
  L.push(`    if (!eig_admissible_${idx}(&cfg${profArg})) return 1;`);
  L.push(`    v = eig_objective_${idx}_0(&cfg${profDeref});`);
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
    space: spaceName, profile: profile ?? null, mode, resolution,
    error: 'non-finite objective value at configuration {%s}; search refused',
  });
  const errorLine = (indent, cfgExpr) => `${indent}printf(${cLit(`${errorJson.slice(0, -2)}%s}; search refused"}\\n`)}, ${cfgExpr});`;

  L.push(`static void eig_search_${idx}(void) {`);
  if (profile) L.push(`    EigProfile_${escIdent(profile)} profile = eig_profile_${escIdent(profile)}();`);
  L.push(`    const double sign = ${sign};`);
  L.push(`    const double tol = ${ctx.cDouble(absTol)};`);
  L.push(`    const size_t box_budget = ${budget};`);
  L.push('    size_t evaluated = 0, boxes = 1, splits = 0, pruned_by_bound = 0, pruned_infeasible = 0, narrowed = 0, revised = 0;');
  L.push('    int exhausted = 0, has_inc = 0;');
  L.push(`    ${structName} inc_cfg; double inc_val = 0.0;`);
  L.push('    typedef struct { EigCoord *box; double best; } EigNode;');
  L.push('    EigNode *arena = NULL; size_t arena_n = 0, arena_cap = 0;');
  L.push(`    EigCoord root_raw[${N}] = { ${dims.map(coordInit).join(', ')} };`);
  L.push(`    EigCoord root[${N}];`);
  L.push('    int root_ok;');
  L.push('    EigHeap heap;');
  L.push('    eig_heap_init(&heap);');
  // The root is narrowed first: a box the constraints have already refuted
  // nowhere is not sampled at all, which is why `narrow` runs before the sample
  // list in the reference (`branchAndBound`).
  L.push(`    root_ok = eig_narrow_${idx}(root_raw, root, &narrowed, &revised${profPass});`);
  L.push('    if (root_ok) {');
  L.push('    {');
  L.push(`        double vals[12 * ${N}];`);
  L.push(`        size_t got = eig_samples_${idx}(root, vals, 12);`);
  L.push('        for (size_t s = 0; s < got; s++) {');
  L.push(`            if (!eig_consider_${idx}(vals + s * ${N}, &evaluated, &has_inc, &inc_cfg, &inc_val, sign${profPass})) {`);
  L.push(`                char cfgtxt[512]; ${structName} c0;`);
  L.push(`                eig_cfg_${idx}(vals + s * ${N}, &c0); eig_cfg_json_${idx}(&c0, cfgtxt, sizeof cfgtxt);`);
  L.push('                ' + errorLine('', 'cfgtxt').trim());
  L.push('                exit(1);');
  L.push('            }');
  L.push('        }');
  L.push('    }');
  L.push(`    if (!eig_all_settled(root, ${N})) {`);
  L.push('        double best, worst;');
  L.push(`        EigCoord *copy = malloc(sizeof(EigCoord) * ${N});`);
  L.push('        if (!copy) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push(`        for (int d = 0; d < ${N}; d++) copy[d] = root[d];`);
  L.push('        arena = malloc(sizeof(EigNode) * 64);');
  L.push('        if (!arena) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push('        arena_cap = 64;');
  L.push(`        eig_bounds_${idx}(root, sign, &best, &worst${profPass});`);
  L.push('        arena[0].box = copy; arena[0].best = best; arena_n = 1;');
  L.push('        eig_heap_push(&heap, best, 0);');
  L.push('    }');
  L.push('    }');
  L.push('    while (heap.n > 0) {');
  L.push('        double node_key; size_t node_idx;');
  L.push('        if (has_inc && eig_proven_gap(&heap, has_inc, inc_val, sign) <= tol) break;');
  L.push('        if (!eig_heap_pop(&heap, &node_key, &node_idx)) break;');
  L.push('        (void)node_key;');
  L.push('        if (eig_cannot_beat(arena[node_idx].best, has_inc, inc_val, sign)) { pruned_by_bound += 1; continue; }');
  // A box the constraints refute everywhere is infeasible evidence, counted
  // separately from a box pruned by the bound.
  L.push(`        if (eig_refutable_${idx}(arena[node_idx].box${profPass})) { pruned_infeasible += 1; continue; }`);
  L.push('        if (boxes >= box_budget) {');
  L.push('            double best, worst;');
  L.push('            exhausted = 1;');
  L.push(`            eig_bounds_${idx}(arena[node_idx].box, sign, &best, &worst${profPass});`);
  L.push('            eig_heap_push(&heap, best, node_idx);');
  L.push('            break;');
  L.push('        }');
  L.push('        {');
  L.push(`            EigCoord left[${N}], right[${N}];`);
  L.push(`            if (!eig_split_box(arena[node_idx].box, ${N}, left, right)) continue;`);
  L.push('            for (int side = 0; side < 2; side++) {');
  L.push('                EigCoord *child = side == 0 ? left : right;');
  L.push(`                EigCoord narrowed_child[${N}];`);
  L.push('                double best, worst;');
  L.push(`                double vals[3 * ${N}];`);
  L.push('                size_t got;');
  L.push('                boxes += 1; splits += 1;');
  // A child the constraints refute is dropped before it is sampled — one split
  // earlier than the search would otherwise learn it, which is the whole point
  // of narrowing and the reason the counter exists.
  L.push(`                if (!eig_narrow_${idx}(child, narrowed_child, &narrowed, &revised${profPass})) { pruned_infeasible += 1; continue; }`);
  L.push(`                for (int d = 0; d < ${N}; d++) child[d] = narrowed_child[d];`);
  L.push(`                got = eig_samples_${idx}(child, vals, 3);`);
  L.push('                for (size_t s = 0; s < got; s++) {');
  L.push(`                    if (!eig_consider_${idx}(vals + s * ${N}, &evaluated, &has_inc, &inc_cfg, &inc_val, sign${profPass})) {`);
  L.push(`                        char cfgtxt[512]; ${structName} c0;`);
  L.push(`                        eig_cfg_${idx}(vals + s * ${N}, &c0); eig_cfg_json_${idx}(&c0, cfgtxt, sizeof cfgtxt);`);
  L.push('                        ' + errorLine('', 'cfgtxt').trim());
  L.push('                        exit(1);');
  L.push('                    }');
  L.push('                }');
  L.push(`                eig_bounds_${idx}(child, sign, &best, &worst${profPass});`);
  L.push('                if (eig_cannot_beat(best, has_inc, inc_val, sign)) { pruned_by_bound += 1; continue; }');
  L.push(`                if (eig_refutable_${idx}(child${profPass})) { pruned_infeasible += 1; continue; }`);
  L.push('                {');
  L.push(`                    EigCoord *copy = malloc(sizeof(EigCoord) * ${N});`);
  L.push('                    if (!copy) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push(`                    for (int d = 0; d < ${N}; d++) copy[d] = child[d];`);
  L.push('                    if (arena_n == arena_cap) {');
  L.push('                        EigNode *grown = realloc(arena, sizeof(EigNode) * arena_cap * 2);');
  L.push('                        if (!grown) { fprintf(stderr, "eigenstate: out of memory\\n"); exit(2); }');
  L.push('                        arena = grown; arena_cap *= 2;');
  L.push('                    }');
  L.push('                    arena[arena_n].box = copy; arena[arena_n].best = best;');
  L.push('                    eig_heap_push(&heap, best, arena_n);');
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
  // A certificate with no incumbent has no finite gap, and `JSON.stringify`
  // writes that as `null` — the reference's own text. Printing `Infinity` here
  // produced a record no JSON parser could read (docs/ESIR-v0.2.md §1.47); the
  // native emitter has always gone through `eig_json_f64`, which is where the
  // rule comes from.
  L.push('        if (isfinite(gap)) fputs(gaptext, stdout); else fputs("null", stdout);');
  L.push(`        fputs(${cLit(',"boxes":')}, stdout); printf("%zu", boxes);`);
  L.push(`        fputs(${cLit(',"splits":')}, stdout); printf("%zu", splits);`);
  L.push(`        fputs(${cLit(',"evaluated":')}, stdout); printf("%zu", evaluated);`);
  L.push(`        fputs(${cLit(',"remaining":')}, stdout); printf("%zu", heap.n);`);
  L.push(`        fputs(${cLit(',"pruned_by_bound":')}, stdout); printf("%zu", pruned_by_bound);`);
  L.push(`        fputs(${cLit(',"pruned_infeasible":')}, stdout); printf("%zu", pruned_infeasible);`);
  L.push(`        fputs(${cLit(',"narrowed":')}, stdout); printf("%zu", narrowed);`);
  L.push(`        fputs(${cLit(',"revised":')}, stdout); printf("%zu", revised);`);
  // Which constraints have an inverse rule and which narrow by bisection only
  // (docs/ESIR-v0.2.md §1.48): a static list, emitted as data.
  L.push(`        fputs(${cLit(`${',"narrowing":' + narrowingJson}`)}, stdout);`);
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
  // The record half of a constrained search: which checks the returned
  // configuration satisfies, and how each was established. A certified search
  // only ever returns a configuration that passed every predicate, because
  // admissibility is decided before the objective is evaluated — but the
  // sentence and the classification are part of the record's shape, and an
  // engine that omits them reports a different row for the same certificate.
  L.push(`            fputs(${cLit('},"constraint_results":[')}, stdout);`);
  if (constraintPredicates.length === 0) {
    L.push(`            fputs(${cLit('],"classification":{}}')}, stdout);`);
  } else {
    constraintPredicates.forEach(({ name: cname, c, ci }, i) => {
      if (i > 0) L.push('            fputc(\',\', stdout);');
      L.push(`            fputs(${cLit(`{"constraint":${JSON.stringify(cname)},"origin":${JSON.stringify(c.origin || 'constraint')},"checks":[`)}, stdout);`);
      c.predicates.forEach((pred, k) => {
        if (k > 0) L.push('            fputc(\',\', stdout);');
        L.push(`            { int sat = eig_check_${idx}_${ci}_${k}(&inc_cfg${profValue});`);
        L.push(`              fputs(${cLit(`{"check":${JSON.stringify(pred.text)},"satisfied":`)}, stdout);`);
        L.push('              fputs(sat ? "true" : "false", stdout);');
        L.push(`              fputc('}', stdout); }`);
      });
      const conj = c.predicates.map((_, k) => `eig_check_${idx}_${ci}_${k}(&inc_cfg${profValue})`).join(' && ') || '1';
      L.push(`            fputs(${cLit('],"allSatisfied":')}, stdout);`);
      L.push(`            fputs((${conj}) ? "true" : "false", stdout);`);
      L.push(`            fputs(${cLit(',"reused":false,"evidenceKind":"runtime_check"}')}, stdout);`);
    });
    L.push(`            fputs(${cLit('],"classification":{')}, stdout);`);
    [...new Set(constraintPredicates.map(({ name }) => name))].forEach((cname, i) => {
      if (i > 0) L.push('            fputc(\',\', stdout);');
      L.push(`            fputs(${cLit(`${JSON.stringify(cname)}:"runtime_check"`)}, stdout);`);
    });
    L.push(`            fputs(${cLit('}}')}, stdout);`);
  }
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
