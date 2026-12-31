// Eigenstate — Thermodynamics
// Landauer accounting. Computes the minimum heat dissipated by irreversible
// erasure against the Landauer floor k_B * T * ln(2) per bit, and the
// efficiency (how close a computation sits to the thermodynamic limit).

export const KB = 1.380649e-23; // Boltzmann constant, J/K
export const LN2 = Math.LN2;

// Minimum energy (heat) to erase one bit at temperature T, in joules.
export function landauerPerBit(T = 300) {
  return KB * T * LN2;
}

// Minimum heat to erase `bits` bits at temperature T.
export function landauerMinHeat(bits, T = 300) {
  return bits * landauerPerBit(T);
}

// Default temperatures (K).
export const TEMPS = {
  room: 300,
  liquidNitrogen: 77,
  liquidHelium: 4,
  dilutionFridge: 0.01,
};

// Build a thermodynamic report for a computation that performed `ops`
// operations and erased `bitsErased` bits at temperature T, consuming
// `measuredJ` joules of actual energy.
/** The calibration this accounting runs under, printed with every report. */
export const ERASURE_CALIBRATION = 'declared-width';

export function thermoReport({
  ops = 0, bitsErased = 0, T = 300, measuredJ = 0, sites = null, unaccounted = 0,
}) {
  const perBit = landauerPerBit(T);
  const minHeat = landauerMinHeat(bitsErased, T);
  // Efficiency: fraction of the measured energy that is the irreducible
  // Landauer floor. 1.0 = at the floor (perfectly efficient irreversible
  // erasure); lower = more waste above the floor.
  const efficiency = measuredJ > 0 ? Math.min(1, minHeat / measuredJ) : null;
  return {
    temperature_K: T,
    operations: ops,
    bits_erased: bitsErased,
    // What the bits *mean*. `declared-width` is not a measurement and not a
    // hardware model: it says each erasure is charged the storage width of the
    // declared type at the site that destroyed it (see `bitsForType`), and that
    // a site which could not be typed is counted in `erasure_sites.unaccounted`
    // rather than guessed.
    calibration: ERASURE_CALIBRATION,
    bit_widths: { ...BIT_WIDTHS },
    erasure_sites: sites ? { ...sites } : null,
    unaccounted_erasures: unaccounted,
    landauer_per_bit_J: perBit,
    minimum_heat_J: minHeat,
    measured_energy_J: measuredJ,
    efficiency: efficiency, // null if measuredJ is 0/unknown
    // How far above the floor, as a factor.
    gap_factor: efficiency && efficiency > 0 ? 1 / efficiency : null,
  };
}

// ---------------------------------------------------------------------------
// Erasure widths, from the declared type
// ---------------------------------------------------------------------------
//
// Erasure accounting used to guess: `eraseBitsFor(value)` returned
// `ceil(log2(|value| + 2))`. That model is wrong in a way that is easy to
// demonstrate and impossible to defend — erasing `3.0` and erasing `4.0` both
// counted 3 bits, erasing `1e-9` counted 1, and an `int` erased fewer bits than
// a `real` holding the same number, although both are stored in a 64-bit slot in
// every engine this project emits. The function was also dead: nothing called it.
//
// What replaces it is narrower and checkable. A value's storage width is a
// property of its *declared* type, and the widths are the ones the emitters
// actually use (`double` / `int64_t` in C and Rust, IEEE doubles and 64-bit
// integers in the interpreter), so the accounting and the artifacts agree:
//
//   int, real, quantity over either  64 bits   (the declared storage width)
//   bool                              1 bit
//   [T; N]                            N × width(T)
//   record                            Σ width(field) over its declared fields
//   enum { … }                        ceil(log2(#variants)) — the tag, not a payload
//
// Anything else throws. A width the accounting cannot derive is not guessed to
// zero or to one: `thermoReport` already tells a reader when a site went
// unaccounted, and a silent guess would be worse than the gap it hides.
export const BIT_WIDTHS = Object.freeze({ int: 64, real: 64, bool: 1 });

function recordBits(name, records) {
  const record = records?.get?.(name);
  if (!record) throw new Error(`cannot account an erasure of record type '${name}': not declared`);
  return (record.fields || []).reduce(
    (sum, field) => sum + bitsForType(field._type ?? field.type, records), 0);
}

export function bitsForType(type, records = new Map()) {
  if (type === null || type === undefined) {
    throw new Error('cannot account an erasure for an untyped binding');
  }
  if (typeof type === 'string') {
    if (type === 'void') return 0;
    if (Object.hasOwn(BIT_WIDTHS, type)) return BIT_WIDTHS[type];
    return recordBits(type, records);
    throw new Error(`cannot account an erasure of type '${type}': not a scalar, array or declared record`);
  }
  if (typeof type === 'object') {
    // The IR's arrays carry `elem`/`size` at the top level; the parser's nest
    // them under `array`. Both describe the same storage.
    if (type.base === 'array') {
      const size = Number(type.size);
      if (!Number.isFinite(size) || size < 0) throw new Error(`array type has no usable size (${type.size})`);
      return size * bitsForType(type.elem, records);
    }
    if (type.array) {
      const size = Number(type.array.size);
      if (!Number.isFinite(size) || size < 0) throw new Error(`array type has no usable size (${type.array.size})`);
      return size * bitsForType(type.array.elem, records);
    }
    if (type.base === 'enum' || type.enum) {
      const variants = type.enum || type.variants || [];
      return Math.max(1, Math.ceil(Math.log2(Math.max(2, variants.length))));
    }
    if (type.base === 'record') return recordBits(type.record ?? type.name, records);
    if (Object.hasOwn(BIT_WIDTHS, type.base)) return BIT_WIDTHS[type.base];
    if (type.base === 'void') return 0;
  }
  throw new Error(`cannot account an erasure of type ${JSON.stringify(type)}`);
}
