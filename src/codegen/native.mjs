// Eigenstate — Native compiler driver
// Compiles generated Rust source to a standalone binary using @rustbin/rustc
// (the npm-distributed Rust toolchain). This is the "Rust as bootstrap, CI
// as compiler" path: Rust compiles Eigenstate's native backend.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

// Locate the @rustbin rustc binary, its sysroot, and the rust-std lib path.
function locateRustc() {
  const base = join(REPO_ROOT, 'node_modules', '@rustbin');
  if (!existsSync(base)) return null;

  let rustcBin = null;
  let sysroot = null;
  let stdRoot = null;

  for (const entry of readdirSync(base)) {
    if (entry.startsWith('rustc-')) {
      rustcBin = join(base, entry, 'rustc', 'bin', 'rustc');
      sysroot = join(base, entry, 'rustc');
    }
    if (entry.startsWith('rust-std-')) {
      stdRoot = findRustStdLib(join(base, entry));
    }
  }

  if (!rustcBin || !existsSync(rustcBin)) return null;
  return { rustc: rustcBin, sysroot, stdRoot };
}

function findRustStdLib(root) {
  if (!existsSync(root)) return null;
  // rust-std-<ver>/rust-std-<target>/lib/rustlib/<target>/lib
  const subdirs = readdirSync(root).filter((d) =>
    d.startsWith('rust-std-') || (existsSync(join(root, d)) && !d.startsWith('.'))
  );
  for (const sub of subdirs) {
    const libDir = join(root, sub, 'lib', 'rustlib', 'x86_64-unknown-linux-gnu', 'lib');
    if (existsSync(libDir)) return libDir;
  }
  const flat = join(root, 'lib', 'rustlib', 'x86_64-unknown-linux-gnu', 'lib');
  if (existsSync(flat)) return flat;
  return null;
}

export function compileNative(rustSrc, options = {}) {
  const out = options.out || 'eigenstate-bin';
  const info = locateRustc();
  if (!info) {
    throw new Error(
      'No Rust toolchain found. Install it with:\n' +
      '  npm install @rustbin/rustc-1.88.0-x86_64-unknown-linux-gnu ' +
      '@rustbin/rust-std-1.88.0-x86_64-unknown-linux-gnu'
    );
  }

  const tmpDir = join(REPO_ROOT, '.build');
  if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
  const srcPath = join(tmpDir, `${out}.rs`);
  writeFileSync(srcPath, rustSrc);

  const args = [`--sysroot`, info.sysroot];
  if (info.stdRoot) args.push(`-L`, info.stdRoot);
  args.push(srcPath, `-o`, out);

  execFileSync(info.rustc, args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const bytes = existsSync(out) ? statSync(out).size : 0;

  let rustcVersion = 'unknown';
  try {
    rustcVersion = execFileSync(info.rustc, ['--version'], { encoding: 'utf8' }).trim();
  } catch { /* ignore */ }

  return {
    binary: resolve(REPO_ROOT, out),
    bytes,
    rustcVersion,
    source: srcPath,
  };
}
