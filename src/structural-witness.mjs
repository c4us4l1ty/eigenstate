// Eigenstate — executable structural witness (ARCHITECTURE-v1 §8 I4, M5;
// docs/PROMOTION-v0.1.md "Representation witness").
//
// `src/structural.mjs` judges *search results*: on a declared workload, does the
// returned member beat every hand-written candidate, with a witness that
// survives a mutation? This module makes that witness a first-class journal
// object. A structural candidate can now be recorded and promoted the way a
// representation candidate already can, against a second *named* verifier
// (`structural-workload`) that recomputes the claim instead of trusting it —
// which is the gap M5's own row has carried since the pair landed.
//
// The witness schema is the shipped `representation-witness-v1`, because the
// claim has the same shape: two realizations of one declaration, a map between
// them, a declared domain, a measured differential over that domain, and a bound
// that explains why the differential is zero (or as small as it is). What
// differs is what the maps and probes *are*:
//
//   workload            from → to                          probes
//   particle-partition  particle-wise pair sum → cell-partitioned traversal
//                       every skipped cell pair (what it would have contributed)
//                       plus one aggregate probe against the pair loop
//   index-lookup        linear scan → hash-bucket index     one per query
//                       (the answer the index returns vs the scan's)
//   series-truncation   full series → prefix truncation     one: |prefix − full|
//
// The bound is analytic in each case — the kernel's support, the identity of the
// bucket assignment in build and lookup, the geometric tail 2^(1−depth) — so the
// verifier can check three separate things and does: that the recorded numbers
// are the recomputation's, that the differential is inside the tolerance, and
// that the analytic bound actually covers the measured difference. A witness
// whose bound is looser than the truth is fine; one whose bound is *tighter* than
// the truth is a bug, and fails here.
//
// What this does not claim: that the member is the best one (that is the gate's
// job, not the witness's), or anything about wall time. Promotion of a structural
// candidate still requires the payload — the program — to reproduce the member it
// claims, which the verifier checks by executing it when a candidate is supplied.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { recordDigest, WITNESS_FORMAT } from './promotion.mjs';
import {
  INDEX_BUCKETS, INDEX_ENTRIES, INDEX_QUERIES, PARTICLE_SET, PARTICLE_TOLERANCE,
  SERIES_DEPTHS, SERIES_TERMS, SERIES_TOLERANCE, splitSolveOutput,
  fullSumJs, indexWorkTable, pairEnergy, prefixSumJs, referenceTotal, scanLookupJs,
  seriesWorkTable, traverseJs, workTable,
} from './structural.mjs';

function fail(message) {
  throw new Error(message);
}

/** The declared structural workloads, their members' spaces and their bounds. */
export const STRUCTURAL_WITNESS_SPECS = Object.freeze({
  'particle-partition': Object.freeze({
    file: 'examples/structural_partition.es',
    from: 'particle-wise-pair-sum',
    to: 'cell-partitioned-traversal',
    phiKind: 'particles-to-cell-bins',
    inverseKind: 'cell-bins-to-particle-order',
    member: (spec) => ({ cells: spec.cells }),
    space: Object.freeze([1, 2, 3, 4, 5, 6]),
    tolerance: PARTICLE_TOLERANCE,
    defaultMember: Object.freeze({ cells: 3 }),
  }),
  'index-lookup': Object.freeze({
    file: 'examples/structural_index_lookup.es',
    from: 'linear-scan',
    to: 'hash-bucket-index',
    phiKind: 'entries-to-bucket-order',
    inverseKind: 'bucket-order-to-entries',
    member: (spec) => ({ buckets: spec.buckets }),
    space: INDEX_BUCKETS,
    tolerance: 0,
    defaultMember: Object.freeze({ buckets: 32 }),
  }),
  'series-truncation': Object.freeze({
    file: 'examples/structural_truncation.es',
    from: 'full-series',
    to: 'prefix-truncation',
    phiKind: 'series-to-prefix',
    inverseKind: 'prefix-to-series',
    member: (spec) => ({ depth: spec.depth }),
    space: SERIES_DEPTHS,
    tolerance: SERIES_TOLERANCE,
    defaultMember: Object.freeze({ depth: 18 }),
  }),
});

export const STRUCTURAL_WITNESS_KINDS = Object.freeze(Object.keys(STRUCTURAL_WITNESS_SPECS));

const memberOf = (spec) => {
  const declared = STRUCTURAL_WITNESS_SPECS[spec?.workload];
  if (!declared) fail(`witness domain does not name a declared structural workload (${JSON.stringify(spec?.workload)})`);
  const key = spec.workload === 'particle-partition' ? 'cells'
    : spec.workload === 'index-lookup' ? 'buckets' : 'depth';
  return { key, value: spec[key], declared };
};

