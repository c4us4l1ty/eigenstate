// Eigenstate — resource measurement driver (M2, first slice).
//
// This module measures a program it actually ran. It does not infer energy,
// portability, or a calibrated cost model from a timer. Every number carries
// its method, and an unavailable measurement is null rather than a guess.

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { compileC, compileNative } from './codegen/native.mjs';

export const MEASUREMENT_VERSION = '0.1.0';

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function bytesOf(path) {
  try { return statSync(path).size; } catch { return null; }
}

function uniqueFiles(paths) {
  return [...new Set((paths || []).filter(Boolean).map((p) => resolve(p)))];
}

function sumFiles(paths) {
  let total = 0;
  for (const path of uniqueFiles(paths)) {
    const bytes = bytesOf(path);
    if (bytes === null) return null;
    total += bytes;
  }
  return total;
}

function fileRecords(paths) {
  return uniqueFiles(paths).map((path) => ({ path, bytes: bytesOf(path) }));
}

/**
 * The four footprint definitions from ARCHITECTURE-v1 §12. The caller supplies
 * the file manifest for runtime, static dependencies, and deployment assets;
 * an empty manifest is explicit, not a claim that the target has none.
 */
export function footprintDefinitions({
  binary,
  strippedBinary = null,
  runtimeFiles = null,
  staticFiles = null,
  deploymentFiles = null,
  runtimeAvailable = true,
  staticAvailable = true,
  deploymentAvailable = true,
} = {}) {
  const base = resolve(binary);
  const stripped = strippedBinary ? resolve(strippedBinary) : null;
  const executable = stripped || base;
  // null/undefined means that the caller did not supply a manifest. An empty
  // array is different: it explicitly declares that there are no such files.
  // The measurement driver passes availability separately when ldd could not
  // inspect the runtime, so an unavailable manifest can never become a
  // misleading measured total.
  const runtimeManifestAvailable = runtimeFiles !== null && runtimeFiles !== undefined && runtimeAvailable !== false;
  const staticManifestAvailable = staticFiles !== null && staticFiles !== undefined && staticAvailable !== false;
  const deploymentManifestAvailable = deploymentFiles !== null && deploymentFiles !== undefined && deploymentAvailable !== false;
  const runtime = uniqueFiles(runtimeFiles);
  const staticDeps = uniqueFiles(staticFiles);
  const deployment = uniqueFiles(deploymentFiles);
  const manifestAvailability = {
    runtime: runtimeManifestAvailable,
    static_dependencies: staticManifestAvailable,
    deployment: deploymentManifestAvailable,
  };
  const makeDefinition = (definition, files, manifestAvailable, method, unavailableMethod) => {
    const knownFiles = uniqueFiles(files);
    const bytes = manifestAvailable ? sumFiles(knownFiles) : null;
    return {
      definition,
      bytes,
      files: fileRecords(knownFiles),
      status: bytes === null ? 'unavailable' : 'measured',
      method: bytes === null ? unavailableMethod : method,
    };
  };
  const strippedAvailable = Boolean(stripped && bytesOf(executable) !== null);
  const definitions = [
    makeDefinition(
      'executable_only',
      stripped ? [executable] : [],
      strippedAvailable,
      'stripped executable only; declared linkage',
      'no readable stripped executable was supplied; definition 1 is not measured',
    ),
    makeDefinition(
      'executable_plus_runtime',
      [executable, ...runtime],
      runtimeManifestAvailable,
      'stripped executable (when available) plus the declared runtime file manifest',
      'the runtime file manifest or executable file is unavailable; definition 2 is not measured',
    ),
    makeDefinition(
      'executable_plus_static_dependencies',
      [executable, ...staticDeps],
      staticManifestAvailable,
      'stripped executable (when available) plus the declared static dependency manifest',
      'the static dependency manifest or executable file is unavailable; definition 3 is not measured',
    ),
    makeDefinition(
      'complete_deployment',
      [executable, ...runtime, ...staticDeps, ...deployment],
      runtimeManifestAvailable && staticManifestAvailable && deploymentManifestAvailable,
      'stripped executable (when available) plus runtime, static dependencies, models, and assets',
      'one or more required manifests or executable files are unavailable; complete deployment is not measured',
    ),
  ];
  return {
    definitions,
    executable: executable,
    stripped: Boolean(stripped),
    manifest_availability: manifestAvailability,
    manifests: {
      runtime: fileRecords(runtime),
      static_dependencies: fileRecords(staticDeps),
      deployment: fileRecords(deployment),
    },
    non_claim: 'sizes use different definitions and must not be compared across rows',
  };
}

