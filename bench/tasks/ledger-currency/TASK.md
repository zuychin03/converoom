# Add currencies and a monthly report to the ledger

The project is ledger, a small expense ledger in plain JavaScript. An entry is `{ date: 'YYYY-MM-DD', amount, category }`, with `amount` a whole number in its currency's minor unit (cents for AUD). `npm test` runs its tests with Node's test runner. It has no dependencies; do not add any.

Add three parts:

1. Money. `formatMoney(minor, currency = 'AUD')` in `src/money.js` formats an amount given in a currency's minor unit, with no thousands separators. AUD keeps today's format: `formatMoney(1234)` and `formatMoney(1234, 'AUD')` are both `'$12.34'`, and a negative amount starts with `-`, as in `'-$0.50'`. USD and EUR have two decimals and are written as the number, a space and the code: `'12.34 USD'`, `'-0.50 EUR'`. JPY has no minor unit: `formatMoney(1234, 'JPY')` is `'1234 JPY'`. Any other currency throws a `RangeError`.
2. Totals by currency. An entry may carry `currency`; an entry without one is AUD. `totals(entries)` in `src/ledger.js` returns the totals by currency and then by category, for example `{ AUD: { food: 1200 }, USD: { travel: 5000 } }`. `renderReport(entries)` in `src/report.js` shows one block per currency, in alphabetical order of the code: a line with the code, then one line per category in name order, then a `Total` line for that currency, each amount written by `formatMoney` in that currency. An empty line separates the blocks:

   ```
   AUD
   food: $12.00
   Total: $12.00

   USD
   travel: 50.00 USD
   Total: 50.00 USD
   ```

3. Monthly totals. Add `src/monthly.js` with `monthlyTotals(entries, month)`, where `month` is `'YYYY-MM'`: the totals of that month's entries, in the same shape as the new `totals()`. Also add `renderMonthly(entries, month)`: a first line `Month YYYY-MM`, then the report of that month's entries in the same format as `renderReport`. A month with no entries gives `{}` from `monthlyTotals`, and `renderMonthly` gives the line `Month YYYY-MM` followed by the line `No entries`.

Update the existing tests of `totals` and `renderReport` to the new shapes, keep the other existing tests passing, and add tests for the new behaviour.
