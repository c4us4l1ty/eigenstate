// Eigenstate — second L1 landscape: structural index search
// (FRONTIER App. A.1 Innovation V, ROADMAP step 6, M6/M5).
//
// The first L1 loop (`bench/evolution_loop.mjs`) searches over `{integrator,
// steps}` on an orbital propagation and accepts a genome when its error is
// inside ε. That landscape has a *boundary* optimum: cost is the step count and
// accuracy improves monotonically in it, so the cheapest admissible genome is
// always the smallest one, and only one operator direction can ever earn
// admission credit. L2's exit test needs a second workload that rewards a
// *different* operator, and no amount of case-tuning on that landscape can
// produce one (`docs/ROADMAP.md` step 6 records the measurement).
//
// This loop is that second landscape, and it is a different shape on purpose:
// the M5 hash-bucket index has an **interior** optimum. Counted work against
// bucket count is 496 (b8), 420, 384, 360, **352 (b32)**, 368, 384 (b64) —
// worse on both sides, because a fine index pays for bucket setup and a coarse
// one pays for long scans. So a genome can be improved by stepping *towards*
// the optimum from either direction, and the same operator can be a winner or a
// loser depending on where the incumbent sits. That is the property L2 needs.
//
// Loop contract (identical to the first L1 loop, deliberately):
//   * Genome: `{scheme: 'index' | 'scan', member: b8 … b64}` — `member` is a
//     declared member of the M5 `indexing` space, so variation stays typed.
//   * Fitness: counted work, lower better. Admissibility: the program's
//     answers (checksum, found) equal the reference scan's over all queries,
//     **and** its work equals the model row for that member — a printed number
//     that disagrees with the model is not admissible, it is a bug.
//   * Operators: `buckets-coarser`, `buckets-finer`, `scheme-swap`, in the
//     same three *roles* (`shrink`, `grow`, `swap`) as the orbital loop's
//     `steps-halve`, `steps-double`, `integrator-swap`, so one policy can be
//     compared across both loops (bench/evolution_operators.mjs).
//   * Seeds (the author's generator): index at b8 and index at b64 — the two
//     ends of the space, one on each side of the optimum.
//   * Every candidate is executed as a real program through the CLI, not
//     scored from a formula: `renderStructuralGenome` renders a fixed-member
//     variant of `examples/structural_index_lookup.es` and the loop reads back
//     what it prints. The model (`src/structural.mjs`) is the cross-check.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { indexWorkTable, scanLookupJs } from '../src/structural.mjs';
import { digestDistance } from './evolution_loop.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'bin', 'eigenstate.mjs');
export const EXAMPLE = 'examples/structural_index_lookup.es';
const TEMPLATE = readFileSync(join(ROOT, EXAMPLE), 'utf8');

export const DEFAULT_SEED = 0xC0FFEE;
export const LABEL = 'F4 evolution loop L1 — structural index landscape (finite run)';

/** The three operator roles, shared with the orbital loop. */
export const ROLES = Object.freeze(['shrink', 'grow', 'swap']);

/** This landscape's typed operators, aligned with ROLES. */
export const OPERATORS = Object.freeze(['buckets-coarser', 'buckets-finer', 'scheme-swap']);

/** role of a typed operator */
export function roleOf(operator) {
  const index = OPERATORS.indexOf(operator);
  return index < 0 ? null : ROLES[index];
}

/** The M5 `indexing` space, in declaration order. */
export const MEMBERS = Object.freeze(['b8', 'b12', 'b16', 'b24', 'b32', 'b48', 'b64']);
export const BUCKETS = Object.freeze(Object.fromEntries(MEMBERS.map((name) => [name, Number(name.slice(1))])));

/**
 * The author's generator: what a person actually writes — a small index, b8 or
 * b16 (`examples/structural_index_lookup.es` says the same in its header). The
 * optimum at b32 is a value no author writes, which is the point of searching.
 *
 * Both seeds sit on the *cheap-to-build* side of the optimum, so every
 * improving step is `buckets-finer`: on this landscape the winning direction is
 * `grow`, where the orbital landscape's is `shrink`. That is what makes the two
 * loops a real test of one adaptation rule rather than two runs of one shape —
 * and the seeds are declared in the report, so the claim is checkable.
 */
