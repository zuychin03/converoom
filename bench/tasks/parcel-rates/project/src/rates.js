// A parcel pays the first band whose limit its weight does not exceed. Weights are whole grams and prices whole cents.
export const BANDS = [
  { upTo: 500, cents: 895 },
  { upTo: 1000, cents: 1250 },
  { upTo: 3000, cents: 1695 },
  { upTo: 5000, cents: 2240 },
  { upTo: 10000, cents: 3150 },
  { upTo: 22000, cents: 4890 },
];

export function rateFor(grams) {
  if (!Number.isInteger(grams) || grams <= 0) throw new RangeError(`A weight must be a whole number of grams above 0, not ${String(grams)}`);
  const band = BANDS.find((b) => grams <= b.upTo);
  if (!band) throw new RangeError(`${grams} g is over the ${BANDS[BANDS.length - 1].upTo} g limit`);
  return band.cents;
}
