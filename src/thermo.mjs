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
export function thermoReport({ ops = 0, bitsErased = 0, T = 300, measuredJ = 0 }) {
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
    landauer_per_bit_J: perBit,
    minimum_heat_J: minHeat,
    measured_energy_J: measuredJ,
    efficiency: efficiency, // null if measuredJ is 0/unknown
    // How far above the floor, as a factor.
    gap_factor: efficiency && efficiency > 0 ? 1 / efficiency : null,
  };
}

// Estimate the number of bits a value erases when overwritten/destroyed.
// A number: ~its bit-width; a boolean: 1; a string: length (chars).
export function eraseBitsFor(value) {
  if (typeof value === 'number') return Math.max(1, Math.ceil(Math.log2(Math.abs(value) + 2)));
  if (typeof value === 'boolean') return 1;
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.length;
  return 1;
}
