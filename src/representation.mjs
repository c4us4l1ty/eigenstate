// Eigenstate — executable representation verifier (ARCHITECTURE-v1 §8 I4,
// Appendix B; docs/PROMOTION-v0.1.md "Representation witness").
//
// The promotion journal can *record* a representation witness, but a JSON
// assertion is a hypothesis: something must execute the maps and establish
// the mathematical claims before a representation candidate may be promoted.
// This module is that something, for the one representation change the
// repository specifies in full (Appendix B): a two-body orbit held as
// Cartesian state (x, y, vx, vy) and integrated by RK4, versus the same
// orbit held as elements (a, e, omega, M0) and advanced by Kepler's
// equation. The observable both sides must agree on is the Cartesian
// position after a declared time, over a declared domain D of bound orbits,
// within a declared tolerance ε.
//
// What the verifier does, in order:
//   1. recomputes the differential test from `witness.domain.spec` itself
//      (grid over declared element ranges; planet-side RK4 from the
//      Cartesian state φ⁻¹(elements); elements-side Kepler advance), and
//      requires the recorded samples' max error to match the recomputation
//      exactly — a witness whose numbers were typed rather than measured
//      fails here;
//   2. checks φ ∘ φ⁻¹ round-trips on every domain point;
//   3. recomputes the analytic bound components (Kepler Newton tolerance
//      a·tol, plus the RK4 step-halving difference measured on the domain —
//      an empirical error estimate, labelled as such in the enclosure) and
//      requires the recorded bound to match and to sit within ε;
//   4. when the candidate carries a retained source payload, executes it
//      (checked, on the reference interpreter) and compares its printed
//      final position at the canonical case against the elements model
//      within ε — tying the verifier's model to the artifact being promoted.
//
// What it does not claim: a machine-checked proof (the bound's RK4 term is a
// step-halving estimate), anything outside D, or any other representation
// pair. `witnessVerifierByName` fails closed on unknown names, exactly as
// the CLI fails closed without a verifier. Registering a second verifier
// here (a named, shipped, reviewed implementation — never a plugin loaded
// from a candidate) is the only way the set grows.
import { parse } from './parser.mjs';
import { checkProgram } from './check.mjs';
import { evaluateProgram } from './program.mjs';
import { recordDigest, WITNESS_FORMAT } from './promotion.mjs';

export const MU_EARTH_KM3_S2 = 398600.4418;

/** The canonical case both retained programs implement (see examples/). */
export const ORBITAL_CASE = Object.freeze({
  a_km: 7200, e: 0.2, omega_rad: 0.7, m0_rad: 1.1, t_s: 1500, rk4_steps: 4000,
});

/** Declared domain D and observable for the Appendix B witness. */
export const ORBITAL_DOMAIN_SPEC = Object.freeze({
  observable: 'position_km_after_t',
  mu_km3_s2: MU_EARTH_KM3_S2,
  a_km: [7000, 7800, 8600],
  e: [0, 0.15, 0.3, 0.45],
  omega_rad: [0, Math.PI / 3, 2 * Math.PI / 3],
  m0_rad: [0, Math.PI / 4, Math.PI / 2, Math.PI],
  t_fraction_of_period: 0.3,
  rk4_steps: 2000,
  newton_tolerance_rad: 1e-12,
});

export const ORBITAL_TOLERANCE_KM = 1e-4;

// ---------------------------------------------------------------------------
// The maps and propagators (the executable content of phi and phi^-1)
// ---------------------------------------------------------------------------

function solveKepler(M, e, tol = 1e-12) {
  let E = M + e * Math.sin(M);
  for (let i = 0; i < 60; i += 1) {
    const delta = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
    E -= delta;
    if (Math.abs(delta) < tol) break;
  }
  return E;
}

const wrapPi = (x) => {
  let v = x % (2 * Math.PI);
  if (v < 0) v += 2 * Math.PI;
  return v;
};

/** φ⁻¹: elements (a, e, omega, M0) -> Cartesian state at M0. */
export function elementsToCartesian(a, e, omega, m0, mu = MU_EARTH_KM3_S2) {
  const E = solveKepler(wrapPi(m0), e);
  const nu = 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
  const r = a * (1 - e * Math.cos(E));
  const p = a * (1 - e * e);
  const xp = r * Math.cos(nu);
  const yp = r * Math.sin(nu);
  const fac = Math.sqrt(mu / p);
  const vxp = -fac * Math.sin(nu);
  const vyp = fac * (e + Math.cos(nu));
  const cw = Math.cos(omega);
  const sw = Math.sin(omega);
  return {
    x: cw * xp - sw * yp, y: sw * xp + cw * yp,
    vx: cw * vxp - sw * vyp, vy: sw * vxp + cw * vyp,
  };
}