// ---------------------------------------------------------------------------
// Measurement, per workload
// ---------------------------------------------------------------------------

function measureParticlePartition(spec) {
  const row = traverseJs(spec.cells);
  const reference = referenceTotal();
  const skipped = row.skippedPairs || [];
  const worstSkipped = skipped.reduce((worst, pair) => Math.max(worst, Math.abs(pair.contribution)), 0);
  const aggregate = Math.abs(row.total - reference);
  // Two different things can make the partitioned sum differ from the pair
  // loop, and the witness has to bound both or it is covering half a claim:
  //   * the skipped terms, which the support argument says are exactly zero;
  //   * the summation *order*, which is not zero and is not the box argument's
  //     business. For any summation order of n terms, the error is at most
  //     γ_{n−1}·Σ|t| with γ_k = kε/(1−kε) (Higham, Accuracy and Stability of
  //     Numerical Algorithms, §3.1) — computed here from the terms themselves.
  const pairs = (PARTICLE_SET.particles * (PARTICLE_SET.particles - 1)) / 2;
  let absoluteSum = 0.0;
  for (let i = 0; i < PARTICLE_SET.particles; i += 1) {
    for (let j = i + 1; j < PARTICLE_SET.particles; j += 1) {
      absoluteSum += Math.abs(pairEnergy(i, j));
    }
  }
  const eps = Number.EPSILON;
  const gamma = ((pairs - 1) * eps) / (1 - (pairs - 1) * eps);
  const reorderBound = gamma * absoluteSum;
  const samples = [
    ...skipped.map((pair) => ({
      input: { probe: 'skipped_cell_pair', ci: pair.ci, cj: pair.cj, box_distance_km: pair.distance_km },
      error: Math.abs(pair.contribution),
    })),
    { input: { probe: 'aggregate_vs_pair_loop' }, error: aggregate },
  ];
  const minDistance = skipped.reduce((least, pair) => Math.min(least, pair.distance_km), Infinity);
  return {
    samples,
    maxError: Math.max(worstSkipped, aggregate),
    resolution: samples.length,
    enclosure: {
      argument: 'the kernel is identically zero at and beyond its support, and the box distance '
        + 'lower-bounds every particle distance across the two cells, so every skipped cell pair '
        + 'contributes exactly nothing; what remains is the summation order, bounded by '
        + 'γ_(n−1)·Σ|t| (Higham §3.1)',
      support_km: PARTICLE_SET.support_km,
      cells: spec.cells,
      skipped_cell_pairs: skipped.length,
      min_skipped_box_distance_km: Number.isFinite(minDistance) ? minDistance : null,
      measured_reorder_error: aggregate,
      summation_terms: pairs,
      absolute_term_sum: absoluteSum,
      reorder_bound: reorderBound,
    },
    boundError: worstSkipped + reorderBound,
  };
}

function measureIndexLookup(spec) {
  const scan = scanLookupJs();
  const index = indexWorkTable().rows.find((row) => row.buckets === spec.buckets);
  if (!index) fail(`buckets ${spec.buckets} is not a member of the declared space`);
  const samples = index.perQuery.map((answer, position) => ({
    input: { probe: 'query', query: answer.query },
    error: answer.hit === scan.perQuery[position].hit ? 0 : 1,
  }));
  return {
    samples,
    maxError: samples.reduce((worst, sample) => Math.max(worst, sample.error), 0),
    resolution: samples.length,
    enclosure: {
      argument: 'the index and the scan answer the same question with the same comparison, and the '
        + 'bucket a key is placed in during the build is the bucket it is looked up in, so every '
        + 'answer is identical by construction — probed query by query, not assumed',
      buckets: spec.buckets,
      entries: INDEX_ENTRIES,
      queries: INDEX_QUERIES,
      probes: samples.length,
    },
    boundError: 0,
  };
}

function measureSeriesTruncation(spec) {
  const { full } = seriesWorkTable();
  const row = prefixSumJs(spec.depth);
  const difference = Math.abs(row.sum - full.sum);
  return {
    samples: [{ input: { probe: 'prefix_vs_full_series', depth: spec.depth }, error: difference }],
    maxError: difference,
    resolution: 1,
    enclosure: {
      argument: 'the discarded tail of a geometric series is bounded by 2^(1−depth) in closed form; '
        + 'the bound is checked to cover the measured difference rather than replacing it',
      formula: '2^(1-depth)',
      terms: SERIES_TERMS,
      depth: spec.depth,
      tail_bound: row.tail_bound,
      measured_difference: difference,
    },
    boundError: row.tail_bound,
  };
}

