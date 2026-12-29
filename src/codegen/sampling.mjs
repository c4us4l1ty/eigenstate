// The sampling rule, in one place, for every backend.
//
// `grid` means "evaluate the enumerated space at this resolution", and what that
// space *is* has to be identical in every engine or the same program reports two
// different totals. It was defined in the interpreter (src/solver.mjs
// `sampleDim`), restated in the Rust emitter, and a second backend would have
// restated it a third time — the drift this repository keeps finding. So it is
// computed here once, as values, and the backends only print them in their own
// syntax.
//
// Order matters: the last dimension varies fastest (the Rust grid decodes from
// the last dimension backwards, src/codegen/rust.mjs).

/** The integer image of a folded bounds pair, clamped the way the sampler clamps it. */
function intSamples(lo, hi, resolution) {
  const loI = Math.ceil(lo);
  const hiI = Math.floor(hi);
  const out = [];
  if (hiI - loI + 1 <= resolution) {
    for (let i = loI; i <= hiI; i++) out.push(i);
    return out;
  }
  for (let i = 0; i <= resolution; i++) {
    const v = Math.floor(loI + ((hiI - loI) * i) / resolution + 0.5);
    if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
  }
  return out;
}

/**
 * The sample list for one IR dimension.
 *
 * Returns `{ kind, values }` where `values` is the exact list a backend must
 * print, plus `lo`/`hi`/`resolution` for a real dimension (whose values a
 * backend may compute in its own arithmetic instead of carrying a literal
 * table — same expression, same order of operations, same doubles).
 */
export function dimSamples(dim, resolution) {
  const t = dim.type;
  if (t.base === 'enum') return { kind: 'enum', values: [...(dim.variants || [])] };
  if (t.base === 'bool') return { kind: 'bool', values: [false, true] };
  const [lo, hi] = dim.bounds || [];
  if (lo === null || lo === undefined || hi === null || hi === undefined) {
    throw new Error(`codegen: dimension '${dim.name}' bounds must be constants`);
  }
  if (t.base === 'real') {
    const values = [];
    for (let i = 0; i <= resolution; i++) values.push(lo + (hi - lo) * i / resolution);
    return { kind: 'real', lo, hi, resolution, values };
  }
  if (t.base === 'int') return { kind: 'int', values: intSamples(lo, hi, resolution) };
  throw new Error(`codegen: unsupported dimension type '${t.base}' for '${dim.name}'`);
}
