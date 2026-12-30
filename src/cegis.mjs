// Eigenstate — CEGIS spike (ROADMAP step 5; FRONTIER §F5; ARCH §8 I3, §9).
//
// Whole-box discharge (src/discharge.mjs `proveInvariant`) answers: is the
// invariant true, false, or undecided over the *whole* declared box (the
// ES0406 question)? This module asks the finer question a search needs:
// partition the box, and collect the sub-boxes on which the invariant is
// *refuted* — interval evaluation proves it false for every point of the
// sub-box. Those sub-boxes become narrowing (exclusion) constraints for
// the next search: a configuration inside one can never be admissible
// under a search that subjects to the law, so the solver skips evaluating
// it entirely (src/solver.mjs, `options.excludeBoxes`).
//
// Soundness: a box is refuted only when `evalPredicate` returns `false`
// for the box interval — the same outward-rounded enclosure the checker
// trusts for ES0406. Open boxes are never excluded; unsupported fragments
// fail to `unknown`, which is open. Exclusion therefore preserves the
// admissible set exactly; it changes only how many configurations the
// search evaluates to find it.
//
// Scope, by spike discipline: opt-in through `evaluateProgram(ast,
// { excludeBoxes })` — no `.es` syntax, no change to the default path,
// native parity untouched (the compiled backend never sees the option).
// `strategy certify` searches refuse the option loudly: certify already
// prunes refuted boxes internally, and feeding it exclusions would be a
// second, unaudited mechanism.
//
// Exit test (FRONTIER F5): on the spike workload the narrowed search
// evaluates strictly fewer candidates to the same admitted result, and
// the evidence shows the narrowing. If the numbers do not fall, this
// module is demoted to a research note with the measurements attached
// (bench/cegis_spike.mjs prints them deterministically).
import { foldConstant } from './fold.mjs';
import { evalPredicate } from './discharge.mjs';

/** Collect the `cfg.<name>` dimensions an expression reads. */
export function collectCfgReads(node, into = new Set()) {
  if (!node || typeof node !== 'object') return into;
  if (node.kind === 'Field'
    && node.object && node.object.kind === 'Ident' && node.object.name === 'cfg'
    && typeof node.field === 'string') {
    into.add(node.field);
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) collectCfgReads(item, into);
    } else if (value && typeof value === 'object') {
      collectCfgReads(value, into);
    }
  }
  return into;
}

function numericDims(space) {
  const dims = [];
  for (const d of space.dims || []) {
    const lo = foldConstant(d.bounds?.lo);
    const hi = foldConstant(d.bounds?.hi);
    const isInt = typeof d.type === 'string' ? d.type === 'int' : d.type?.base === 'int';
    if (typeof lo !== 'number' || typeof hi !== 'number' || !(lo <= hi)
      || !Number.isFinite(lo) || !Number.isFinite(hi)) {
      continue;
    }
    dims.push({ name: d.name, lo, hi, isInt });
  }
  return dims;
}

/**
 * Partition one law's invariant over one space's declared box.
 *
 * Sub-boxes are classified by the same interval predicate the checker
 * discharges with: `true` (proved on the box), `false` (refuted on the
 * box), `unknown` (open — straddles, or outside the analysed fragment).
 * Only dimensions the invariant actually reads are subdivided; the
 * recorded boxes still carry every numeric dimension's range so the
 * solver's membership test is self-contained.
 *
 * @returns {{law: string, space: string, status: string, reason: string|null,
 *   counts: {proved: number, refuted: number, open: number, leaves: number},
 *   refutedBoxes: Array<{dims: Record<string, [number, number]>}>}}
 */
