# Add weight units and volumetric weight to parcel quotes

The project is parcel-rates, a small library in plain JavaScript that prices parcels by weight. Weights are whole grams and prices are whole cents. `npm test` runs its tests with Node's test runner. It has no dependencies; do not add any.

Add three parts:

1. Units. Export `parcelGrams(parcel)` from a new file `src/units.js`. A parcel gives its weight either as `weightGrams`, a whole number of grams above 0 as today, or as `weight: { value, unit }`, where `value` is a finite number above 0 and `unit` is `'g'`, `'kg'` or `'lb'` (1 lb is 453.59237 g). `parcelGrams` returns the weight in grams, rounded up to a whole gram. A parcel with neither, or with a value or unit that does not fit these rules, throws a `RangeError`.
2. Volumetric weight. A parcel may carry `dims: { l, w, h }`: its length, width and height in centimetres, each a finite number above 0 (anything else throws a `RangeError`). Its volumetric weight in grams is l times w times h divided by 5, rounded up to a whole gram. Export `chargeableGrams(parcel)` from `src/quote.js`: the larger of `parcelGrams(parcel)` and the volumetric weight, or `parcelGrams(parcel)` alone when the parcel has no `dims`. `quote(parcel)` then prices `chargeableGrams(parcel)` and returns `{ id, grams, cents, volumetric }`, where `grams` is the charged weight and `volumetric` is `true` only when the volumetric weight was charged because it was larger.
3. Labels. `renderLabel(parcel)` shows the charged weight, followed by ` (volumetric)` when the volumetric weight was charged, for example `P-7  1.20 kg (volumetric)  $16.95`. A label for a parcel charged by its own weight looks as it does today.

Keep what `README.md` says true, keep the existing tests passing, and add tests for the new behaviour.
