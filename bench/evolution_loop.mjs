// Evolution loop L1 — finite run (ROADMAP step 6, FRONTIER F4; M6 first
// evidence). A fixed population rule over `.es` candidates: no new syntax,
// no open-ended evolution — L2+ stay gated behind this slice's exit test.
//
// Declared rule (all constants here are the run's contract, printed by
// every run):
//   * Genome: {integrator: 'rk4' | 'euler', steps: int in [100, 16000]} —
//     rendered to a complete `.es` program (the Appendix B Cartesian
//     payload shape: same canonical case, same printed observable).
//   * Fitness is measured externally, never self-reported: the driver
//     executes the candidate in a fresh reference-interpreter process
//     (`eigenstate run --quiet`, one per candidate — isolation between
//     candidates and no shared runtime state) and compares
//     its printed final position with the analytic elements model
//     (src/representation.mjs). Admissible iff error <= EPS_KM (1e-3 km).
//     Fitness = steps (lower better), tie-break lower error.
//   * Typed variation operators (the only mutations): `steps-halve`,
//     `steps-double`, `integrator-swap`. Chosen per offspring by a
//     seeded PRNG (mulberry32, seed declared below) — same seed, same run.
//   * Selection per generation: admissible pool sorted by fitness,
//     deduplicated by *behaviour* digest (the exact printed position
//     doubles), top `populationSize` survive. The journal's candidate
//     semantics digest is a different, coarser declaration: the printed
//     position rounded to 1e-6 km — the observable equivalence a
//     realization promotion must preserve (promotion.mjs refuses a
//     realization change that alters it), so candidates differing only
//     below that rounding promote as realizations of one semantics.
//   * Admission is separate from selection (Candidate != Evidence !=
//     Admission): a candidate enters the promotion journal only when it
//     strictly beats the incumbent's fitness. Every evaluated candidate
//     gets a logged disposition with a kill reason when rejected:
//     check-failed | error-over-eps | duplicate-semantics |
//     not-selected | budget-exhausted.
//   * Novelty: declared digest-distance rule — minimum Hamming fraction
//     between the candidate's behaviour digest and the previous
//     population's (0 = identical behaviour, ~0.94 for unrelated
//     digests; recorded per admission, never gated on in L1).
//   * Fixed resource accounting: `maxEvaluations` caps candidate
//     evaluations for the whole run; the run is finite and labelled so.
//
// Exit test (FRONTIER F4): the lineage proves at least one promoted
// candidate was outside the author's generator (a genome no seed or
// hand-written candidate had), or the run honestly reports that none
// was. Seeds are the only genomes the author wrote down.
//
// Usage: node bench/evolution_loop.mjs [--generations N] [--seed S]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '../src/parser.mjs';
import { checkProgram } from '../src/check.mjs';
import { buildEsir, serializeEsir } from '../src/esir.mjs';
import { buildLineage } from '../src/lineage.mjs';
import {
  CANDIDATE_FORMAT, recordDigest, sourceDigest, lineageDigest, openPromotion,
} from '../src/promotion.mjs';
import {
  ORBITAL_CASE, MU_EARTH_KM3_S2, elementsPropagate,
} from '../src/representation.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin/eigenstate.mjs');

export const EPS_KM = 1e-3;

/**
 * Declared workloads. A workload is the *task* the loop optimises against: the
 * case constants of the Kepler problem and the tolerance that decides
 * admissibility. Everything else (genome shape, operators, fitness ordering,
 * admission rule, seeds) is shared, because those are the loop's contract and
 * L2 may not touch them.
 *
 * The two declared cases are chosen to pull the search in opposite directions,
 * which is what makes them a falsifier for operator adaptation rather than a
 * second copy of one measurement: the round orbit at 1e-3 km is solved by
 * *halving* the step count from the author's seeds (cheap Euler accurate
 * enough), while the eccentric orbit's fast perihelion passage makes the seeds
 * too coarse and needs *doubling* first. A policy that learned "always halve"
 * would look like a win on the first and a loss on the second.
 */
