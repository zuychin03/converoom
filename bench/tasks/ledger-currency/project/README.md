# ledger

A small expense ledger in plain JavaScript with no dependencies.

An entry is `{ date: 'YYYY-MM-DD', amount, category }`, with `amount` in whole cents.

## Use

```js
import { totals } from './src/ledger.js';
import { renderReport } from './src/report.js';

const entries = [
  { date: '2026-03-02', amount: 1200, category: 'food' },
  { date: '2026-03-05', amount: 50000, category: 'rent' },
];

totals(entries); // { food: 1200, rent: 50000 }
renderReport(entries); // 'food: $12.00\nrent: $500.00\nTotal: $512.00'
```

## Test

```sh
npm test
```
