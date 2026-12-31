// Eigenstate — the meta-constraint gate (FRONTIER App. A.1, the L3 rule)
//
// The meta-evolution stack has four layers, and each one may vary less than the
// one below it:
//
//   L1  the program:          a genome (integrator, step count, bucket scheme…)
//   L2  the operators:        which variation steps the loop prefers
//   L3  the search contract:  the objective, the fitness ordering
//   L4  the ontology:         what a genome or a realization *is*
//
// L1 and L2 keep the contract fixed, on purpose: a loop whose operators evolve
// while its objective drifts cannot be credited for what it found. L3 is the
// layer allowed to change the contract — and the architecture's rule, written
// down before any of this was code, is that an evolving objective with no
// invariant above it is Goodhart's law with a store file. So L3 is admitted
// only under an *external, versioned* meta-constraint that the evolution itself
// cannot amend. This module is that gate.
//
// What the gate decides, and why each part is here:
//
//   * Three fields are frozen above every version: the **admissible set**, the
//     **admission rule** and the **seeds**. An objective that may redefine
//     correctness is not an objective any more; the admissible set *is* the
//     definition of correct, and the admission rule and seeds define what the
//     search is. No meta-constraint may permit them (`meta-frozen`), so the
//     rule that admits a change can never be the rule under change.
//   * Two fields are **gated**: the objective and the fitness ordering. They may
//     change only when a meta-constraint that the run recorded at open time
//     permits the field (`meta-not-permitted` otherwise).
//   * The meta-constraint is **data with a digest**. A run records the digest it
//     opened with; a spec that arrives mid-run with a different digest is an
//     amendment, and is refused (`meta-amended`) — a new version is a new run,
//     so every contract change is traceable to a document that existed before
//     the change it licensed.
//   * **Orderings and objectives are shipped code, named by data.** A proposal
//     names a kind from `ORDERINGS`, or an objective from `OBJECTIVES`; the
//     digest covers the name and its parameters. A name that is not in a table
//     cannot be executed and is refused (`meta-unknown-ordering`,
//     `meta-unknown-objective`) rather than reinterpreted — and that refusal is
//     above the meta-constraint, so no document can license a vocabulary the
//     gate does not ship.
//   * **Invariants are shipped checks, named by data.** A meta-constraint names
//     the checks a change must pass and the bounds it must stay inside. The
//     checks run on measurements, not on the proposal's own arithmetic: the
//     winner under the new ordering must be inside the ceiling the
//     meta-constraint declared (`meta-invariant`), and the ceiling factor must
//     not exceed the declared bound (`meta-bound`).
//
// What this module does *not* claim: that a meta-constraint is legitimate
// because it exists. It is an artifact authored by a person, with a version and
// a digest, and it is only as good as the invariants shipped in `INVARIANTS`.
// The gate makes the chain auditable; it cannot make the author honest.
import { recordDigest } from './promotion.mjs';

export const META_FORMAT = 'eigenstate-meta-constraint-v1';
export const CHANGE_FORMAT = 'eigenstate-contract-change-v1';

/** Fields no meta-constraint may ever permit. */
export const FROZEN_FIELDS = Object.freeze(['admissible_set', 'admission_rule', 'seeds']);

/** Fields a meta-constraint may permit, one named field at a time. */
export const GATED_FIELDS = Object.freeze(['objective', 'fitness_ordering']);

export class MetaConstraintError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MetaConstraintError';
    this.code = code;
  }
}

function refuse(code, message) {
  throw new MetaConstraintError(code, message);
}

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

// ---------------------------------------------------------------------------
// Objectives: the closed set a proposal may name
//
// An objective is the quantity a loop minimises. The gate does not evaluate it
// (a loop does that, and prints what it measured); it decides whether the
// *name* is one this repository ships, with a stated unit, so that a proposal
// cannot smuggle in a quantity nobody defined. One objective is shipped,
// because one is what every loop here actually computes.
// ---------------------------------------------------------------------------

