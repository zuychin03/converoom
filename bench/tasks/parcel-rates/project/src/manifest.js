import { rateFor } from './rates.js';

// The day's manifest: one line per parcel and the total to pay.
export function manifest(parcels) {
  const lines = parcels.map((p) => ({ id: p.id, grams: p.weightGrams, cents: rateFor(p.weightGrams) }));
  return { count: lines.length, totalCents: lines.reduce((sum, line) => sum + line.cents, 0), lines };
}