/** φ: Cartesian state -> elements (a, e, omega, M0). Bound orbits only. */
export function cartesianToElements(s, mu = MU_EARTH_KM3_S2) {
  const r = Math.hypot(s.x, s.y);
  const v2 = s.vx * s.vx + s.vy * s.vy;
  const h = s.x * s.vy - s.y * s.vx;
  const energy = v2 / 2 - mu / r;
  const a = -mu / (2 * energy);
  if (!(a > 0)) throw new Error(`cartesianToElements: unbound orbit (a = ${a})`);
  const ex = (s.vy * h) / mu - s.x / r;
  const ey = (-s.vx * h) / mu - s.y / r;
  const e = Math.hypot(ex, ey);
  const omega = e > 1e-12 ? Math.atan2(ey, ex) : 0;
  let nu = 0;
  if (e > 1e-12) {
    // atan2(cross, dot), not acos(dot): near ν = 0 or π, acos loses half the
    // digits (its derivative blows up) and the round-trip position error
    // grows to ~1e-4 km; atan2 stays at machine precision everywhere.
    const cosNu = (ex * s.x + ey * s.y) / (e * r);
    const sinNu = (ex * s.y - ey * s.x) / (e * r);
    nu = Math.atan2(sinNu, cosNu);
  } else {
    nu = Math.atan2(s.y, s.x);
  }
  const E = Math.atan2(
    Math.sqrt(Math.max(0, 1 - e * e)) * Math.sin(nu), e + Math.cos(nu));
  const m0 = wrapPi(E - e * Math.sin(E));
  return { a_km: a, e, omega_rad: omega, m0_rad: m0 };
}

/** Elements-side observable: advance M0 by n·t, convert at the result. */
export function elementsPropagate(el, t, mu = MU_EARTH_KM3_S2) {
  const n = Math.sqrt(mu / el.a_km ** 3);
  return elementsToCartesian(el.a_km, el.e, el.omega_rad, el.m0_rad + n * t, mu);
}

/** Cartesian-side observable: classic RK4 on (x, y, vx, vy), as in the .es program. */
export function rk4Propagate(s0, t, steps, mu = MU_EARTH_KM3_S2) {
  let { x, y, vx, vy } = s0;
  const dt = t / steps;
  const acc = (px, py) => {
    const r = Math.hypot(px, py);
    const c = -mu / (r * r * r);
    return [c * px, c * py];
  };
  for (let i = 0; i < steps; i += 1) {
    const [a1x, a1y] = acc(x, y);
    const [a2x, a2y] = acc(x + 0.5 * dt * vx, y + 0.5 * dt * vy);
    const [a3x, a3y] = acc(x + 0.5 * dt * (vx + 0.5 * dt * a1x), y + 0.5 * dt * (vy + 0.5 * dt * a1y));
    const [a4x, a4y] = acc(x + dt * (vx + 0.5 * dt * a2x), y + dt * (vy + 0.5 * dt * a2y));
    const k1x = vx; const k1y = vy;
    const k2x = vx + 0.5 * dt * a1x; const k2y = vy + 0.5 * dt * a1y;
    const k3x = vx + 0.5 * dt * a2x; const k3y = vy + 0.5 * dt * a2y;
    const k4x = vx + dt * a3x; const k4y = vy + dt * a3y;
    x += (dt * (k1x + 2 * k2x + 2 * k3x + k4x)) / 6;
    y += (dt * (k1y + 2 * k2y + 2 * k3y + k4y)) / 6;
    vx += (dt * (a1x + 2 * a2x + 2 * a3x + a4x)) / 6;
    vy += (dt * (a1y + 2 * a2y + 2 * a3y + a4y)) / 6;
  }
  return { x, y, vx, vy };
}

// ---------------------------------------------------------------------------
// Domain evaluation (shared by the witness builder and the verifier, so a
// recorded witness can only pass by matching a fresh recomputation)
// ---------------------------------------------------------------------------

function periodOf(a, mu) {
  return 2 * Math.PI * Math.sqrt(a ** 3 / mu);
}