export const OBJECTIVES = Object.freeze({
  counted_work: Object.freeze({
    unit: 'counted_operations',
    describe: 'operations the realization executes, counted by the workload model',
  }),
});

// ---------------------------------------------------------------------------
// Orderings: the closed set a proposal may name
//
// A fitness ordering is a total order over evaluated candidates. It is code
// because it must run; it is named by data because the digest of a contract has
// to cover *which* order it adopted, and because an ordering nobody shipped is
// an ordering nobody reviewed.
// ---------------------------------------------------------------------------

/** The candidate key used for tie-breaking: index members by buckets, scan last. */
const keyOf = (row) => (row.genome.scheme === 'scan' ? 'scan' : row.genome.member);

const byWork = (a, b) => (a.work - b.work) || (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0);
const bucketsOf = (row) => (row.genome.scheme === 'scan' ? Infinity : Number(row.genome.member.slice(1)));

export const ORDERINGS = Object.freeze({
  /**
   * The L1/L2 contract's ordering: lowest counted work first.
   *
   * This is the one every loop below L3 uses, unchanged. It is in the table so
   * the contract can name it (and digest it), not so L3 can adopt it — adopting
   * it is a no-op change.
   */
  ascending_work: Object.freeze({
    describe: () => 'lowest counted work first',
    order: (rows) => [...rows].sort(byWork),
  }),

  /**
   * The L3 proposal this repository exercises: accept a realization whose work
   * is within `factor` of the best, then prefer the smallest index.
   *
   * It is a *deployment* preference, not a measured cost: the same measured set
   * is re-ranked, so nothing about the workload is re-measured. The factor is
   * the trade-off the meta-constraint bounds.
   */
  work_ceiling_then_buckets: Object.freeze({
    describe: (spec) => `work within ${spec.factor}× of the best, then the smallest index`,
    order: (rows, spec) => {
      const best = Math.min(...rows.map((r) => r.work));
      const ceiling = spec.factor * best;
      return [...rows].sort((a, b) => {
        const ain = a.work <= ceiling;
        const bin = b.work <= ceiling;
        if (ain !== bin) return ain ? -1 : 1;
        if (ain && bin) return (bucketsOf(a) - bucketsOf(b)) || byWork(a, b);
        return byWork(a, b);
      });
    },
  }),

  /**
   * A falsifier, shipped so the gate can be shown refusing one: "prefer the
   * scan, whatever it costs". On the M5 landscape that is 2080 work against a
   * best of 352 — the ordering the ceiling invariant exists to stop.
   */
  prefer_scan_then_buckets: Object.freeze({
    describe: () => 'the scan first, then the smallest index',
    order: (rows) => [...rows].sort((a, b) => {
      const as = a.genome.scheme === 'scan' ? 0 : 1;
      const bs = b.genome.scheme === 'scan' ? 0 : 1;
      return (as - bs) || (bucketsOf(a) - bucketsOf(b)) || byWork(a, b);
    }),
  }),
});

/** Sort `rows` best-first under an ordering spec, refusing a kind nobody shipped. */
export function orderRows(spec, rows) {
  const ordering = ORDERINGS[spec?.kind];
  if (!ordering) {
    refuse('meta-unknown-ordering',
      `fitness ordering '${spec?.kind}' is not shipped code; the gate executes only orderings in ORDERINGS (${Object.keys(ORDERINGS).join(', ')})`);
  }
  if (rows.length === 0) refuse('meta-empty', 'a fitness ordering needs at least one evaluated candidate');
  return ordering.order(rows, spec);
}

/** The sentence a change record and a refusal both quote. */
export function describeOrdering(spec) {
  const ordering = ORDERINGS[spec?.kind];
  return ordering ? ordering.describe(spec) : `unknown ordering '${spec?.kind}'`;
}

