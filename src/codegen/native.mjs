// Eigenstate — Native compiler driver
// Compiles generated Rust source to a standalone binary.
//
// Toolchain resolution, in order:
//   1. a system `rustc` on PATH (the normal case on a Rust machine), unless
//      `EIGENSTATE_RUSTBIN=1` explicitly selects the npm toolchain;
//   2. the `@rustbin` npm-distributed compiler in node_modules (the
//      bootstrap path used in CI and in this repository's tests).
//
// Output paths: `--out` may be absolute or relative to `cwd` (the repo
// root by default). Generated sources are written to a fresh temporary
// directory under `.build/` and their paths are returned for inspection.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

// Footprint profiles are build configurations, not performance claims. The
// measurement driver records the selected profile alongside every timing and
// size so a smaller binary cannot be compared with a different workload or
// linkage definition by accident.
export const RUST_FOOTPRINT_PROFILES = Object.freeze({
  default: Object.freeze({ optLevel: 2, flags: Object.freeze([]) }),
  strip: Object.freeze({ optLevel: 2, flags: Object.freeze(['-Cstrip=symbols']) }),
  lto: Object.freeze({ optLevel: 3, flags: Object.freeze(['-Clto=fat']) }),
  abort: Object.freeze({ optLevel: 2, flags: Object.freeze(['-Cpanic=abort']) }),
  small: Object.freeze({ optLevel: 'z', flags: Object.freeze(['-Cpanic=abort', '-Cstrip=symbols', '-Clto=fat']) }),
});

export const C_FOOTPRINT_PROFILES = Object.freeze({
  default: Object.freeze({ optLevel: 2, flags: Object.freeze([]) }),
  strip: Object.freeze({ optLevel: 2, flags: Object.freeze(['-s']) }),
  lto: Object.freeze({ optLevel: 3, flags: Object.freeze(['-flto']) }),
  small: Object.freeze({ optLevel: 1, flags: Object.freeze(['-s', '-flto', '-fno-ident']) }),
});

function footprintProfile(backend, name) {
  const profiles = backend === 'c' ? C_FOOTPRINT_PROFILES : RUST_FOOTPRINT_PROFILES;
  const profile = profiles[name || 'default'];
  if (!profile) {
    throw new Error(`unknown ${backend} footprint profile '${name}'; available: ${Object.keys(profiles).join(', ')}`);
  }
  return profile;
}

function tryRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status === 0) return r.stdout || '';
  return null;
}

function hostTripleOf(rustc) {
  const v = tryRun(rustc, ['-vV']);
  if (v) {
    const m = v.match(/^host:\s*(\S+)/m);
    if (m) return m[1];
  }
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
}

function locateRustbin() {
  const base = join(REPO_ROOT, 'node_modules', '@rustbin');
  if (!existsSync(base)) return null;
  let rustcBin = null;
  let sysroot = null;
  let stdPkgRoot = null;
  for (const entry of readdirSync(base)) {
    if (entry.startsWith('rustc-')) {
      rustcBin = join(base, entry, 'rustc', 'bin', 'rustc');
      sysroot = join(base, entry, 'rustc');
    }
    if (entry.startsWith('rust-std-')) stdPkgRoot = join(base, entry);
  }
  if (!rustcBin || !existsSync(rustcBin)) return null;
  const triple = hostTripleOf(rustcBin);
  let stdRoot = null;
  if (stdPkgRoot) {
    const candidates = [
      join(stdPkgRoot, `rust-std-${triple}`, 'lib', 'rustlib', triple, 'lib'),
      join(stdPkgRoot, 'lib', 'rustlib', triple, 'lib'),
    ];
    // One more level of nesting is possible depending on package layout.
    for (const sub of readdirSync(stdPkgRoot)) {
      candidates.push(join(stdPkgRoot, sub, 'lib', 'rustlib', triple, 'lib'));
    }
    stdRoot = candidates.find((c) => existsSync(c)) || null;
  }
  return { rustc: rustcBin, sysroot, stdRoot, via: '@rustbin' };
}