export function partitionInvariant(law, space, { maxBoxes = 256 } = {}) {
  const counts = { proved: 0, refuted: 0, open: 0, leaves: 0 };
  const done = (status, reason, refutedBoxes) => ({
    law: law.name, space: space.name, status, reason, counts, refutedBoxes,
  });
  if (!law.invariant) return done('open', 'the law has no invariant', []);
  const dims = numericDims(space);
  const reads = collectCfgReads(law.invariant);
  const subDims = dims.filter((d) => reads.has(d.name));
  if (subDims.length === 0) {
    return done('open',
      'the invariant reads no numeric cfg dimension with constant bounds, so there is no box to partition', []);
  }

  const classify = (ranges) => {
    const env = new Map();
    for (const d of dims) {
      const [lo, hi] = ranges.get(d.name) || [d.lo, d.hi];
      env.set(`cfg.${d.name}`, { lo, hi, isInt: d.isInt });
    }
    try {
      return evalPredicate(law.invariant, env).verdict;
    } catch {
      // Outside the analysed fragment (or any evaluator surprise): open.
      // Narrowing must fail towards evaluating more, never less.
      return 'unknown';
    }
  };
  const widest = (ranges) => {
    let best = null; let bestW = 0;
    for (const d of subDims) {
      const [lo, hi] = ranges.get(d.name);
      const span = d.hi - d.lo;
      const w = span > 0 ? (hi - lo) / span : 0;
      if (w > bestW) { bestW = w; best = d; }
    }
    return { dim: best, width: bestW };
  };

  const rootRanges = new Map(subDims.map((d) => [d.name, [d.lo, d.hi]]));
  const leaves = [{ ranges: rootRanges, verdict: classify(rootRanges), settled: false }];
  while (leaves.length < maxBoxes) {
    let idx = -1; let bestW = 0; let bestDim = null;
    leaves.forEach((leaf, i) => {
      if (leaf.verdict !== 'unknown' || leaf.settled) return;
      const { dim, width } = widest(leaf.ranges);
      if (dim && width > bestW) { bestW = width; bestDim = dim; idx = i; }
    });
    if (idx < 0) break;
    const [box] = leaves.splice(idx, 1);
    const [lo, hi] = box.ranges.get(bestDim.name);
    const mid = lo + (hi - lo) / 2;
    if (!(mid > lo && mid < hi)) {
      // Float exhaustion: this box cannot split further; keep it open.
      box.settled = true;
      leaves.push(box);
      continue;
    }
    for (const part of [[lo, mid], [mid, hi]]) {
      const ranges = new Map(box.ranges);
      ranges.set(bestDim.name, part);
      leaves.push({ ranges, verdict: classify(ranges), settled: false });
    }
  }

  const refutedBoxes = [];
  for (const leaf of leaves) {
    counts.leaves += 1;
    if (leaf.verdict === 'true') counts.proved += 1;
    else if (leaf.verdict === 'false') {
      counts.refuted += 1;
      const dimsRecord = {};
      for (const d of dims) dimsRecord[d.name] = [...(leaf.ranges.get(d.name) || [d.lo, d.hi])];
      refutedBoxes.push({ dims: dimsRecord });
    } else counts.open += 1;
  }
  return done('partitioned', null, refutedBoxes);
}

/**
 * Refuted boxes for every law a search subjects to, keyed by space —
 * the same law→space association the checker's ES0406 warning uses
 * (src/check.mjs: spaces of searches naming the law).
 */
export function cegisBoxesForProgram(ast, options = {}) {
  const spaces = new Map(
    ast.decls.filter((d) => d.kind === 'Space').map((s) => [s.name, s]),
  );
  const searches = ast.decls.filter((d) => d.kind === 'Eigenstate');
  const boxesBySpace = new Map();
  const details = [];
  for (const law of ast.decls.filter((d) => d.kind === 'Law' && d.invariant)) {
    const lawSpaces = new Set(
      searches.filter((e) => (e.subjectTo || []).includes(law.name)).map((e) => e.space),
    );
    for (const spaceName of lawSpaces) {
      const space = spaces.get(spaceName);
      if (!space) continue;
      const part = partitionInvariant(law, space, options);
      details.push({
        law: law.name, space: spaceName, status: part.status, reason: part.reason, counts: part.counts,
      });
      const existing = boxesBySpace.get(spaceName) || [];
      existing.push(...part.refutedBoxes);
      boxesBySpace.set(spaceName, existing);
    }
  }
  return { boxesBySpace, details };
}

/** True when `cfg` lies inside `box` on every dimension the box names. */
export function inRefutedBox(cfg, box) {
  for (const [name, [lo, hi]] of Object.entries(box.dims)) {
    if (!(name in cfg)) return false; // a box for another space: no match
    const v = cfg[name];
    if (typeof v !== 'number' || v < lo || v > hi) return false;
  }
  return true;
}

export function inAnyRefutedBox(cfg, boxes) {
  return boxes.some((box) => inRefutedBox(cfg, box));
}
