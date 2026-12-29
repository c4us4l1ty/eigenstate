#!/usr/bin/env node
// Run Cargo with a system toolchain or the npm-distributed @rustbin packages.
// Arguments are forwarded unchanged; the caller controls the working directory.
import { spawnSync } from 'node:child_process';
import { cargoEnvironment, detectCargo, detectRustc } from '../src/codegen/native.mjs';

const cargo = detectCargo();
const rust = detectRustc();
if (!cargo || !rust) {
  console.error('No Rust/Cargo toolchain found. Run `npm install` to install the @rustbin Cargo, rustc, and rust-std packages.');
  process.exit(1);
}

const result = spawnSync(cargo.cargo, process.argv.slice(2), {
  cwd: process.cwd(),
  env: cargoEnvironment(rust),
  stdio: 'inherit',
});
if (result.error) {
  console.error(`Could not start Cargo: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  console.error(`Cargo terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