const MEASURE = {
  'particle-partition': measureParticlePartition,
  'index-lookup': measureIndexLookup,
  'series-truncation': measureSeriesTruncation,
};

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

/**
 * Build a structural witness by measurement. Refuses to build one that its own
 * tolerance would reject: an unsound member is a hypothesis about soundness, and
 * this function does not manufacture those.
 */
export function buildStructuralWitness({ workload = 'particle-partition', member = null, tolerance = null } = {}) {
  const declared = STRUCTURAL_WITNESS_SPECS[workload];
  if (!declared) fail(`unknown structural workload '${workload}'; declared: ${STRUCTURAL_WITNESS_KINDS.join(', ')}`);
  const chosen = { ...declared.defaultMember, ...(member ?? {}) };
  const key = Object.keys(chosen)[0];
  const value = chosen[key];
  if (!declared.space.includes(value)) {
    fail(`${key} = ${value} is not a member of the declared space ${JSON.stringify(declared.space)}`);
  }
  const tol = tolerance ?? declared.tolerance;

  const spec = workload === 'particle-partition'
    ? {
      workload, observable: 'interaction_sum_km', particles: PARTICLE_SET.particles,
      lattice: PARTICLE_SET.lattice, jitter_km: PARTICLE_SET.jitter_km,
      support_km: PARTICLE_SET.support_km, cells: value,
    }
    : workload === 'index-lookup'
      ? {
        workload, observable: 'lookup_answers', entries: INDEX_ENTRIES,
        queries: INDEX_QUERIES, buckets: value,
      }
      : {
        workload, observable: 'series_sum', terms: SERIES_TERMS, decay: 0.5, depth: value,
      };

  const measured = MEASURE[workload](spec);
  if (measured.maxError > tol) {
    fail(`this member is not sound under the declared tolerance: measured differential `
      + `${measured.maxError} exceeds ${tol} — the witness would be a claim, not evidence`);
  }

  const phiMap = { kind: declared.phiKind, ...memberMapDetail(workload, value) };
  const inverseMap = { kind: declared.inverseKind, ...memberMapDetail(workload, value) };
  const domain = { spec, digest: recordDigest(spec), resolution: measured.resolution };
  const differentialBody = {
    status: 'pass',
    domainDigest: domain.digest,
    resolution: domain.resolution,
    samples: measured.samples,
    maxError: measured.maxError,
  };
  const boundBody = {
    kind: 'analytic',
    status: 'pass',
    domainDigest: domain.digest,
    enclosure: measured.enclosure,
    maxError: measured.boundError,
  };
  return {
    format: WITNESS_FORMAT,
    from: declared.from,
    to: declared.to,
    phi: { map: phiMap, digest: recordDigest(phiMap), typeCheck: memberTypeCheck(workload) },
    inverse: { map: inverseMap, digest: recordDigest(inverseMap), typeCheck: memberTypeCheck(workload) },
    domain,
    tolerance: tol,
    differential: { ...differentialBody, digest: recordDigest(differentialBody) },
    bound: { ...boundBody, digest: recordDigest(boundBody) },
  };
}

function memberMapDetail(workload, value) {
  if (workload === 'particle-partition') {
    return {
      method: 'counting sort of particle indices by cell (x/s, y/s), s = extent / cells',
      extent_km: PARTICLE_SET.extent_km,
      cells: value,
      order: 'cell index ascending, particle index stable within a cell',
    };
  }
  if (workload === 'index-lookup') {
    return {
      method: 'counting sort of entry indices by key % buckets, prefix sums give each bucket its slice',
      buckets: value,
      collision_handling: 'the bucket is scanned in key order until the key matches',
    };
  }
  return {
    method: 'the first `depth` terms of a geometric series, in order',
    depth: value,
    tail: 'discarded, and bounded by 2^(1-depth)',
  };
}