/** Linux ldd is only a source of file paths; callers may provide a manifest instead. */
export function runtimeDependencies(binary) {
  if (process.platform !== 'linux') {
    return { files: [], available: false, method: 'ldd is only available on Linux; supply runtimeFiles explicitly' };
  }
  const result = spawnSync('ldd', [binary], { encoding: 'utf8' });
  if (result.status !== 0) {
    return { files: [], available: false, method: 'ldd could not inspect this executable; supply runtimeFiles explicitly' };
  }
  const files = new Set();
  for (const line of (result.stdout || '').split('\n')) {
    const match = line.match(/=>\s+(\/\S+)/) || line.match(/^\s*(\/\S+)/);
    if (match && existsSync(match[1])) files.add(resolve(match[1]));
  }
  return { files: [...files], available: true, method: 'paths reported by ldd; shared-library sizes are host files' };
}

function peakRss(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^VmHWM:\s+(\d+)\s+kB$/m) || status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

/** Run one child while sampling its Linux high-water RSS. */
export function runMeasured(binary, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const started = performance.now();
    const child = spawn(binary, options.args || [], {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let peak = null;
    let settled = false;
    const sample = () => {
      const value = peakRss(child.pid);
      if (value !== null) peak = peak === null ? value : Math.max(peak, value);
    };
    const timer = setInterval(sample, options.pollMs ?? 1);
    if (timer.unref) timer.unref();
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      rejectRun(error);
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      sample();
      resolveRun({
        status,
        signal,
        stdout,
        stderr,
        durationMs: performance.now() - started,
        peakRssBytes: peak,
      });
    });
    sample();
  });
}