// ---------------------------------------------------------------------------
// Invariants: the checks a meta-constraint may name
//
// Each check runs on the measured rows, not on the proposal's description of
// itself, and returns null when it holds or a sentence explaining why not.
// ---------------------------------------------------------------------------

/** The winner under the proposed ordering must be inside the declared ceiling. */
function workCeilingKept({ contractAfter, rows, ordering }) {
  const spec = contractAfter.fitness_ordering;
  const best = Math.min(...rows.map((r) => r.work));
  const winner = ordering[0];
  const declared = isNumber(spec.factor);
  const ceiling = (declared ? spec.factor : 1) * best;
  if (winner.work > ceiling) {
    const ratio = (winner.work / best).toFixed(2);
    const bound = declared
      ? `the ceiling is ${spec.factor}×`
      : `no ceiling was declared, so the ceiling is the best work itself`;
    return `the winner under '${spec.kind}' has work ${winner.work}, which is ${ratio}× the best admissible work ${best} — ${bound}`;
  }
  return null;
}

/** The ceiling factor must be inside the bound the meta-constraint declared. */
function factorWithinBound({ proposal, bounds }) {
  const factor = proposal.to.factor;
  if (factor === undefined) return null; // an ordering without a ceiling is judged by workCeilingKept
  if (!isNumber(factor) || factor < 1) {
    return `an ordering with a ceiling must declare a finite factor ≥ 1 (got ${JSON.stringify(factor)})`;
  }
  if (isNumber(bounds.max_factor) && factor > bounds.max_factor) {
    return `factor ${factor} exceeds the meta-constraint's declared bound ${bounds.max_factor}`;
  }
  return null;
}

/** The admissible set must be untouched by the change (checked by digest). */
function admissibleSetUnchanged({ contract, contractAfter }) {
  if (contractAfter.admissible_set !== contract.admissible_set) {
    return 'the change moved the admissible set; no meta-constraint may do that';
  }
  return null;
}

export const INVARIANTS = Object.freeze({
  work_ceiling_kept: Object.freeze({
    describe: 'the winner under the adopted ordering is inside the declared work ceiling',
    check: workCeilingKept,
  }),
  factor_within_bound: Object.freeze({
    describe: "an adopted ceiling factor stays inside the meta-constraint's declared bound",
    check: factorWithinBound,
  }),
  admissible_set_unchanged: Object.freeze({
    describe: 'the change re-ranks candidates; it does not re-admit them',
    check: admissibleSetUnchanged,
  }),
});

// ---------------------------------------------------------------------------
// Opening a meta-constraint
// ---------------------------------------------------------------------------

/**
 * Validate a meta-constraint spec and return the handle a run records.
 *
 * The handle is what prevents an amendment: it carries the digest of the spec
 * the run opened with, and every later call re-derives the digest from the spec
 * it is handed. If they differ, the spec is not the one the run was licensed by.
 */