export function detectRustc() {
  // CI can opt into the npm-distributed toolchain explicitly.  This matters on
  // hosted runners that already have a system Rust installation: silently
  // preferring PATH would make the CI evidence describe a different compiler.
  if (process.env.EIGENSTATE_RUSTBIN !== '1') {
    const version = tryRun('rustc', ['--version']);
    if (version) {
      return { rustc: 'rustc', sysroot: null, stdRoot: null, via: 'PATH', version: version.trim() };
    }
  }
  const rb = locateRustbin();
  if (rb) {
    const v = tryRun(rb.rustc, ['--version']);
    return { ...rb, version: v ? v.trim() : 'unknown' };
  }
  return null;
}

function locateRustbinCargo() {
  const base = join(REPO_ROOT, 'node_modules', '@rustbin');
  if (!existsSync(base)) return null;
  for (const entry of readdirSync(base).sort()) {
    if (!entry.startsWith('cargo-')) continue;
    const candidate = join(base, entry, 'cargo', 'bin', 'cargo');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Find Cargo on PATH/CARGO, or in the npm-distributed @rustbin packages. */
export function detectCargo() {
  if (process.env.EIGENSTATE_RUSTBIN !== '1') {
    const configured = process.env.CARGO || 'cargo';
    const version = tryRun(configured, ['--version']);
    if (version) {
      return { cargo: configured, version: version.trim(), via: configured === 'cargo' ? 'PATH' : 'CARGO' };
    }
  }
  const cargo = locateRustbinCargo();
  if (!cargo) return null;
  const v = tryRun(cargo, ['--version']);
  return { cargo, version: v ? v.trim() : 'unknown', via: '@rustbin' };
}

/**
 * Environment for a Cargo child process. The npm rustc and rust-std packages
 * are separate installations, so Cargo needs the same explicit sysroot and
 * library search path used by compileNative below.
 */
export function cargoEnvironment(rust = detectRustc()) {
  const env = { ...process.env };
  if (!rust) return env;
  env.RUSTC = rust.rustc;
  if (rust.via === '@rustbin') {
    env.RUSTDOC = join(dirname(rust.rustc), 'rustdoc');
    env.RUSTFLAGS = [
      process.env.RUSTFLAGS,
      rust.sysroot ? `--sysroot ${rust.sysroot}` : '',
      rust.stdRoot ? `-L ${rust.stdRoot}` : '',
    ].filter(Boolean).join(' ');
  }
  return env;
}

// rustc takes the crate name from the *file stem*, and a crate name may only
// contain identifier characters. `--out my.tool` or `--out v1.2/bin` therefore
// used to fail with "invalid character '.' in crate name" — the output path was
// fine, the scratch source name was not. The path is sanitized to an identifier
// (and can never start with a digit, which rustc also refuses).
function sanitizeStem(name) {
  const cleaned = basename(name)
    .replace(/\.rs$/, '')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/^[^A-Za-z_]+/, 'eig_');
  return cleaned || 'eigenstate_bin';
}

export function compileNative(rustSrc, options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : REPO_ROOT;
  const out = options.out || 'eigenstate-bin';
  const outPath = isAbsolute(out) ? out : resolve(cwd, out);
  const profileName = options.profile || 'default';
  const profile = footprintProfile('rust', profileName);
  const optLevel = options.optLevel ?? profile.optLevel;

  // A missing output directory used to reach the user as rustc's
  // "couldn't create a temp dir: No such file or directory" — a sentence about
  // the compiler's scratch space, not about the path that was asked for. The
  // path is checked here, so the message names what is actually missing.
  const outDir = dirname(outPath);
  if (!existsSync(outDir)) {
    throw new Error(`cannot write ${outPath}: the directory ${outDir} does not exist`);
  }

  const info = detectRustc();
  if (!info) {
    throw new Error(
      'No Rust toolchain found. Install Rust (https://rustup.rs), or run:\n' +
      '  npm install @rustbin/rustc-1.88.0-x86_64-unknown-linux-gnu @rustbin/rust-std-1.88.0-x86_64-unknown-linux-gnu');
  }

  const buildRoot = join(cwd, '.build');
  mkdirSync(buildRoot, { recursive: true });
  const tmpDir = mkdtempSync(join(buildRoot, 'es-build-'));
  const srcPath = join(tmpDir, `${sanitizeStem(out)}.rs`);
  writeFileSync(srcPath, rustSrc);

  const args = [];
  if (info.sysroot) args.push('--sysroot', info.sysroot);
  if (info.stdRoot) args.push('-L', info.stdRoot);
  args.push(`-Copt-level=${optLevel}`, '-Cdebuginfo=0', ...profile.flags, srcPath, '-o', outPath);

  try {
    execFileSync(info.rustc, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString() : '';
    const stdout = e.stdout ? e.stdout.toString() : '';
    throw new Error(`rustc failed (${info.rustc}):\n${stderr || stdout || e.message}`);
  }

  const bytes = existsSync(outPath) ? statSync(outPath).size : 0;
  return {
    binary: outPath,
    bytes,
    profile: profileName,
    optLevel,
    flags: [...profile.flags],
    rustcVersion: info.version || 'unknown',
    toolchainVia: info.via,
    source: srcPath,
    sourceDir: tmpDir,
  };
}

// ---------------------------------------------------------------------------
// The C toolchain (second backend, `--backend c`)
// ---------------------------------------------------------------------------
//
// A second backend is only real if its binaries can be built and diffed against
// the interpreter, so the toolchain discovery lives here next to rustc's rather
// than in the emitter. Nothing is installed: if there is no C compiler on the
// machine the backend reports itself unavailable and `compile --backend c` says
// so, exactly as the Rust path does without a Rust toolchain.

/** Find a working C compiler, or null. */
export function detectCc() {
  for (const cc of [process.env.CC, 'cc', 'gcc', 'clang'].filter(Boolean)) {
    const v = tryRun(cc, ['--version']);
    if (v) return { cc, version: v.split('\n')[0].trim() };
  }
  return null;
}

/** Compile generated C source to a standalone binary. */
export function compileC(cSrc, options = {}) {
  const cwd = options.cwd ? resolve(options.cwd) : REPO_ROOT;
  const out = options.out || 'eigenstate-cbin';
  const outPath = isAbsolute(out) ? out : resolve(cwd, out);
  const profileName = options.profile || 'default';
  const profile = footprintProfile('c', profileName);
  const optLevel = options.optLevel ?? profile.optLevel;

  const outDir = dirname(outPath);
  if (!existsSync(outDir)) {
    throw new Error(`cannot write ${outPath}: the directory ${outDir} does not exist`);
  }
  const info = detectCc();
  if (!info) {
    throw new Error('No C compiler found. Install one (cc, gcc or clang), or set CC.');
  }

  const buildRoot = join(cwd, '.build');
  mkdirSync(buildRoot, { recursive: true });
  const tmpDir = mkdtempSync(join(buildRoot, 'es-cbuild-'));
  const srcPath = join(tmpDir, `${sanitizeStem(out)}.c`);
  writeFileSync(srcPath, cSrc);

  // `-lm` after the source, and `-std=c99` with `_GNU_SOURCE` off: `M_PI` is
  // available under the default dialect on glibc, but not strictly under c99, so
  // it is requested explicitly rather than left to the platform.
  const args = [`-std=c99`, `-D_POSIX_C_SOURCE=200809L`, `-O${optLevel}`, ...profile.flags, srcPath, '-o', outPath, '-lm'];
  try {
    execFileSync(info.cc, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString() : '';
    const stdout = e.stdout ? e.stdout.toString() : '';
    throw new Error(`${info.cc} failed (${info.cc}):\n${stderr || stdout || e.message}`);
  }

  const bytes = existsSync(outPath) ? statSync(outPath).size : 0;
  return { binary: outPath, bytes, profile: profileName, optLevel, flags: [...profile.flags], ccVersion: info.version, source: srcPath, sourceDir: tmpDir };
}
