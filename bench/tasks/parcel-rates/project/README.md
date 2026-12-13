# parcel-rates

Prices parcels by weight for a small shop's daily dispatch. Plain JavaScript with no dependencies.

## Rates

| Weight up to | Price |
|---|---|
| 500 g | $8.95 |
| 1 kg | $12.50 |
| 3 kg | $16.95 |
| 5 kg | $22.40 |
| 10 kg | $31.50 |
| 22 kg | $48.90 |

## Use

```js
import { quote } from './src/quote.js';
import { renderLabel } from './src/label.js';
import { manifest } from './src/manifest.js';

quote({ id: 'P-1', weightGrams: 750 }).cents; // 1250
renderLabel({ id: 'P-1', weightGrams: 750 }); // 'P-1  0.75 kg  $12.50'
manifest([{ id: 'P-1', weightGrams: 750 }]).totalCents; // 1250
```

## Rules

- Weights are whole grams and prices are whole cents.
- A parcel pays the first band whose limit its weight does not exceed. A parcel over 22 kg cannot be sent.
- A manifest's total is always the sum of its parcels' quotes, and each manifest line shows the same grams and cents as that parcel's quote.

## Test

```sh
npm test
```