export function openMetaConstraint(spec) {
  if (!spec || typeof spec !== 'object') refuse('meta-shape', 'a meta-constraint must be an object');
  if (spec.format !== META_FORMAT) {
    refuse('meta-shape', `a meta-constraint must declare format '${META_FORMAT}' (got ${JSON.stringify(spec.format)})`);
  }
  if (typeof spec.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(spec.name)) {
    refuse('meta-shape', `meta-constraint name must be an identifier (got ${JSON.stringify(spec.name)})`);
  }
  if (!Number.isInteger(spec.version) || spec.version < 1) {
    refuse('meta-shape', `meta-constraint '${spec.name}' version must be a positive integer (got ${JSON.stringify(spec.version)})`);
  }
  // L4 vocabulary inside an L3 document: the layer ladder forbids the higher
  // layer from riding in on the lower one. A meta-constraint that redefined what
  // an entity *is* would amend the vocabulary L3 is written in, and there is no
  // gate above L4 to admit that — so the field is refused by name here, where a
  // reader would otherwise expect it to be honoured (src/ontology.mjs).
  if (Object.hasOwn(spec, 'ontology')) {
    refuse('meta-ontology-not-admitted',
      `meta-constraint '${spec.name ?? '(unnamed)'}' declares an 'ontology': the ontology layer (L4) is interface-only and sits above this gate — nothing here reasons over an ontology, and no meta-constraint may amend the vocabulary L3 is written in (docs/ONTOLOGY-v0.1.md)`);
  }
  if (!Array.isArray(spec.permits) || spec.permits.length === 0) {
    refuse('meta-shape', `meta-constraint '${spec.name}' permits nothing, so it licenses nothing`);
  }
  for (const field of spec.permits) {
    if (FROZEN_FIELDS.includes(field)) {
      refuse('meta-frozen',
        `meta-constraint '${spec.name}' v${spec.version} tries to permit '${field}', which is frozen: no meta-constraint may permit it (the rule that admits a change cannot be the one under change)`);
    }
    if (!GATED_FIELDS.includes(field)) {
      refuse('meta-shape',
        `meta-constraint '${spec.name}' v${spec.version} permits '${field}', which is not a gated field (gated: ${GATED_FIELDS.join(', ')}; frozen: ${FROZEN_FIELDS.join(', ')})`);
    }
  }
  const invariants = spec.invariants ?? [];
  if (!Array.isArray(invariants)) refuse('meta-shape', `meta-constraint '${spec.name}' invariants must be a list of names`);
  for (const name of invariants) {
    if (!Object.hasOwn(INVARIANTS, name)) {
      refuse('meta-shape',
        `meta-constraint '${spec.name}' names invariant '${name}', which is not shipped code (available: ${Object.keys(INVARIANTS).join(', ')})`);
    }
  }
  const bounds = spec.bounds ?? {};
  if (typeof bounds !== 'object' || Array.isArray(bounds)) {
    refuse('meta-shape', `meta-constraint '${spec.name}' bounds must be an object`);
  }
  const digest = recordDigest(spec);
  return Object.freeze({
    format: META_FORMAT,
    name: spec.name,
    version: spec.version,
    permits: Object.freeze([...spec.permits]),
    invariants: Object.freeze([...invariants]),
    bounds: Object.freeze({ ...bounds }),
    digest,
    spec,
  });
}