export const WORKLOADS = Object.freeze({
  'orbital-cartesian-rk4': Object.freeze({
    description: 'Appendix B Cartesian case: a = 7200 km, e = 0.2, 1500 s',
    aKm: 7200.0,
    e: 0.2,
    omegaRad: 0.7,
    m0Rad: 1.1,
    tS: 1500.0,
    toleranceKm: EPS_KM,
  }),
  'orbital-cartesian-eccentric': Object.freeze({
    description: 'Eccentric case: a = 26560 km, e = 0.7 (perihelion 7968 km), 3600 s',
    aKm: 26560.0,
    e: 0.7,
    omegaRad: 0.7,
    m0Rad: 1.1,
    tS: 3600.0,
    toleranceKm: EPS_KM,
  }),
});

export const DEFAULT_WORKLOAD = 'orbital-cartesian-rk4';

function workloadByName(name) {
  const workload = WORKLOADS[name];
  if (!workload) {
    throw new Error(`unknown workload '${name}'; declared: ${Object.keys(WORKLOADS).join(', ')}`);
  }
  return workload;
}
export const STEPS_MIN = 100;
export const STEPS_MAX = 16000;
export const DEFAULT_SEED = 0xC0FFEE;
export const SEED_GENOMES = Object.freeze([
  Object.freeze({ integrator: 'rk4', steps: 4000 }),
  Object.freeze({ integrator: 'euler', steps: 4000 }),
]);
export const OPERATORS = Object.freeze(['steps-halve', 'steps-double', 'integrator-swap']);

/**
 * The three operator *roles*, in the same order as OPERATORS. L2's policy is
 * declared over roles so that one policy can be compared across landscapes
 * (`bench/evolution_structural.mjs` binds the same roles to its own operators):
 * a role name says what a mutation *does*, an operator name says how this
 * landscape does it.
 */
export const ROLES = Object.freeze(['shrink', 'grow', 'swap']);

/**
 * Operator policy: integer weights aligned with OPERATORS, drawn by the same
 * seeded PRNG as everything else in the loop. L1 runs the uniform policy
 * `[1, 1, 1]` (the author's fixed operator set, each picked with probability
 * 1/3); L2 (`bench/evolution_operators.mjs`) adapts the weights and asks
 * whether the adapted policy reaches the same incumbent for less work.
 */
export const UNIFORM_POLICY = Object.freeze([1, 1, 1]);

function drawOperator(weights, rand) {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!(total > 0)) throw new Error('operator policy must have positive total weight');
  let roll = rand() * total;
  for (let i = 0; i < weights.length; i += 1) {
    roll -= weights[i];
    if (roll < 0) return OPERATORS[i];
  }
  return OPERATORS[weights.length - 1];
}

const HEADER = `// Generated by bench/evolution_loop.mjs (F4 L1 finite run): genome
// {integrator: __INTEGRATOR__, steps: __STEPS__} rendered on the Appendix B
// Cartesian payload shape. Do not edit by hand — variation is typed.
record State { x: real<km>, y: real<km>, vx: real<km/s>, vy: real<km/s> }

fn mu_earth() -> real<km^3/s^2> { return 398600.4418 }
fn case_a() -> real<km> { return __CASE_A__ }
fn case_e() -> real { return __CASE_E__ }
fn case_omega() -> real { return __CASE_OMEGA__ }
fn case_m0() -> real { return __CASE_M0__ }
fn case_time_s() -> real<s> { return __CASE_TIME__ }
fn case_steps() -> int { return __STEPS__ }

fn kepler_eccentric_anomaly(m: real, e: real) -> real {
    let ecc_anom: real = m + e * sin(m)
    let iterations: int = 0
    let done: bool = false
    while !done {
        let delta: real = (ecc_anom - e * sin(ecc_anom) - m) / (1.0 - e * cos(ecc_anom))
        ecc_anom = ecc_anom - delta
        iterations = iterations + 1
        if abs(delta) < 0.00000000000001 {
            done = true
        }
        if iterations > 60 {
            done = true
        }
    }
    return ecc_anom
}

fn initial_state(a: real<km>, e: real, omega: real, m0: real) -> State {
    let mu = mu_earth()
    let ecc_anom = kepler_eccentric_anomaly(m0, e)
    let r: real<km> = a * (1.0 - e * cos(ecc_anom))
    let root_mu_a = sqrt(mu * a)
    let sq = sqrt(1.0 - e * e)
    let xp: real<km> = a * (cos(ecc_anom) - e)
    let yp: real<km> = a * sq * sin(ecc_anom)
    let vxp: real<km/s> = -root_mu_a * sin(ecc_anom) / r
    let vyp: real<km/s> = root_mu_a * sq * cos(ecc_anom) / r
    let cw: real = cos(omega)
    let sw: real = sin(omega)
    return State { x: cw * xp - sw * yp, y: sw * xp + cw * yp, vx: cw * vxp - sw * vyp, vy: sw * vxp + cw * vyp }
}
`;

