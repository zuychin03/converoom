import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney } from '../src/money.js';

test('parses dollars and cents', () => {
  assert.equal(parseMoney('12.34'), 1234);
  assert.equal(parseMoney('$5'), 500);
  assert.equal(parseMoney('-1.50'), -150);
});

test('refuses text that is not an amount', () => {
  assert.throws(() => parseMoney('12.3'), TypeError);
});

test('formats cents as dollars', () => {
  assert.equal(formatMoney(1234), '$12.34');
  assert.equal(formatMoney(-150), '-$1.50');
  assert.equal(formatMoney(5), '$0.05');
});