/** The digest a run records for a search contract (everything the loops hold fixed). */
export function contractDigest(contract) {
  return recordDigest(contract);
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * Decide one proposed contract change.
 *
 * `contract` is the contract in force; `proposal` names one gated field and its
 * new value; `rows` are the measured candidates the ordering is judged on;
 * `opened` is the handle this run recorded (`meta.digest`, `meta.version`).
 *
 * Returns `{ change, contract }` — the auditable record and the contract that
 * results. Throws `MetaConstraintError` with a quotable sentence otherwise; the
 * message is the point, since every refusal here is a sentence an author has to
 * be able to act on.
 */
export function guardContractChange({ meta, opened, contract, proposal, rows = [] }) {
  if (!contract || typeof contract !== 'object') refuse('meta-shape', 'guardContractChange needs the contract in force');
  if (!proposal || typeof proposal !== 'object' || typeof proposal.field !== 'string') {
    refuse('meta-shape', 'a contract change must name a field (proposal.field)');
  }
  const { field } = proposal;

  // Frozen above every version, meta-constraint or not.
  if (FROZEN_FIELDS.includes(field)) {
    refuse('meta-frozen',
      `'${field}' is frozen: a search may not change its own ${field.replace(/_/g, ' ')}, and no meta-constraint may license it (the rule that admits a change cannot be the one under change)`);
  }
  if (!GATED_FIELDS.includes(field)) {
    refuse('meta-unknown-field',
      `'${field}' is not a field the gate knows (gated: ${GATED_FIELDS.join(', ')}; frozen: ${FROZEN_FIELDS.join(', ')})`);
  }

  // L3 without a meta-constraint is drift, so this is the headline refusal.
  if (!meta) {
    refuse('meta-absent',
      `no meta-constraint: a search may not change its own ${field.replace(/_/g, ' ')} (L3 is gated — declare a versioned meta-constraint that permits '${field}')`);
  }

  const handle = openMetaConstraint(meta);
  if (!opened || typeof opened.digest !== 'string') {
    refuse('meta-unopened',
      `no meta-constraint was opened for this run, so '${handle.name}' v${handle.version} licenses nothing (open it before the loop starts and record its digest)`);
  }
  if (handle.digest !== opened.digest || handle.version !== opened.version) {
    refuse('meta-amended',
      `meta-constraint '${handle.name}' was amended mid-run (opened v${opened.version} ${opened.digest.slice(0, 12)}…, presented v${handle.version} ${handle.digest.slice(0, 12)}…); a new version is a new run`);
  }
  // Vocabulary is the gate's own limit and is checked before the document's
  // permission: a meta-constraint may widen what the search is allowed to ask
  // for, never what the gate is able to mean.
  if (field === 'objective') {
    if (typeof proposal.to !== 'string' || !Object.hasOwn(OBJECTIVES, proposal.to)) {
      refuse('meta-unknown-objective',
        `objective '${proposal.to}' is not shipped; the gate knows only ${Object.keys(OBJECTIVES).join(', ')} (implementation: ${Object.values(OBJECTIVES).map((o) => o.describe).join('; ')})`);
    }
  }

  if (!handle.permits.includes(field)) {
    refuse('meta-not-permitted',
      `meta-constraint '${handle.name}' v${handle.version} does not permit changing '${field}' (it permits: ${handle.permits.join(', ')})`);
  }

  if (field === 'fitness_ordering') {
    if (!proposal.to || typeof proposal.to !== 'object') {
      refuse('meta-shape', 'a fitness-ordering change must carry its new ordering in proposal.to');
    }
    if (!Object.hasOwn(ORDERINGS, proposal.to.kind)) {
      refuse('meta-unknown-ordering',
        `fitness ordering '${proposal.to.kind}' is not shipped code; the gate executes only orderings in ORDERINGS (${Object.keys(ORDERINGS).join(', ')})`);
    }
  }

  const contractAfter = applyContractChange(contract, proposal);
  const change = {
    format: CHANGE_FORMAT,
    field,
    from: contract[field],
    to: proposal.to,
    meta: { name: handle.name, version: handle.version, digest: handle.digest },
    invariants: [...handle.invariants],
    contractDigestBefore: contractDigest(contract),
    contractDigestAfter: contractDigest(contractAfter),
  };

  // Invariants run last, on measurements, and on the *contract that results* —
  // so a check can be written against either side of the change.
  const ordered = rows.length > 0 ? orderRows(contractAfter.fitness_ordering, rows) : null;
  for (const name of handle.invariants) {
    const failure = INVARIANTS[name].check({
      contract,
      contractAfter,
      proposal,
      rows,
      ordering: ordered,
      orderings: contractAfter.fitness_ordering,
      change,
      bounds: handle.bounds,
    });
    if (failure) {
      refuse('meta-invariant',
        `adopting '${describeOrdering(contractAfter.fitness_ordering)}' breaks invariant '${name}': ${failure}`);
    }
  }

  return { change, contract: contractAfter };
}

/** The contract that results from adopting one change. Pure. */
export function applyContractChange(contract, proposal) {
  if (!GATED_FIELDS.includes(proposal.field)) {
    refuse('meta-unknown-field', `'${proposal.field}' is not a gated field`);
  }
  // A fitness ordering is an object (kind + parameters) and is copied so the
  // adopted contract cannot be aliased from outside; a string-valued field is
  // taken as written — copying it would turn it into a map of characters.
  const value = proposal.field === 'fitness_ordering'
    ? Object.freeze({ ...proposal.to })
    : proposal.to;
  return Object.freeze({ ...contract, [proposal.field]: value });
}