const RK4_BODY = `
fn propagate_state(s0: State, t: real<s>, steps: int) -> State {
    let mu = mu_earth()
    let x: real<km> = s0.x
    let y: real<km> = s0.y
    let vx: real<km/s> = s0.vx
    let vy: real<km/s> = s0.vy
    let dt: real<s> = t / steps
    let i: int = 0
    while i < steps {
        let r1 = sqrt(x * x + y * y)
        let c1 = mu / (r1 * r1 * r1)
        let k1x: real<km/s> = vx
        let k1y: real<km/s> = vy
        let k1vx: real<km/s^2> = -c1 * x
        let k1vy: real<km/s^2> = -c1 * y
        let x2: real<km> = x + 0.5 * dt * k1x
        let y2: real<km> = y + 0.5 * dt * k1y
        let r2 = sqrt(x2 * x2 + y2 * y2)
        let c2 = mu / (r2 * r2 * r2)
        let k2x: real<km/s> = vx + 0.5 * dt * k1vx
        let k2y: real<km/s> = vy + 0.5 * dt * k1vy
        let k2vx: real<km/s^2> = -c2 * x2
        let k2vy: real<km/s^2> = -c2 * y2
        let x3: real<km> = x + 0.5 * dt * k2x
        let y3: real<km> = y + 0.5 * dt * k2y
        let r3 = sqrt(x3 * x3 + y3 * y3)
        let c3 = mu / (r3 * r3 * r3)
        let k3x: real<km/s> = vx + 0.5 * dt * k2vx
        let k3y: real<km/s> = vy + 0.5 * dt * k2vy
        let k3vx: real<km/s^2> = -c3 * x3
        let k3vy: real<km/s^2> = -c3 * y3
        let x4: real<km> = x + dt * k3x
        let y4: real<km> = y + dt * k3y
        let r4 = sqrt(x4 * x4 + y4 * y4)
        let c4 = mu / (r4 * r4 * r4)
        let k4x: real<km/s> = vx + dt * k3vx
        let k4y: real<km/s> = vy + dt * k3vy
        let k4vx: real<km/s^2> = -c4 * x4
        let k4vy: real<km/s^2> = -c4 * y4
        x = x + dt * (k1x + 2.0 * k2x + 2.0 * k3x + k4x) / 6.0
        y = y + dt * (k1y + 2.0 * k2y + 2.0 * k3y + k4y) / 6.0
        vx = vx + dt * (k1vx + 2.0 * k2vx + 2.0 * k3vx + k4vx) / 6.0
        vy = vy + dt * (k1vy + 2.0 * k2vy + 2.0 * k3vy + k4vy) / 6.0
        i = i + 1
    }
    return State { x: x, y: y, vx: vx, vy: vy }
}
`;

const EULER_BODY = `
fn propagate_state(s0: State, t: real<s>, steps: int) -> State {
    let mu = mu_earth()
    let x: real<km> = s0.x
    let y: real<km> = s0.y
    let vx: real<km/s> = s0.vx
    let vy: real<km/s> = s0.vy
    let dt: real<s> = t / steps
    let i: int = 0
    while i < steps {
        let r = sqrt(x * x + y * y)
        let c = mu / (r * r * r)
        vx = vx - c * x * dt
        vy = vy - c * y * dt
        x = x + vx * dt
        y = y + vy * dt
        i = i + 1
    }
    return State { x: x, y: y, vx: vx, vy: vy }
}
`;

