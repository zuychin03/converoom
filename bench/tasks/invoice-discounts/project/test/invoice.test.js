import test from 'node:test';
import assert from 'node:assert/strict';
import { lineTotal, invoiceTotal, renderInvoice } from '../src/invoice.js';

const lines = [
  { description: 'Widget', quantity: 2, unitCents: 500 },
  { description: 'Refund', quantity: 1, unitCents: -150 },
];

test('totals a line and an invoice', () => {
  assert.equal(lineTotal(lines[0]), 1000);
  assert.equal(invoiceTotal(lines), 850);
});

test('renders one row a line and the total', () => {
  assert.equal(renderInvoice(lines), '2 x Widget  $10.00\n1 x Refund  -$1.50\nTotal  $8.50');
});