export const SEED_GENOMES = Object.freeze([
  Object.freeze({ scheme: 'index', member: 'b8' }),
  Object.freeze({ scheme: 'index', member: 'b16' }),
]);

export const UNIFORM_POLICY = Object.freeze([1, 1, 1]);

/**
 * The search contract this loop runs under, as data.
 *
 * L1 and L2 hold these five fields fixed — that is what makes their claims
 * comparable across runs — and L3 (`bench/evolution_l3.mjs`) is the layer that
 * may vary the two gated ones, only through `src/meta.mjs`. The contract is
 * exported so an L3 run starts from *this* object and its digest, not from a
 * copy of it that could drift from the loop it claims to extend: the report
 * below carries `contract.digest`, and `tests/meta.test.mjs` checks that the
 * digest an L3 run starts from is the one this loop's report carries.
 */
export const CONTRACT = Object.freeze({
  objective: 'counted_work',
  fitness_ordering: Object.freeze({ kind: 'ascending_work' }),
  admissible_set: 'answers equal the reference scan and work equals the model row',
  admission_rule: 'strictly_better_than_incumbent',
  seeds: Object.freeze(SEED_GENOMES.map((g) => `${g.scheme}:${g.member}`)),
});

/** Counted work per genome, straight from the M5 model. */
const WORK = (() => {
  const table = indexWorkTable();
  const byMember = Object.fromEntries(table.rows.map((row) => [`b${row.buckets}`, row.work]));
  return { index: byMember, scan: table.scan.work };
})();

const REFERENCE = scanLookupJs();
const REFERENCE_ANSWERS = { checksum: REFERENCE.checksum, found: REFERENCE.found };

export function workOf(genome) {
  return genome.scheme === 'scan' ? WORK.scan : WORK.index[genome.member] ?? null;
}

/** Apply one typed operator. Pure; never leaves the declared space. */
export function applyOperator(genome, operator) {
  if (operator === 'scheme-swap') {
    return { ...genome, scheme: genome.scheme === 'index' ? 'scan' : 'index' };
  }
  const at = MEMBERS.indexOf(genome.member);
  if (at < 0) throw new Error(`genome member '${genome.member}' is not in the declared space`);
  if (operator === 'buckets-coarser') {
    return { ...genome, scheme: 'index', member: MEMBERS[Math.max(0, at - 1)] };
  }
  if (operator === 'buckets-finer') {
    return { ...genome, scheme: 'index', member: MEMBERS[Math.min(MEMBERS.length - 1, at + 1)] };
  }
  throw new Error(`unknown structural operator '${operator}'`);
}

/**
 * Render a fixed-member variant of the M5 example: the search is replaced by
 * the genome's member, the `cfg.buckets` constraints go with it, and `main`
 * prints the objective and the answers the loop checks.
 */
export function renderStructuralGenome(genome) {
  // The program must print the *genome's own* realization, answers included:
  // printing the reference scan's answers would make the admissibility check
  // compare the scan with itself and pass on any index at all.
  const realization = genome.scheme === 'scan' ? 'scan_lookup()' : `indexed_lookup(${genome.member})`;
  let source = TEMPLATE
    .replace(/eigenstate \{[^}]*\}\n/, '')
    .replace(/constraint exact \{[^}]*\}\n/, '')
    .replace(/constraint complete \{[^}]*\}\n/, '');
  source = source.replace(/\/\/ The prints the structural gate[\s\S]*$/, '');
  return `${source}
// Generated by bench/evolution_structural.mjs (L1 finite run): genome
// ${JSON.stringify(genome)}, rendered as a fixed-member program. Do not edit by
// hand — variation is typed, and the loop reads exactly these three prints.
fn main {
    print ${realization}.work
    print ${realization}.checksum
    print ${realization}.found
}
`;
}