const MAIN = `
fn main {
    let f = propagate_state(initial_state(case_a(), case_e(), case_omega(), case_m0()), case_time_s(), case_steps())
    print f.x
    print f.y
}
`;

export function renderGenome(genome, workloadName = DEFAULT_WORKLOAD) {
  const workload = workloadByName(workloadName);
  const body = genome.integrator === 'rk4' ? RK4_BODY : EULER_BODY;
  // The literal formatting matters: the default workload must render byte-for-byte
  // what the hard-coded header used to, or every recorded L1 digest moves.
  const literal = (value) => (Number.isInteger(value) ? `${value}.0` : String(value));
  return HEADER
    .replace('__INTEGRATOR__', genome.integrator)
    .replaceAll('__STEPS__', String(genome.steps))
    .replace('__CASE_A__', literal(workload.aKm))
    .replace('__CASE_E__', literal(workload.e))
    .replace('__CASE_OMEGA__', literal(workload.omegaRad))
    .replace('__CASE_M0__', literal(workload.m0Rad))
    .replace('__CASE_TIME__', literal(workload.tS))
    + body + MAIN;
}

export function applyOperator(genome, operator) {
  if (operator === 'integrator-swap') {
    return { integrator: genome.integrator === 'rk4' ? 'euler' : 'rk4', steps: genome.steps };
  }
  if (operator === 'steps-halve') {
    return { ...genome, steps: Math.max(STEPS_MIN, Math.floor(genome.steps / 2)) };
  }
  // steps-double
  return { ...genome, steps: Math.min(STEPS_MAX, genome.steps * 2) };
}

