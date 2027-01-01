// Eigenstate — the C backend's half of a store (docs/ESIR-v0.2.md §1.23).
//
// `src/store.mjs` owns the chain rule and the Rust backend re-implements it from
// the same description; this module is that implementation for C, and it is here
// rather than inline in `src/codegen/c.mjs` for the reason the certify prelude is
// in `c_certify.mjs`: the emitted text is long enough to review as text, and
// mixing it into the walk makes the walk unreadable.
//
// What it must be, and why each part is a parity surface:
//
//   * FNV-1a 32-bit over `prev|name-hex|tag|payload`, eight lowercase hex digits.
//     A second implementation of a digest is a second chain: a byte-for-byte
//     identical log (`tests/persistence.test.mjs`) is the only evidence that the
//     two are the same function.
//   * The same four failure sentences, in the same order (shape, link, digest):
//     `unreadable record`, `the chain does not link`, `an edit was detected`, and
//     the "written by a different program" refusal at open. The interpreter and
//     the Rust binary are held to the identical lines, so a wording change here
//     is a test failure and not a surprise.
//   * A store is opened once, **before** the user's `main` body runs, in
//     declaration order — the interpreter binds stores before it runs anything and
//     the emitted Rust pre-initialises them at the top of `main`. A log that does
//     not verify therefore stops the program with one sentence and no output of
//     its own, which is the property that made the interpreter's old
//     "report the error and keep going" behaviour a divergence.
//
// `--store <dir>` is baked in at compile time, exactly as it is for the Rust
// backend: the binary carries the path, not the caller.
import { STORE_ENCODING } from '../store.mjs';