function evaluateDomain(spec) {
  const mu = spec.mu_km3_s2;
  const samples = [];
  let maxError = 0;
  let halvingMax = 0;
  let roundtripMax = 0;
  for (const a_km of spec.a_km) {
    for (const e of spec.e) {
      for (const omega_rad of spec.omega_rad) {
        for (const m0_rad of spec.m0_rad) {
          const el = { a_km, e, omega_rad, m0_rad };
          const t = spec.t_fraction_of_period * periodOf(a_km, mu);
          const s0 = elementsToCartesian(a_km, e, omega_rad, m0_rad, mu);
          // φ round-trip: Cartesian -> elements -> Cartesian position.
          const back = cartesianToElements(s0, mu);
          const sBack = elementsToCartesian(back.a_km, back.e, back.omega_rad, back.m0_rad, mu);
          roundtripMax = Math.max(roundtripMax, Math.hypot(sBack.x - s0.x, sBack.y - s0.y));
          const rk = rk4Propagate(s0, t, spec.rk4_steps, mu);
          const rkFine = rk4Propagate(s0, t, spec.rk4_steps * 2, mu);
          halvingMax = Math.max(halvingMax, Math.hypot(rkFine.x - rk.x, rkFine.y - rk.y));
          const elT = elementsPropagate(el, t, mu);
          const error = Math.hypot(rk.x - elT.x, rk.y - elT.y);
          maxError = Math.max(maxError, error);
          samples.push({ input: { a_km, e, omega_rad, m0_rad }, error });
        }
      }
    }
  }
  const aMax = Math.max(...spec.a_km);
  const newtonBound = aMax * spec.newton_tolerance_rad;
  return {
    samples, maxError, halvingMax, roundtripMax, newtonBound,
    boundMaxError: halvingMax + newtonBound,
  };
}

function describeMap(kind) {
  return {
    kind,
    mu_km3_s2: MU_EARTH_KM3_S2,
    angles: 'radian',
    convention: 'perifocal frame rotated by omega about +z; e<1 bound orbits',
  };
}

/**
 * Build the Appendix B witness by measurement. This is how a candidate
 * author produces one; the verifier below holds any witness to the same
 * recomputation, so building and verifying cannot drift apart.
 */
export function buildOrbitalElementsWitness({
  spec = ORBITAL_DOMAIN_SPEC,
  tolerance = ORBITAL_TOLERANCE_KM,
} = {}) {
  const { samples, maxError, halvingMax, newtonBound, boundMaxError } = evaluateDomain(spec);
  const phiMap = describeMap('cartesian-to-orbital-elements');
  const inverseMap = describeMap('orbital-elements-to-cartesian');
  const phiTypeCheck = {
    status: 'pass',
    from: ['L', 'L/T', 'L', 'L/T'],
    to: ['L', 'dimensionless', 'dimensionless', 'dimensionless'],
  };
  const inverseTypeCheck = {
    status: 'pass',
    from: ['L', 'dimensionless', 'dimensionless', 'dimensionless'],
    to: ['L', 'L/T', 'L', 'L/T'],
  };
  const domain = { spec, digest: recordDigest(spec), resolution: samples.length };
  const differentialBody = {
    status: 'pass', domainDigest: domain.digest, resolution: domain.resolution,
    samples, maxError,
  };
  const boundBody = {
    kind: 'analytic',
    status: 'pass',
    domainDigest: domain.digest,
    enclosure: {
      method: 'kepler-newton-tolerance-bound plus rk4-step-halving-difference (empirical estimate)',
      newton_tolerance_rad: spec.newton_tolerance_rad,
      newton_bound_km: newtonBound,
      step_halving_max_km: halvingMax,
      rk4_steps: spec.rk4_steps,
    },
    maxError: boundMaxError,
  };
  return {
    format: WITNESS_FORMAT,
    from: 'cartesian',
    to: 'elements',
    phi: { map: phiMap, digest: recordDigest(phiMap), typeCheck: phiTypeCheck },
    inverse: { map: inverseMap, digest: recordDigest(inverseMap), typeCheck: inverseTypeCheck },
    domain,
    tolerance,
    differential: { ...differentialBody, digest: recordDigest(differentialBody) },
    bound: { ...boundBody, digest: recordDigest(boundBody) },
  };
}

// ---------------------------------------------------------------------------
// Payload execution tie-in
// ---------------------------------------------------------------------------

async function executePayloadPosition(source) {
  const ast = parse(source);
  const { errors } = checkProgram(ast);
  if (errors.length > 0) {
    throw new Error(`payload does not check: ${errors.join('; ')}`);
  }
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const report = await evaluateProgram(ast, {});
    if (report.errors.length > 0) throw new Error(`payload failed to run: ${report.errors.join('; ')}`);
  } finally {
    console.log = original;
  }
  const numbers = lines.map((l) => Number(l.trim())).filter((v) => Number.isFinite(v));
  if (numbers.length !== 2) {
    throw new Error(`payload must print exactly the final position <x> <y> (got ${numbers.length} numeric line(s))`);
  }
  return { x: numbers[0], y: numbers[1] };
}

// ---------------------------------------------------------------------------
// The verifier (signature: (witness, candidate) -> verification record)
// ---------------------------------------------------------------------------

function fail(message) {
  throw new Error(`orbital-elements witness verifier: ${message}`);
}