function strippedCopy(binary, options = {}) {
  if (process.platform !== 'linux') return { path: null, method: 'strip is only attempted on Linux' };
  const parent = options.directory ? resolve(options.directory) : tmpdir();
  // A fresh `es-strip-XXXXXX` per run inside the workspace was two bugs at once:
  // every measurement of the same program left another directory behind, and the
  // footprint record pointed at a path that changed between runs, so two records
  // of the same program could not be compared (§1.81). The stripped copy is a
  // measurement artifact, not evidence: one stable path, overwritten.
  const dir = options.directory ? join(parent, 'stripped') : mkdtempSync(join(parent, 'es-strip-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'executable.stripped');
  const result = spawnSync('strip', ['--strip-all', '-o', path, binary], { encoding: 'utf8' });
  if (result.status !== 0 || !existsSync(path)) {
    rmSync(dir, { recursive: true, force: true });
    return { path: null, method: 'strip --strip-all was unavailable or failed', directory: null };
  }
  return { path, method: 'strip --strip-all', directory: dir };
}

/**
 * Measure repeated executions of an existing binary.
 *
 * `runtimeFiles`, `staticFiles`, and `deploymentFiles` are explicit manifests;
 * an omitted manifest is unavailable, while an explicitly empty array declares
 * that there are no files. If runtimeFiles is omitted on Linux, ldd supplies a
 * best-effort manifest and the method says so. No energy value is emitted here:
 * energy is a counter reading, not a timer reading, and it lives in
 * `src/energy.mjs` (reached with `measure --energy`), which refuses rather than
 * estimates when no counter is readable.
 */
export async function measureBinary(binary, options = {}) {
  const path = resolve(binary);
  const runs = options.runs ?? 5;
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`measureBinary: runs must be a positive integer, got ${runs}`);
  }
  const samples = [];
  let peak = null;
  let last = null;
  for (let i = 0; i < runs; i += 1) {
    const result = await runMeasured(path, options);
    if (!options.allowFailure && result.status !== 0) {
      throw new Error(`measurement command failed with status ${result.status}${result.signal ? ` (${result.signal})` : ''}: ${result.stderr || result.stdout}`);
    }
    samples.push(result.durationMs);
    if (result.peakRssBytes !== null) peak = peak === null ? result.peakRssBytes : Math.max(peak, result.peakRssBytes);
    last = result;
  }

  let strip = { path: null, method: 'stripping disabled' };
  if (options.strip !== false) strip = strippedCopy(path, { directory: options.artifactDir });
  const runtime = options.runtimeFiles
    ? { files: uniqueFiles(options.runtimeFiles), available: true, method: 'caller-supplied runtime file manifest' }
    : runtimeDependencies(path);
  const footprint = footprintDefinitions({
    binary: path,
    strippedBinary: strip.path,
    runtimeFiles: runtime.files,
    staticFiles: options.staticFiles ?? null,
    deploymentFiles: options.deploymentFiles ?? null,
    runtimeAvailable: runtime.available,
    staticAvailable: options.staticFiles !== undefined && options.staticFiles !== null,
    deploymentAvailable: options.deploymentFiles !== undefined && options.deploymentFiles !== null,
  });
  // Keep a successful stripped copy: its path is part of the footprint
  // manifest, and deleting it would make the reported definition 1 path
  // disappear as soon as the measurement returns. The caller owns the
  // measurement workspace and can remove it with the other build artifacts.

  return {
    tool: 'eigenstate-measure',
    version: MEASUREMENT_VERSION,
    binary: path,
    profile: options.profile || null,
    runs,
    time: {
      unit: 'ms',
      median: median(samples),
      samples,
      method: 'performance.now around child process; includes process startup',
    },
    memory: {
      peak_rss_bytes: peak,
      method: peak === null
        ? 'no Linux /proc high-water sample was observed; RSS is unavailable, not zero'
        : 'maximum VmHWM/VmRSS sample from /proc/<pid>/status while the child ran',
    },
    footprint,
    stripped_binary: strip.path,
    strip: {
      method: strip.method,
      retained: Boolean(strip.path),
    },
    runtime_dependencies: {
      available: runtime.available,
      files: fileRecords(runtime.files),
      method: runtime.method,
    },
    output: options.captureOutput && last ? { stdout: last.stdout, stderr: last.stderr, status: last.status } : undefined,
    non_claim: 'timing and RSS are local observations, not a universal performance claim or an energy measurement',
  };
}

/** Compile and measure one generated program without involving the CLI. */
export async function measureCompiled({
  rustSrc = null,
  cSrc = null,
  backend = 'rust',
  profile = 'default',
  workDir,
  runs = 5,
  ...options
} = {}) {
  if (!workDir) throw new Error('measureCompiled: workDir is required');
  if (backend !== 'rust' && backend !== 'c') {
    throw new Error(`measureCompiled: unknown backend '${backend}'; available: rust, c`);
  }
  if ((backend === 'rust' && !rustSrc) || (backend === 'c' && !cSrc)) {
    throw new Error(`measureCompiled: ${backend} source is required`);
  }
  const name = `eigenstate-${backend}-${profile}`;
  const out = join(workDir, name);
  const built = backend === 'c'
    ? compileC(cSrc, { out, profile })
    : compileNative(rustSrc, { out, profile });
  const measurement = await measureBinary(built.binary, {
    ...options, profile, runs, artifactDir: dirname(built.binary),
  });
  return {
    ...measurement,
    build: {
      backend,
      profile,
      binary: built.binary,
      bytes: built.bytes,
      optLevel: built.optLevel,
      flags: [...(built.flags || [])],
      source: built.source,
      ...(backend === 'c'
        ? { ccVersion: built.ccVersion }
        : { rustcVersion: built.rustcVersion, toolchainVia: built.toolchainVia }),
    },
  };
}
