import { rateFor } from './rates.js';

// The price of one parcel. A parcel is { id, weightGrams }.
export function quote(parcel) {
  return { id: parcel.id, grams: parcel.weightGrams, cents: rateFor(parcel.weightGrams) };
}
