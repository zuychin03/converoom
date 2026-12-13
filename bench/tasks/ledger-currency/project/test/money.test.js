import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney } from '../src/money.js';

test('formats cents as dollars', () => {
  assert.equal(formatMoney(1234), '$12.34');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(formatMoney(0), '$0.00');
});

test('puts the minus sign before the dollar sign', () => {
  assert.equal(formatMoney(-50), '-$0.50');
});
