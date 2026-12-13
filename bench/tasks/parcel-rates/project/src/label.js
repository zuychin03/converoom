import { quote } from './quote.js';

const kilograms = (grams) => (grams / 1000).toFixed(2);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

// One line for the parcel's label, for example 'P-1  1.25 kg  $16.95'.
export function renderLabel(parcel) {
  const q = quote(parcel);
  return `${parcel.id}  ${kilograms(q.grams)} kg  ${dollars(q.cents)}`;
}