function memberTypeCheck(workload) {
  if (workload === 'particle-partition') {
    return { status: 'pass', from: ['L', 'L'], to: ['dimensionless', 'dimensionless'] };
  }
  if (workload === 'index-lookup') {
    return { status: 'pass', from: ['int', 'int'], to: ['int', 'int'] };
  }
  return { status: 'pass', from: ['int'], to: ['dimensionless'] };
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * Recompute a structural witness from its declared domain and hold it to the
 * result. When a candidate is supplied, execute its payload and require the
 * program to reproduce the member the witness claims.
 */
export async function verifyStructuralWitness(witness, candidate = null) {
  if (!witness || witness.format !== WITNESS_FORMAT) fail('witness format is not representation-witness-v1');
  const spec = witness.domain?.spec;
  const { declared } = memberOf(spec);
  const workload = spec.workload;
  if (witness.from !== declared.from || witness.to !== declared.to) {
    fail(`this workload's verifier is bound to ${declared.from} -> ${declared.to}, `
      + `not ${witness.from} -> ${witness.to}`);
  }
  if (witness.phi?.map?.kind !== declared.phiKind || witness.inverse?.map?.kind !== declared.inverseKind) {
    fail(`phi/inverse maps are not the ${workload} maps this verifier executes`);
  }
  if (typeof witness.tolerance !== 'number' || !Number.isFinite(witness.tolerance) || witness.tolerance < 0) {
    fail('witness tolerance must be a finite non-negative number');
  }
  const member = declared.member(spec);
  const key = Object.keys(member)[0];
  if (!declared.space.includes(member[key])) {
    fail(`${key} = ${member[key]} is not a member of the declared space ${JSON.stringify(declared.space)}`);
  }

  // Rebuild from the declared domain alone: the recorded numbers must be the
  // recomputation's, not a table the candidate carried in.
  const expected = buildStructuralWitness({ workload, member });
  if (witness.domain.digest !== expected.domain.digest) {
    fail('witness domain digest does not match the recomputed domain for this member');
  }
  if (witness.domain.resolution !== expected.domain.resolution) {
    fail(`recorded resolution ${witness.domain.resolution} does not match the `
      + `${expected.domain.resolution} probes this spec enumerates`);
  }
  if (witness.differential?.maxError !== expected.differential.maxError) {
    fail(`recorded differential maxError ${witness.differential?.maxError} does not match `
      + `recomputation ${expected.differential.maxError}`);
  }
  if (witness.differential?.samples?.length !== expected.differential.samples.length
    || witness.differential.samples.some((sample, index) => sample.error !== expected.differential.samples[index].error)) {
    fail('recorded differential samples do not match recomputation');
  }
  if (expected.differential.maxError > witness.tolerance) {
    fail(`differential max error ${expected.differential.maxError} exceeds the witness tolerance ${witness.tolerance}`);
  }
  // The analytic bound must be at least as large as the measured difference:
  // a bound tighter than the truth is not a bound.
  if (typeof witness.bound?.maxError !== 'number' || witness.bound.maxError !== expected.bound.maxError) {
    fail(`recorded bound maxError ${witness.bound?.maxError} does not match the analytic bound `
      + `${expected.bound.maxError}`);
  }
  if (expected.bound.maxError < expected.differential.maxError) {
    fail(`the analytic bound ${expected.bound.maxError} is tighter than the measured differential `
      + `${expected.differential.maxError}: the argument does not cover the truth`);
  }
  if (witness.bound.maxError > witness.tolerance) {
    fail(`bound max error ${witness.bound.maxError} exceeds the witness tolerance ${witness.tolerance}`);
  }

  // When the candidate carries the program, the program must reproduce the
  // member the witness names — the witness binds to an artifact, not an idea.
  let payloadExecuted = false;
  if (candidate && candidate.payload && typeof candidate.payload.text === 'string') {
    payloadExecuted = true;
    const observed = executePayloadMember(candidate.payload.text, declared.file);
    if (observed.status !== 'ok') {
      fail(`the candidate payload did not run: ${observed.reason}`);
    }
    if (observed.member !== member[key]) {
      fail(`the candidate payload returns ${key} = ${observed.member}, but the witness claims ${member[key]}`);
    }
  }

  const body = {
    status: 'pass',
    witnessDigest: recordDigest(witness),
    phiDigest: witness.phi.digest,
    domainDigest: witness.domain.digest,
    resolution: expected.domain.resolution,
    maxError: expected.differential.maxError,
    boundError: expected.bound.maxError,
    verifier: 'structural-workload',
    workload,
    member,
    payloadExecuted,
  };
  return { ...body, digest: recordDigest(body) };
}

/** Execute a program payload and return the member its search returns. */
function executePayloadMember(source, file) {
  const dir = mkdtempSync(join(tmpdir(), 'es-structural-witness-'));
  try {
    const path = join(dir, 'payload.es');
    writeFileSync(path, source);
    const cli = fileURLToPath(new URL('../bin/eigenstate.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'solve', '--json', path], {
      encoding: 'utf8', timeout: 120000,
    });
    const stdout = result.stdout ?? '';
    const { records } = splitSolveOutput(stdout);
    const record = Array.isArray(records) ? records[0] : null;
    const winner = record?.eigenstates?.[0];
    if (!winner) {
      return { status: 'failed', reason: (stdout.split('\n').find(Boolean) ?? `exit ${result.status}`).slice(0, 160) };
    }
    const config = Object.values(winner.config ?? {})[0];
    const numeric = typeof config === 'number' ? config : Number(String(config).replace(/^\D+/, ''));
    return { status: 'ok', member: numeric, record };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