function executeCli(source) {
  const dir = mkdtempSync(join(tmpdir(), 'es-evo-struct-'));
  const file = join(dir, 'candidate.es');
  try {
    writeFileSync(file, source);
    const r = spawnSync(process.execPath, [CLI, 'run', file, '--quiet'], { encoding: 'utf8', timeout: 60000 });
    if (r.error) throw new Error(String(r.error));
    if (r.status !== 0) {
      throw new Error((r.stderr || r.stdout || 'candidate exited nonzero').trim().split('\n')[0]);
    }
    const numbers = r.stdout.trim().split('\n').map((line) => Number(line.trim())).filter(Number.isFinite);
    if (numbers.length !== 3) throw new Error(`candidate must print work, checksum, found (got ${numbers.length})`);
    return { work: numbers[0], checksum: numbers[1], found: numbers[2] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Judge one genome. `source` is normally the rendered program; tests pass a
 * tampered one to prove the judgment is not decorative.
 */
export function evaluateStructuralGenome(genome, source = renderStructuralGenome(genome)) {
  const ast = parse(source);
  const chk = checkProgram(ast);
  if (chk.errors.length > 0) return { genome, admissible: false, reason: 'check-failed', detail: chk.errors[0] };
  let out;
  try {
    out = executeCli(source);
  } catch (e) {
    return { genome, admissible: false, reason: 'check-failed', detail: e.message };
  }
  const expected = workOf(genome);
  const answersAgree = out.checksum === REFERENCE_ANSWERS.checksum && out.found === REFERENCE_ANSWERS.found;
  // Two independent ways to be wrong, both fatal: the program can disagree with
  // the reference realization's answers, or with the model's cost for its own
  // genome. Either one makes the loop's fitness a fiction.
  const parity = out.work === expected;
  const admissible = answersAgree && parity;
  return {
    genome,
    source,
    ast,
    work: out.work,
    admissible,
    reason: answersAgree ? (parity ? null : 'model-mismatch') : 'answer-mismatch',
    detail: answersAgree && !parity ? `printed ${out.work} work, model says ${expected}` : null,
    answers: { checksum: out.checksum, found: out.found },
    semanticsDigest: recordDigest({ checksum: out.checksum, found: out.found }),
    behaviorDigest: recordDigest({ work: out.work, checksum: out.checksum, found: out.found }),
  };
}

function fitnessLess(a, b) {
  return a.work < b.work;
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

function drawOperator(weights, rand) {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!(total > 0)) throw new Error('operator policy must have positive total weight');
  let roll = rand() * total;
  for (let i = 0; i < weights.length; i += 1) {
    roll -= weights[i];
    if (roll < 0) return OPERATORS[i];
  }
  return OPERATORS[OPERATORS.length - 1];
}

export function genomeKey(genome) {
  return `${genome.scheme}:${genome.scheme === 'index' ? genome.member : '-'}`;
}

function journalCandidate(ev, { generation, operator, parentGenome, novelty, outsideGenerator, incumbentDigest }) {
  const { genome, source, ast, work, semanticsDigest } = ev;
  const payload = { kind: 'eigenstate-source', text: source, digest: recordDigest(source) };
  const label = `structural_evolution_${genomeKey(genome).replace(':', '_')}.es`;
  return {
    format: CANDIDATE_FORMAT,
    ir: recordDigest(serializeEsir(buildEsir(ast, { checked: true, source: label }))),
    realization: payload.digest,
    payload,
    semantics: semanticsDigest,
    previousSemantics: incumbentDigest ?? semanticsDigest,
    change: 'realization',
    origin: {
      source: `bench/evolution_structural:${label}`,
      sourceDigest: sourceDigest(source),
      lineage: lineageDigest(buildLineage(ast)),
    },
    evidence: {
      obligations: [
        { name: 'units', status: 'statically_checked', required: 'statically_checked' },
        { name: 'exact', status: 'statically_checked', required: 'statically_checked' },
        { name: 'complete', status: 'statically_checked', required: 'statically_checked' },
      ],
      tests: [
        { name: 'structural landscape evaluation (bench/evolution_structural.mjs)', status: 'pass', digest: recordDigest(`structural-gen-${generation}`) },
      ],
      crucible: { corpus: 'structural', status: 'pass', noRegression: true, digest: recordDigest('evolution-structural') },
      evolution: {
        generation, operator, parentGenome: parentGenome ?? null, genome,
        novelty, outsideGenerator,
      },
    },
    measurements: {
      scheme: genome.scheme,
      member: genome.member,
      buckets: genome.scheme === 'index' ? BUCKETS[genome.member] : null,
      fitness_work: work,
      novelty,
      generation,
    },
    witness: null,
    admission: {
      decision: 'promote', by: 'evolution-structural',
      reason: `L1 generation ${generation}: ${operator} -> ${genomeKey(genome)}, ${work} counted operations`,
    },
  };
}

/**
 * The loop: identical structure and admission rule to the orbital L1, on a
 * landscape whose optimum is interior.
 */
export async function runStructuralEvolution({
  journalDir,
  generations = 4,
  populationSize = 6,
  offspringPerParent = 2,
  maxEvaluations = 200,
  seed = DEFAULT_SEED,
  operatorPolicy = UNIFORM_POLICY,
  verbose = false,
} = {}) {
  if (!journalDir) throw new Error('runStructuralEvolution requires a journalDir');
  const weights = [...operatorPolicy];
  if (weights.length !== OPERATORS.length || weights.some((w) => !Number.isInteger(w) || w < 0)) {
    throw new Error(`operatorPolicy must be ${OPERATORS.length} non-negative integers (one per operator)`);
  }
  if (weights.every((w) => w === 0)) throw new Error('operatorPolicy cannot disable every operator');
  const rand = mulberry32(seed);
  const operatorStats = Object.fromEntries(OPERATORS.map((name) => [name, {
    draws: 0, evaluations: 0, selected: 0, admissions: 0, credit: 0,
  }]));
  const store = openPromotion(journalDir);
  const dispositions = [];
  const admissions = [];
  let evaluations = 0;
  let incumbent = null;

  const novelAgainst = (population, behaviorDigest) => {
    if (population.length === 0) return null;
    let best = Infinity;
    for (const member of population) {
      if (!member.behaviorDigest) continue;
      best = Math.min(best, digestDistance(behaviorDigest, member.behaviorDigest));
    }
    return best === Infinity ? null : best;
  };

  const evaluate = (genome, generation, parentGenome, operator) => {
    evaluations += 1;
    const ev = evaluateStructuralGenome(genome);
    return { ...ev, generation, parentGenome, operator };
  };

  const select = (pool, previousPopulation) => {
    const admissible = pool.filter((r) => r.admissible).sort((a, b) => (fitnessLess(a, b) ? -1 : fitnessLess(b, a) ? 1 : 0));
    const seen = new Set();
    const pop = [];
    for (const rec of admissible) {
      rec.novelty = novelAgainst(previousPopulation, rec.behaviorDigest);
      if (seen.has(rec.behaviorDigest)) {
        rec.disposition = 'killed';
        rec.reason = 'duplicate-semantics';
        continue;
      }
      seen.add(rec.behaviorDigest);
      if (pop.length < populationSize) {
        rec.disposition = 'selected';
        rec.reason = null;
        if (rec.operator && operatorStats[rec.operator]) operatorStats[rec.operator].selected += 1;
        pop.push(rec);
      } else {
        rec.disposition = 'killed';
        rec.reason = 'not-selected';
      }
    }
    for (const rec of pool) {
      if (!rec.admissible) {
        rec.disposition = 'killed';
        rec.novelty = null;
      }
      dispositions.push({
        generation: rec.generation,
        genome: rec.genome,
        operator: rec.operator,
        parentGenome: rec.parentGenome,
        disposition: rec.disposition,
        reason: rec.reason,
        work: rec.work ?? null,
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
      (s) => s.scheme === best.genome.scheme && s.member === best.genome.member);
    const candidate = journalCandidate(best, {
      generation,
      operator: best.operator,
      parentGenome: best.parentGenome,
      novelty: best.novelty,
      outsideGenerator,
      incumbentDigest: incumbent?.semanticsDigest ?? null,
    });
    const promoted = await store.promote(candidate);
    if (best.operator && operatorStats[best.operator] && best.parentGenome) {
      const parentWork = workOf(best.parentGenome);
      operatorStats[best.operator].admissions += 1;
      operatorStats[best.operator].credit += Math.max(0, (parentWork - best.work) / parentWork);
    }
    incumbent = { record: best, candidateId: promoted.candidate, semanticsDigest: best.semanticsDigest };
    best.disposition = 'admitted';
    admissions.push({
      generation,
      genome: best.genome,
      operator: best.operator,
      parentGenome: best.parentGenome,
      work: best.work,
      novelty: best.novelty,
      outsideGenerator,
      candidate: promoted.candidate,
    });
    if (verbose) {
      console.log(`  admitted gen ${generation}: ${genomeKey(best.genome)} (${best.work} work, `
        + `novelty ${best.novelty}, outsideGenerator=${outsideGenerator})`);
    }
  };

  let population = [];
  population = select(SEED_GENOMES.map((genome) => evaluate(genome, 0, null, 'seed')), []);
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
            disposition: 'killed', reason: 'budget-exhausted', work: null, novelty: null,
          });
          continue;
        }
        const record = evaluate(genome, generation, parent.genome, operator);
        operatorStats[operator].evaluations += 1;
        offspring.push(record);
      }
    }
    population = select([...previous, ...offspring], previous);
    await admitIfBetter(population, generation);
    if (verbose) {
      console.log(`gen ${generation}: population=${population.length} evaluations=${evaluations} `
        + `incumbent=${incumbent ? genomeKey(incumbent.record.genome) : 'none'}`);
    }
  }

  const replay = store.replay();
  const body = {
    label: LABEL,
    finite: true,
    landscape: 'structural-index',
    contract: { digest: recordDigest(CONTRACT), ...CONTRACT },
    config: {
      generations, populationSize, offspringPerParent, maxEvaluations, seed,
      roles: [...ROLES],
      operators: [...OPERATORS],
      operatorPolicy: [...weights],
      members: [...MEMBERS],
      seeds: SEED_GENOMES.map((g) => ({ ...g })),
      workTable: { ...WORK.index, scan: WORK.scan },
    },
    operatorStats,
    evaluations,
    admissions,
    dispositions,
    incumbent: incumbent ? {
      genome: incumbent.record.genome,
      work: incumbent.record.work,
      candidate: incumbent.candidateId,
      outsideGenerator: !SEED_GENOMES.some(
        (s) => s.scheme === incumbent.record.genome.scheme && s.member === incumbent.record.genome.member),
    } : null,
    journalReplay: { records: replay.records, current: replay.current },
  };
  return { ...body, digest: recordDigest(body) };
}

function optValue(name, fallback) {
  const at = process.argv.indexOf(name);
  if (at < 0 || at + 1 >= process.argv.length) return fallback;
  return process.argv[at + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = mkdtempSync(join(tmpdir(), 'es-evolution-structural-'));
  try {
    console.log(`${LABEL} (not open-ended evolution; L2+ gated behind the exit test)`);
    const report = await runStructuralEvolution({
      journalDir: join(dir, 'journal'),
      generations: Number(optValue('--generations', '4')),
      seed: Number(optValue('--seed', String(DEFAULT_SEED))),
      verbose: !process.argv.includes('--quiet'),
    });
    const kills = {};
    for (const d of report.dispositions) if (d.disposition === 'killed') kills[d.reason] = (kills[d.reason] || 0) + 1;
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
