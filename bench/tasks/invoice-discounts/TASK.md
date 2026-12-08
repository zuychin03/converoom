# Add percentage discounts

The project is a small invoice library in plain JavaScript. Amounts are whole cents. `npm test` runs its tests with Node's test runner. It has no dependencies; do not add any.

Add percentage discounts in two parts:

1. In `src/money.js`, export `applyPercent(cents, percent)`. It returns `cents` reduced by `percent` per cent, rounded to whole cents, with halves rounded away from zero: 1005 at 50 is 503, and -1005 at 50 is -503. `percent` must be a finite number from 0 to 100; anything else throws a `RangeError`.
2. In `src/invoice.js`, a line may carry an optional `discountPercent`. A line's total is its quantity times its unit price, with the discount then applied once to that amount through `applyPercent`. The invoice total is the sum of the line totals. `renderInvoice` shows a discounted line's total after the discount, followed by the discount in brackets, for example `3 x Widget  $5.00 (-50%)`. Lines without a discount render as before.

Keep the existing tests passing, and add tests for the new behaviour.
