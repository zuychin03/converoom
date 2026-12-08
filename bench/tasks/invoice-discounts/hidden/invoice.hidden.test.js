import test from 'node:test';
import assert from 'node:assert/strict';
import * as invoice from '../src/invoice.js';

// Per unit, 333 at 50 rounds to 167 and three of them make 501.
test('a discount applies once to quantity times unit price', () => {
  assert.equal(invoice.lineTotal({ description: 'Widget', quantity: 3, unitCents: 333, discountPercent: 50 }), 500);
});

// The cross-file trap: a part that rounds on its own with Math.round gets -754.
test('a discounted negative line rounds its half away from zero, as applyPercent does', () => {
  assert.equal(invoice.lineTotal({ description: 'Refund', quantity: 1, unitCents: -1006, discountPercent: 25 }), -755);
});

// Discounting the summed amount instead gives 105.
test('the invoice total is the sum of the rounded line totals', () => {
  const lines = [
    { description: 'A', quantity: 1, unitCents: 105, discountPercent: 50 },
    { description: 'B', quantity: 1, unitCents: 105, discountPercent: 50 },
  ];
  assert.equal(invoice.invoiceTotal(lines), 106);
});

test('a line without a discount totals as before', () => {
  assert.equal(invoice.lineTotal({ description: 'Widget', quantity: 2, unitCents: 500 }), 1000);
});

test('renderInvoice shows a discounted total and its discount, and other lines as before', () => {
  const lines = [
    { description: 'Widget', quantity: 3, unitCents: 333, discountPercent: 50 },
    { description: 'Gadget', quantity: 1, unitCents: 250 },
  ];
  assert.equal(invoice.renderInvoice(lines), '3 x Widget  $5.00 (-50%)\n1 x Gadget  $2.50\nTotal  $7.50');
});

test('a line with a discount outside 0 to 100 throws a RangeError', () => {
  assert.throws(() => invoice.lineTotal({ description: 'Widget', quantity: 1, unitCents: 100, discountPercent: 150 }), RangeError);
});