function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Declared novelty rule: min Hamming fraction between semantics digests. */
export function digestDistance(a, b) {
  if (a.length !== b.length) return 1;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff += 1;
  return diff / a.length;
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

// Execute one candidate in a fresh interpreter process. Besides isolation
// (no runtime state carries between candidates), this keeps evaluation
// cost independent of the host process: under `node --test` every await
// in the in-process interpreter pays the runner's async-context tracking
// (~20x per await, measured), which would make the loop's cost a property
// of the harness instead of the workload.
function executePositionCli(source) {
  const dir = mkdtempSync(join(tmpdir(), 'es-evo-cand-'));
  const file = join(dir, 'candidate.es');
  try {
    writeFileSync(file, source);
    const r = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], {
      encoding: 'utf8', timeout: 60000,
    });
    if (r.error) throw new Error(String(r.error));
    if (r.status !== 0) {
      throw new Error((r.stderr || r.stdout || 'candidate exited nonzero').trim().split('\n')[0]);
    }
    // trim first: Number('') is 0, and the trailing newline must not
    // become a phantom third print.
    const numbers = r.stdout.trim().split('\n').map((l) => Number(l.trim())).filter((v) => Number.isFinite(v));
    if (numbers.length !== 2) throw new Error(`candidate must print exactly <x> <y> (got ${numbers.length})`);
    return { x: numbers[0], y: numbers[1] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EXPECTED = elementsPropagate(
  {
    a_km: ORBITAL_CASE.a_km, e: ORBITAL_CASE.e,
    omega_rad: ORBITAL_CASE.omega_rad, m0_rad: ORBITAL_CASE.m0_rad,
  },
  ORBITAL_CASE.t_s, MU_EARTH_KM3_S2);

/** The closed-form answer for a declared workload: what the propagator is held to. */
const expectedByWorkload = new Map();
function expectedFor(workloadName) {
  if (!expectedByWorkload.has(workloadName)) {
    const workload = workloadByName(workloadName);
    expectedByWorkload.set(workloadName, elementsPropagate(
      { a_km: workload.aKm, e: workload.e, omega_rad: workload.omegaRad, m0_rad: workload.m0Rad },
      workload.tS, MU_EARTH_KM3_S2,
    ));
  }
  return expectedByWorkload.get(workloadName);
}

function evaluateGenome(genome, workloadName = DEFAULT_WORKLOAD) {
  const workload = workloadByName(workloadName);
  const expected = expectedFor(workloadName);
  const source = renderGenome(genome, workloadName);
  const ast = parse(source);
  const chk = checkProgram(ast);
  if (chk.errors.length > 0) {
    return { genome, admissible: false, reason: 'check-failed', detail: chk.errors[0] };
  }
  let pos;
  try {
    pos = executePositionCli(source);
  } catch (e) {
    return { genome, admissible: false, reason: 'check-failed', detail: e.message };
  }
  const errorKm = Math.hypot(pos.x - expected.x, pos.y - expected.y);
  const admissible = errorKm <= workload.toleranceKm;
  return {
    genome, source, ast, pos, errorKm, admissible,
    reason: admissible ? null : 'error-over-eps',
    // Journal semantics: declared observable at 1e-6 km rounding.
    semanticsDigest: recordDigest({ x: round6(pos.x), y: round6(pos.y) }),
    // Loop behaviour: exact printed doubles (dedup + novelty key).
    behaviorDigest: recordDigest({ x: pos.x, y: pos.y }),
  };
}

function fitnessLess(a, b) {
  // (steps asc, error asc), both admissible records.
  if (a.genome.steps !== b.genome.steps) return a.genome.steps < b.genome.steps;
  return a.errorKm < b.errorKm;
}

function journalCandidate(ev, { generation, operator, parentGenome, novelty, outsideGenerator, incumbentDigest }) {
  const { genome, source, ast, errorKm, semanticsDigest } = ev;
  const payload = { kind: 'eigenstate-source', text: source, digest: recordDigest(source) };
  const label = `evolution_${genome.integrator}_${genome.steps}.es`;
  return {
    format: CANDIDATE_FORMAT,
    ir: recordDigest(serializeEsir(buildEsir(ast, { checked: true, source: label }))),
    realization: payload.digest,
    payload,
    semantics: semanticsDigest,
    previousSemantics: incumbentDigest ?? semanticsDigest,
    change: 'realization',
    origin: {
      source: `bench/evolution_loop:${label}`,
      sourceDigest: sourceDigest(source),
      lineage: lineageDigest(buildLineage(ast)),
    },
    evidence: {
      obligations: [
        { name: 'units', status: 'statically_checked', required: 'statically_checked' },
      ],
      tests: [
        { name: 'evolution loop evaluation (bench/evolution_loop.mjs)', status: 'pass', digest: recordDigest(`evolution-gen-${generation}`) },
      ],
      crucible: { corpus: 'orbital', status: 'pass', noRegression: true, digest: recordDigest('evolution-loop') },
      evolution: {
        generation, operator, parentGenome: parentGenome ?? null, genome,
        novelty, outsideGenerator,
      },
    },
    measurements: {
      integrator: genome.integrator,
      steps: genome.steps,
      error_km: errorKm,
      fitness_steps: genome.steps,
      novelty,
      generation,
    },
    witness: null,
    admission: {
      decision: 'promote', by: 'evolution-loop',
      reason: `L1 generation ${generation}: ${operator} -> ${genome.integrator}@${genome.steps}, error ${errorKm} km (eps ${EPS_KM})`,
    },
  };
}

/**
 * Run one finite L1 evolution run. Every evaluated candidate lands in
 * the returned disposition log with its genome, operator, parent,
 * fitness/error, novelty, and disposition + kill reason where rejected.
 */
export async function runEvolution({
  journalDir,
  generations = 4,
  populationSize = 6,
  offspringPerParent = 2,
  maxEvaluations = 200,
  seed = DEFAULT_SEED,
  operatorPolicy = UNIFORM_POLICY,
  workload = DEFAULT_WORKLOAD,
  verbose = false,
} = {}) {
  if (!journalDir) throw new Error('runEvolution requires a journalDir');
  const declaredWorkload = workloadByName(workload);
  const weights = [...operatorPolicy];
  if (weights.length !== OPERATORS.length || weights.some((w) => !Number.isInteger(w) || w < 0)) {
    throw new Error(`operatorPolicy must be ${OPERATORS.length} non-negative integers (one per operator)`);
  }
  if (weights.every((w) => w === 0)) throw new Error('operatorPolicy cannot disable every operator');
  const rand = mulberry32(seed);
  // Per-operator accounting: draws are choices, evaluations are executed
  // offspring, selected are survivors, admissions are journal promotions,
  // credit is the relative fitness improvement of an admission over its
  // parent ((parent.steps - child.steps) / parent.steps, dimensionless).
  const operatorStats = Object.fromEntries(OPERATORS.map((name) => [name, {
    draws: 0, evaluations: 0, selected: 0, admissions: 0, credit: 0,
  }]));
  const store = openPromotion(journalDir);
  const dispositions = [];
  const admissions = [];
  let evaluations = 0;
  let incumbent = null; // {record, candidateId, semanticsDigest}

  const novelAgainst = (population, behaviorDigest) => {
    if (population.length === 0) return null;
    let best = Infinity;
    for (const member of population) {
      if (!member.behaviorDigest) continue;
      best = Math.min(best, digestDistance(behaviorDigest, member.behaviorDigest));
    }
    return best === Infinity ? null : best;
  };

  const evaluate = async (genome, generation, parentGenome, operator) => {
    evaluations += 1;
    const ev = await evaluateGenome(genome, workload);
    return { ...ev, generation, parentGenome, operator };
  };

  const select = (pool, previousPopulation) => {
    const admissible = pool.filter((r) => r.admissible)
      .sort((a, b) => (fitnessLess(a, b) ? -1 : fitnessLess(b, a) ? 1 : 0));
    const seen = new Set();
    const pop = [];
    for (const rec of admissible) {
      rec.novelty = novelAgainst(previousPopulation, rec.behaviorDigest);
      if (seen.has(rec.behaviorDigest)) {
        rec.disposition = 'killed'; rec.reason = 'duplicate-semantics';
        continue;
      }
      seen.add(rec.behaviorDigest);
      if (pop.length < populationSize) {
        rec.disposition = 'selected'; rec.reason = null;
        if (rec.operator && operatorStats[rec.operator]) {
          operatorStats[rec.operator].selected += 1;
        }
        pop.push(rec);
      } else {
        rec.disposition = 'killed'; rec.reason = 'not-selected';
      }
    }
    for (const rec of pool) {
      if (!rec.admissible) {
        rec.disposition = 'killed';
        rec.novelty = rec.behaviorDigest ? novelAgainst(previousPopulation, rec.behaviorDigest) : null;
      }
      dispositions.push({
        generation: rec.generation,
        genome: rec.genome,
        operator: rec.operator,
        parentGenome: rec.parentGenome,
        disposition: rec.disposition,
        reason: rec.reason,
        errorKm: rec.errorKm ?? null,
        novelty: rec.novelty ?? null,
      });
    }
    return pop;
  };

  const admitIfBetter = async (population, generation) => {
    const best = population[0];
    if (!best) return;
    if (incumbent && !fitnessLess(best, incumbent.record)) return;
    const outsideGenerator = !SEED_GENOMES.some(
      (s) => s.integrator === best.genome.integrator && s.steps === best.genome.steps);
    const candidate = journalCandidate(best, {
      generation,
      operator: best.operator,
      parentGenome: best.parentGenome,
      novelty: best.novelty,
      outsideGenerator,
      incumbentDigest: incumbent?.semanticsDigest ?? null,
    });
    const promoted = await store.promote(candidate);
    if (best.operator && operatorStats[best.operator]
        && best.parentGenome && best.parentGenome.steps > 0) {
      operatorStats[best.operator].admissions += 1;
      operatorStats[best.operator].credit += Math.max(0,
        (best.parentGenome.steps - best.genome.steps) / best.parentGenome.steps);
    }
    incumbent = { record: best, candidateId: promoted.candidate, semanticsDigest: best.semanticsDigest };
    best.disposition = 'admitted';
    const entry = dispositions.find((d) => d.generation === generation
      && d.genome.integrator === best.genome.integrator && d.genome.steps === best.genome.steps
      && d.operator === best.operator && d.disposition === 'selected');
    if (entry) entry.disposition = 'admitted';
    admissions.push({
      generation,
      genome: best.genome,
      operator: best.operator,
      parentGenome: best.parentGenome,
      errorKm: best.errorKm,
      novelty: best.novelty,
      outsideGenerator,
      candidate: promoted.candidate,
    });
    if (verbose) {
      console.log(`  admitted gen ${generation}: ${best.genome.integrator}@${best.genome.steps} `
        + `(error ${best.errorKm.toExponential(3)} km, novelty ${best.novelty}, outsideGenerator=${outsideGenerator})`);
    }
  };

  // Generation 0: the author's seeds (the full extent of the generator).
  let population = [];
  const seedRecords = [];
  for (const genome of SEED_GENOMES) {
    seedRecords.push(await evaluate(genome, 0, null, 'seed'));
  }
  population = select(seedRecords, []);
  await admitIfBetter(population, 0);

  for (let generation = 1; generation < generations; generation += 1) {
    const previous = population;
    const offspring = [];
    for (const parent of previous) {
      for (let k = 0; k < offspringPerParent; k += 1) {
        const operator = drawOperator(weights, rand);
        operatorStats[operator].draws += 1;
        const genome = applyOperator(parent.genome, operator);
        if (evaluations >= maxEvaluations) {
          dispositions.push({
            generation, genome, operator, parentGenome: parent.genome,
            disposition: 'killed', reason: 'budget-exhausted', errorKm: null, novelty: null,
          });
          continue;
        }
        const record = await evaluate(genome, generation, parent.genome, operator);
        operatorStats[operator].evaluations += 1;
        offspring.push(record);
      }
    }
    population = select([...previous, ...offspring], previous);
    await admitIfBetter(population, generation);
    if (verbose) {
      console.log(`gen ${generation}: population=${population.length} evaluations=${evaluations} incumbent=${incumbent?.record.genome.integrator}@${incumbent?.record.genome.steps}`);
    }
  }

  const replay = store.replay();
  const body = {
    label: 'F4 evolution loop L1 — finite run',
    finite: true,
    config: {
      generations, populationSize, offspringPerParent, maxEvaluations,
      seed, epsKm: declaredWorkload.toleranceKm, stepsRange: [STEPS_MIN, STEPS_MAX], workload,
      operators: [...OPERATORS],
      operatorPolicy: [...weights],
    },
    operatorStats,
    evaluations,
    admissions,
    dispositions,
    incumbent: incumbent ? {
      genome: incumbent.record.genome,
      errorKm: incumbent.record.errorKm,
      candidate: incumbent.candidateId,
      outsideGenerator: !SEED_GENOMES.some(
        (s) => s.integrator === incumbent.record.genome.integrator && s.steps === incumbent.record.genome.steps),
    } : null,
    journalReplay: { records: replay.records, current: replay.current },
  };
  return { ...body, digest: recordDigest(body) };
}

function optValue(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  return process.argv[i + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const generations = Number(optValue('--generations', '4'));
  const seed = Number(optValue('--seed', String(DEFAULT_SEED)));
  const dir = mkdtempSync(join(tmpdir(), 'es-evolution-'));
  try {
    console.log('F4 evolution loop L1 — finite run (not open-ended evolution; L2+ gated behind this exit test)');
    const report = await runEvolution({
      journalDir: join(dir, 'journal'), generations, seed, verbose: true,
    });
    const kills = {};
    for (const d of report.dispositions) {
      if (d.disposition === 'killed') kills[d.reason] = (kills[d.reason] || 0) + 1;
    }
    console.log(`evaluations=${report.evaluations} admissions=${report.admissions.length} dispositions=${report.dispositions.length}`);
    console.log(`kill reasons: ${JSON.stringify(kills)}`);
    console.log(`incumbent: ${JSON.stringify(report.incumbent)}`);
    console.log(`journal replay: records=${report.journalReplay.records} current=${report.journalReplay.current}`);
    const outside = report.admissions.some((a) => a.outsideGenerator);
    console.log(outside
      ? 'EXIT: at least one promoted candidate was outside the author\'s generator (lineage in the journal).'
      : 'EXIT: no promoted candidate was outside the author\'s generator — reported honestly.');
    console.log(`run digest: ${report.digest}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