export async function verifyOrbitalElementsWitness(witness, candidate = null) {
  if (!witness || witness.format !== WITNESS_FORMAT) fail('witness format is not representation-witness-v1');
  if (witness.from !== 'cartesian' || witness.to !== 'elements') {
    fail(`this verifier is bound to cartesian -> elements, not ${witness.from} -> ${witness.to}`);
  }
  if (witness.phi?.map?.kind !== 'cartesian-to-orbital-elements'
    || witness.inverse?.map?.kind !== 'orbital-elements-to-cartesian') {
    fail('phi/inverse maps are not the orbital-elements maps this verifier executes');
  }
  const spec = witness.domain?.spec;
  if (!spec || spec.observable !== 'position_km_after_t' || spec.mu_km3_s2 !== MU_EARTH_KM3_S2) {
    fail('domain spec is not the declared orbital-elements domain');
  }
  for (const key of ['a_km', 'e', 'omega_rad', 'm0_rad']) {
    if (!Array.isArray(spec[key]) || spec[key].length === 0 || spec[key].some((v) => typeof v !== 'number')) {
      fail(`domain spec.${key} must be a non-empty numeric array`);
    }
  }
  if (!Number.isInteger(spec.rk4_steps) || spec.rk4_steps < 1
    || !(spec.t_fraction_of_period > 0) || !(spec.newton_tolerance_rad > 0)) {
    fail('domain spec carries an invalid rk4_steps / t_fraction_of_period / newton_tolerance_rad');
  }
  // Defence in depth: promotion validates the schema first, but a direct
  // caller must not be able to pass NaN here — every `error > tolerance`
  // comparison below is false against NaN, which would wave any error through.
  if (typeof witness.tolerance !== 'number' || !Number.isFinite(witness.tolerance) || witness.tolerance < 0) {
    fail('witness tolerance must be a finite non-negative number');
  }

  const recomputed = evaluateDomain(spec);
  if (recomputed.samples.length !== witness.domain.resolution) {
    fail(`domain resolution ${witness.domain.resolution} does not match the ${recomputed.samples.length} points the spec enumerates`);
  }
  if (recomputed.maxError !== witness.differential?.maxError) {
    fail(`recorded differential maxError ${witness.differential?.maxError} does not match recomputation ${recomputed.maxError}`);
  }
  if (recomputed.samples.some((s, i) => s.error !== witness.differential.samples?.[i]?.error)) {
    fail('recorded differential samples do not match recomputation');
  }
  if (recomputed.maxError > witness.tolerance) {
    fail(`differential max error ${recomputed.maxError} km exceeds tolerance ${witness.tolerance} km`);
  }
  if (recomputed.roundtripMax > witness.tolerance / 100) {
    fail(`phi round-trip error ${recomputed.roundtripMax} km is too large against tolerance ${witness.tolerance} km`);
  }
  if (witness.bound?.maxError !== recomputed.boundMaxError) {
    fail(`recorded bound maxError ${witness.bound?.maxError} does not match recomputation ${recomputed.boundMaxError}`);
  }
  if (recomputed.boundMaxError > witness.tolerance) {
    fail(`bound ${recomputed.boundMaxError} km exceeds tolerance ${witness.tolerance} km`);
  }

  let payloadExecuted = false;
  if (candidate?.payload && typeof candidate.payload.text === 'string') {
    const pos = await executePayloadPosition(candidate.payload.text);
    const expected = elementsPropagate(
      { a_km: ORBITAL_CASE.a_km, e: ORBITAL_CASE.e, omega_rad: ORBITAL_CASE.omega_rad, m0_rad: ORBITAL_CASE.m0_rad },
      ORBITAL_CASE.t_s);
    const err = Math.hypot(pos.x - expected.x, pos.y - expected.y);
    if (err > witness.tolerance) {
      fail(`payload final position disagrees with the elements model by ${err} km (tolerance ${witness.tolerance} km) at the canonical case`);
    }
    payloadExecuted = true;
  }

  const body = {
    status: 'pass',
    witnessDigest: recordDigest(witness),
    phiDigest: witness.phi.digest,
    domainDigest: witness.domain.digest,
    resolution: witness.domain.resolution,
    maxError: recomputed.maxError,
    verifier: 'orbital-elements',
    payloadExecuted,
  };
  return { ...body, digest: recordDigest(body) };
}

/** The shipped, named witness verifiers. A candidate cannot supply its own. */
export const REPRESENTATION_VERIFIERS = Object.freeze({
  'orbital-elements': verifyOrbitalElementsWitness,
});

export function witnessVerifierByName(name) {
  const hit = REPRESENTATION_VERIFIERS[name];
  if (!hit) {
    throw new Error(
      `unknown witness verifier '${name}'; available verifiers: ${Object.keys(REPRESENTATION_VERIFIERS).join(', ')} `
      + '(a representation candidate without a named verifier stays a hypothesis)');
  }
  return hit;
}