/** Emit the C text for the stores of one program, or null when there are none. */
export function storeSupport({ stores, storeDir, ident, seedExpr }) {
  if (!stores || stores.length === 0) return null;
  const dir = storeDir ? `"${cString(String(storeDir))}"` : 'NULL';
  const state = (st) => `EIG_STORE_${ident(st.name)}`;
  const preamble = [];
  const definitions = [];

  preamble.push('/* ---- stores (src/store.mjs: the chain rule every engine implements) ---- */');
  preamble.push(`static const char *EIG_STORE_GENESIS = "--------"; /* ${STORE_ENCODING} */`);
  preamble.push('typedef struct { char **lines; size_t count; size_t cap; char prev[9]; int ready; } EigStore;');
  preamble.push('static void eig_store_fail(const char *msg) { fprintf(stderr, "%s\\n", msg); exit(1); }');
  preamble.push('static void eig_store_oom(void) { eig_store_fail("store: out of memory"); }');
  preamble.push('static char *eig_store_strdup(const char *s) {');
  preamble.push('    size_t n = strlen(s) + 1;');
  preamble.push('    char *r = (char *)malloc(n);');
  preamble.push('    if (!r) eig_store_oom();');
  preamble.push('    memcpy(r, s, n);');
  preamble.push('    return r;');
  preamble.push('}');
  preamble.push('static void eig_store_hex(const char *s, char *out) {');
  preamble.push('    static const char *digits = "0123456789abcdef";');
  preamble.push('    size_t n = 0;');
  preamble.push('    for (const unsigned char *p = (const unsigned char *)s; *p != 0; ++p) {');
  preamble.push('        out[n++] = digits[*p >> 4];');
  preamble.push('        out[n++] = digits[*p & 0x0f];');
  preamble.push('    }');
  preamble.push('    out[n] = 0;');
  preamble.push('}');
  preamble.push('static uint32_t eig_store_fnv1a32(const char *text) {');
  preamble.push('    uint32_t h = 2166136261u;');
  preamble.push('    for (const unsigned char *p = (const unsigned char *)text; *p != 0; ++p) {');
  preamble.push('        h ^= (uint32_t)(*p);');
  preamble.push('        h *= 16777619u;');
  preamble.push('    }');
  preamble.push('    return h;');
  preamble.push('}');
  preamble.push('static void eig_store_digest(const char *prev, const char *namehex, const char *tag, const char *payload, char *out) {');
  preamble.push('    size_t need = strlen(prev) + strlen(namehex) + strlen(tag) + strlen(payload) + 4;');
  preamble.push('    char *text = (char *)malloc(need);');
  preamble.push('    if (!text) eig_store_oom();');
  preamble.push('    snprintf(text, need, "%s|%s|%s|%s", prev, namehex, tag, payload);');
  preamble.push('    snprintf(out, 9, "%08x", (unsigned)eig_store_fnv1a32(text));');
  preamble.push('    free(text);');
  preamble.push('}');
  preamble.push('static void eig_store_append(EigStore *st, char *line) {');
  preamble.push('    if (st->count == st->cap) {');
  preamble.push('        size_t cap = st->cap ? st->cap * 2 : 8;');
  preamble.push('        char **grown = (char **)realloc(st->lines, cap * sizeof(char *));');
  preamble.push('        if (!grown) eig_store_oom();');
  preamble.push('        st->lines = grown;');
  preamble.push('        st->cap = cap;');
  preamble.push('    }');
  preamble.push('    st->lines[st->count++] = line;');
  preamble.push('}');
  preamble.push('static void eig_store_seed(EigStore *st, const char *name, const char *tag, const char *payload) {');
  preamble.push('    size_t nlen = strlen(name);');
  preamble.push('    char *namehex = (char *)malloc(2 * nlen + 1);');
  preamble.push('    size_t need = 9 + 1 + 8 + 1 + 2 * nlen + 1 + strlen(tag) + 1 + strlen(payload) + 1;');
  preamble.push('    char *line = (char *)malloc(need);');
  preamble.push('    char digest[9];');
  preamble.push('    if (!namehex || !line) eig_store_oom();');
  preamble.push('    eig_store_hex(name, namehex);');
  preamble.push('    eig_store_digest(st->prev, namehex, tag, payload, digest);');
  preamble.push('    snprintf(line, need, "%s %s %s %s %s", digest, st->prev, namehex, tag, payload);');
  preamble.push('    memcpy(st->prev, digest, 9);');
  preamble.push('    free(namehex);');
  preamble.push('    eig_store_append(st, line);');
  preamble.push('}');
  preamble.push('static void eig_store_seed_str(EigStore *st, const char *name, const char *value) {');
  preamble.push('    char *hex = (char *)malloc(2 * strlen(value) + 1);');
  preamble.push('    if (!hex) eig_store_oom();');
  preamble.push('    eig_store_hex(value, hex);');
  preamble.push('    eig_store_seed(st, name, "str", hex);');
  preamble.push('    free(hex);');
  preamble.push('}');
  preamble.push('static void eig_store_seed_int(EigStore *st, const char *name, long long value) {');
  preamble.push('    char buf[32];');
  preamble.push('    snprintf(buf, sizeof buf, "%lld", value);');
  preamble.push('    eig_store_seed(st, name, "int", buf);');
  preamble.push('}');
  preamble.push('static void eig_store_seed_bool(EigStore *st, const char *name, bool value) {');
  preamble.push('    eig_store_seed(st, name, "bool", value ? "true" : "false");');
  preamble.push('}');
  // The four failure sentences. Each is built into one buffer so the line the
  // binary prints is one line, like the interpreter's and Rust's.
  preamble.push('static int eig_store_is_digest(const char *s) {');
  preamble.push('    if (strlen(s) != 8) return 0;');
  preamble.push('    for (int i = 0; i < 8; ++i) {');
  preamble.push('        if (!((s[i] >= \'0\' && s[i] <= \'9\') || (s[i] >= \'a\' && s[i] <= \'f\'))) return 0;');
  preamble.push('    }');
  preamble.push('    return 1;');
  preamble.push('}');
  preamble.push('static void eig_store_verify(const char *name, char **lines, size_t count, char *head) {');
  preamble.push('    char prev[9];');
  preamble.push('    char msg[8192];');
  preamble.push('    memcpy(prev, EIG_STORE_GENESIS, 9);');
  preamble.push('    for (size_t i = 0; i < count; ++i) {');
  preamble.push('        char copy[4096];');
  preamble.push('        char *parts[6];');
  preamble.push('        size_t np = 0;');
  preamble.push('        char digest[9];');
  preamble.push('        snprintf(copy, sizeof copy, "%s", lines[i]);');
  preamble.push('        /* `trim().split(\' \')`: trim the ends, then split on single spaces. */');
  preamble.push('        char *start = copy;');
  preamble.push('        while (*start == \' \' || *start == \'\\t\' || *start == \'\\r\' || *start == \'\\n\') start++;');
  preamble.push('        char *end = start + strlen(start);');
  preamble.push('        while (end > start && (end[-1] == \' \' || end[-1] == \'\\t\' || end[-1] == \'\\r\' || end[-1] == \'\\n\')) *--end = 0;');
  preamble.push('        char *p = start;');
  preamble.push('        for (;;) {');
  preamble.push('            if (np < 5) parts[np] = p;');
  preamble.push('            np++;');
  preamble.push('            char *sp = strchr(p, \' \');');
  preamble.push('            if (!sp) break;');
  preamble.push('            *sp = 0;');
  preamble.push('            p = sp + 1;');
  preamble.push('        }');
  preamble.push('        /* Shape first, then the link, then the digest: the interpreter\'s');
  preamble.push('           order, so a garbage line is `unreadable` in every engine rather');
  preamble.push('           than `an edit` in one of them. */');
  preamble.push('        bool shape = np == 5 && eig_store_is_digest(parts[0])');
  preamble.push('            && (strcmp(parts[1], EIG_STORE_GENESIS) == 0 || eig_store_is_digest(parts[1]))');
  preamble.push('            && (strcmp(parts[3], "int") == 0 || strcmp(parts[3], "bool") == 0 || strcmp(parts[3], "str") == 0);');
  preamble.push('        if (!shape) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': unreadable record at record %zu", name, i + 1);');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('        if (strcmp(parts[1], prev) != 0) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': the chain does not link (record %zu follows \'%s\', not \'%s\') at record %zu",');
  preamble.push('                name, i + 1, prev, parts[1], i + 1);');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('        for (char *q = parts[2]; *q; ++q) if (*q >= \'A\' && *q <= \'F\') *q = (char)(*q - \'A\' + \'a\');');
  preamble.push('        eig_store_digest(parts[1], parts[2], parts[3], parts[4], digest);');
  preamble.push('        if (strcmp(digest, parts[0]) != 0) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': an edit was detected at record %zu", name, i + 1);');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('        memcpy(prev, digest, 9);');
  preamble.push('    }');
  preamble.push('    memcpy(head, prev, 9);');
  preamble.push('}');
  preamble.push('static size_t eig_store_read(const char *path, const char *name, char ***out) {');
  preamble.push('    char msg[8192];');
  preamble.push('    FILE *f = fopen(path, "r");');
  preamble.push('    *out = NULL;');
  preamble.push('    if (!f) {');
  preamble.push('        if (errno == ENOENT) return 0;');
  preamble.push('        snprintf(msg, sizeof msg, "store \'%s\': cannot read %s: %s", name, path, strerror(errno));');
  preamble.push('        eig_store_fail(msg);');
  preamble.push('    }');
  preamble.push('    char **lines = NULL;');
  preamble.push('    size_t count = 0;');
  preamble.push('    size_t cap = 0;');
  preamble.push('    char buf[4096];');
  preamble.push('    while (fgets(buf, sizeof buf, f) != NULL) {');
  preamble.push('        size_t len = strlen(buf);');
  preamble.push('        if (len > 0 && buf[len - 1] == \'\\n\') buf[len - 1] = 0;');
  preamble.push('        char *t = buf;');
  preamble.push('        while (*t == \' \' || *t == \'\\t\' || *t == \'\\r\') t++;');
  preamble.push('        if (*t == 0) continue;');
  preamble.push('        if (count == cap) {');
  preamble.push('            size_t next = cap ? cap * 2 : 8;');
  preamble.push('            char **grown = (char **)realloc(lines, next * sizeof(char *));');
  preamble.push('            if (!grown) eig_store_oom();');
  preamble.push('            lines = grown;');
  preamble.push('            cap = next;');
  preamble.push('        }');
  preamble.push('        lines[count++] = eig_store_strdup(buf);');
  preamble.push('    }');
  preamble.push('    if (ferror(f)) {');
  preamble.push('        /* An open that succeeds but cannot be read (a directory) is the');
  preamble.push('           same sentence as an unreadable file. */');
  preamble.push('        int err = errno;');
  preamble.push('        fclose(f);');
  preamble.push('        snprintf(msg, sizeof msg, "store \'%s\': cannot read %s: %s", name, path, strerror(err ? err : EISDIR));');
  preamble.push('        eig_store_fail(msg);');
  preamble.push('    }');
  preamble.push('    fclose(f);');
  preamble.push('    *out = lines;');
  preamble.push('    return count;');
  preamble.push('}');
  preamble.push('static void eig_store_mkdir_p(const char *dir, const char *name) {');
  preamble.push('    char msg[8192];');
  preamble.push('    char tmp[4096];');
  preamble.push('    snprintf(tmp, sizeof tmp, "%s", dir);');
  preamble.push('    for (char *p = tmp + 1; *p; ++p) {');
  preamble.push('        if (*p != \'/\') continue;');
  preamble.push('        *p = 0;');
  preamble.push('        if (mkdir(tmp, 0777) != 0 && errno != EEXIST) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': cannot create %s: %s", name, dir, strerror(errno));');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('        *p = \'/\';');
  preamble.push('    }');
  preamble.push('    if (mkdir(tmp, 0777) != 0) {');
  preamble.push('        if (errno != EEXIST) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': cannot create %s: %s", name, dir, strerror(errno));');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('        /* A path that exists and is not a directory cannot hold a log. */');
  preamble.push('        struct stat info;');
  preamble.push('        if (stat(tmp, &info) != 0 || !S_ISDIR(info.st_mode)) {');
  preamble.push('            snprintf(msg, sizeof msg, "store \'%s\': cannot create %s: %s", name, dir, strerror(EEXIST));');
  preamble.push('            eig_store_fail(msg);');
  preamble.push('        }');
  preamble.push('    }');
  preamble.push('}');
  preamble.push('static void eig_store_write(const char *path, const char *name, EigStore *st) {');
  preamble.push('    char msg[8192];');
  preamble.push('    FILE *f = fopen(path, "w");');
  preamble.push('    if (!f) {');
  preamble.push('        snprintf(msg, sizeof msg, "store \'%s\': cannot write %s: %s", name, path, strerror(errno));');
  preamble.push('        eig_store_fail(msg);');
  preamble.push('    }');
  preamble.push('    for (size_t i = 0; i < st->count; ++i) fprintf(f, "%s\\n", st->lines[i]);');
  preamble.push('    fclose(f);');
  preamble.push('}');
  preamble.push('static void eig_store_open(EigStore *st, const char *name, const char *dir, const char *const *seed_names, size_t seed_count) {');
  preamble.push('    char msg[8192];');
  preamble.push('    if (dir == NULL) return;');
  preamble.push('    char path[4096];');
  preamble.push('    snprintf(path, sizeof path, "%s/%s.log", dir, name);');
  preamble.push('    struct stat info;');
  preamble.push('    if (stat(path, &info) == 0) {');
  preamble.push('        char **existing = NULL;');
  preamble.push('        size_t count = eig_store_read(path, name, &existing);');
  preamble.push('        char head[9];');
  preamble.push('        eig_store_verify(name, existing, count, head);');
  preamble.push('        for (size_t i = 0; i < seed_count; ++i) {');
  preamble.push('            if (i >= count || strcmp(existing[i], st->lines[i]) != 0) {');
  preamble.push('                snprintf(msg, sizeof msg, "store \'%s\': the log at %s was written by a different program (record %zu is \'%s\' here and not in the file) \u2014 delete the file to start over",');
  preamble.push('                    name, path, i + 1, seed_names[i]);');
  preamble.push('                eig_store_fail(msg);');
  preamble.push('            }');
  preamble.push('        }');
  preamble.push('        /* The file is the log: the seeds were only the first run\'s writing. */');
  preamble.push('        for (size_t i = 0; i < st->count; ++i) free(st->lines[i]);');
  preamble.push('        free(st->lines);');
  preamble.push('        st->lines = existing;');
  preamble.push('        st->count = count;');
  preamble.push('        st->cap = count;');
  preamble.push('        memcpy(st->prev, head, 9);');
  preamble.push('        return;');
  preamble.push('    }');
  preamble.push('    eig_store_mkdir_p(dir, name);');
  preamble.push('    eig_store_write(path, name, st);');
  preamble.push('}');
  preamble.push('static int64_t eig_store_head(EigStore *st, const char *name, const char *dir) {');
  preamble.push('    char head[9];');
  preamble.push('    if (dir != NULL) {');
  preamble.push('        char path[4096];');
  preamble.push('        snprintf(path, sizeof path, "%s/%s.log", dir, name);');
  preamble.push('        char **existing = NULL;');
  preamble.push('        size_t count = eig_store_read(path, name, &existing);');
  preamble.push('        eig_store_verify(name, existing, count, head);');
  preamble.push('        for (size_t i = 0; i < count; ++i) free(existing[i]);');
  preamble.push('        free(existing);');
  preamble.push('    } else {');
  preamble.push('        eig_store_verify(name, st->lines, st->count, head);');
  preamble.push('    }');
  preamble.push('    if (strcmp(head, EIG_STORE_GENESIS) == 0) return 0;');
  preamble.push('    return (int64_t)strtoll(head, NULL, 16);');
  preamble.push('}');
  preamble.push('');

  // Per store: its state, its seed names, and the two entry points the program
  // calls. Declared here, defined below the user's functions, because the seed
  // expressions may call them.
  for (const st of stores) {
    const sym = state(st);
    preamble.push(`static EigStore ${sym};`);
    preamble.push(`static const char *const ${sym}_dir = ${dir};`);
    preamble.push(`static const char *const ${sym}_seed_names[] = { ${st.records.map((r) => `"${cString(r.name)}"`).join(', ') || 'NULL'} };`);
    preamble.push(`static void ${sym}_init(void);`);
    preamble.push(`static int64_t ${sym}_replay(void);`);
  }
  preamble.push('');

  for (const st of stores) {
    const sym = state(st);
    definitions.push(`static void ${sym}_init(void) {`);
    definitions.push(`    if (${sym}.ready) return;`);
    definitions.push(`    ${sym}.ready = 1;`);
    definitions.push(`    memcpy(${sym}.prev, EIG_STORE_GENESIS, 9);`);
    for (const rec of st.records) {
      const value = seedExpr(rec);
      if (rec.type === 'str') definitions.push(`    eig_store_seed_str(&${sym}, "${cString(rec.name)}", ${value});`);
      else if (rec.type === 'bool') definitions.push(`    eig_store_seed_bool(&${sym}, "${cString(rec.name)}", (${value}));`);
      else definitions.push(`    eig_store_seed_int(&${sym}, "${cString(rec.name)}", (long long)(${value}));`);
    }
    definitions.push(`    eig_store_open(&${sym}, "${cString(st.name)}", ${sym}_dir, ${sym}_seed_names, ${st.records.length});`);
    definitions.push('}');
    definitions.push(`static int64_t ${sym}_replay(void) {`);
    definitions.push(`    ${sym}_init();`);
    definitions.push(`    return eig_store_head(&${sym}, "${cString(st.name)}", ${sym}_dir);`);
    definitions.push('}');
  }
  definitions.push('');

  return { preamble, definitions };
}

/** A C string literal body: the one place escaping happens (mirrors c.mjs). */
function cString(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}
