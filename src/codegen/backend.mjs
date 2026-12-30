// Eigenstate — the Backend interface (ARCHITECTURE-v1 §7, "Replace" row 2).
//
// `rustc` used to be "the" backend, named directly by the CLI in three
// places (compile, measure, doctor) with the C backend bolted on beside it
// and a dynamic import to reach it. §7 replaces that with `backend = rust`
// as the *reference bootstrap backend* behind one interface:
//
//   descriptor = { name, supportKey, emit(ast, opts), build(src, opts),
//                  detect(), profiles }
//
// `emit` lowers a checked AST to source text, `build` compiles that source
// to a binary, `detect` reports the toolchain (null when unavailable), and
// `supportKey` selects this backend's record in ESIR's `BACKEND_SUPPORT`
// (`ir.support[supportKey]`). The CLI, the measurement driver and the
// conformance kit (`tests/backend_conformance.test.mjs`) all reach backends
// through these descriptors, so a third backend joins by adding one entry
// here and one record in `src/esir.mjs` — the §9 trigger for an independent
// machine-code backend ("a `Backend` interface exercised by a second in-tree
// backend") is this module.
//
// The concrete emitters/builders keep their existing `compileRust` /
// `compileC` / `compileNative` exports: descriptors wrap them, they are not
// replaced by them.

import { compileRust } from './rust.mjs';
import { compileC as emitC } from './c.mjs';
import {
  compileNative, compileC as buildC, detectRustc, detectCc,
  RUST_FOOTPRINT_PROFILES, C_FOOTPRINT_PROFILES,
} from './native.mjs';

export const BACKENDS = Object.freeze({
  rust: Object.freeze({
    name: 'rust',
    supportKey: 'native',
    emit: (ast, options = {}) => compileRust(ast, options),
    build: (source, options = {}) => compileNative(source, options),
    detect: () => detectRustc(),
    profiles: RUST_FOOTPRINT_PROFILES,
  }),
  c: Object.freeze({
    name: 'c',
    supportKey: 'c',
    emit: (ast, options = {}) => emitC(ast, options),
    build: (source, options = {}) => buildC(source, options),
    detect: () => detectCc(),
    profiles: C_FOOTPRINT_PROFILES,
  }),
});

/** The backend names, in declaration order (deterministic for messages). */
export function backendNames() {
  return Object.keys(BACKENDS);
}

/**
 * Resolve a `--backend` value to its descriptor. The default (no flag) is
 * the reference bootstrap backend, `rust`.
 */
export function backendByName(name) {
  const key = name || 'rust';
  const hit = BACKENDS[key];
  if (!hit) {
    throw new Error(`unknown backend '${key}'; available backends: ${backendNames().join(', ')}`);
  }
  return hit;
}
