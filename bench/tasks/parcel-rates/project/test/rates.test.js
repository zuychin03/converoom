import test from 'node:test';
import assert from 'node:assert/strict';
import { rateFor } from '../src/rates.js';

test('a weight pays the first band whose limit it does not exceed', () => {
  assert.equal(rateFor(1), 895);
  assert.equal(rateFor(500), 895);
  assert.equal(rateFor(501), 1250);
  assert.equal(rateFor(22000), 4890);
});

test('a weight over the last band or not a whole number of grams is refused', () => {
  assert.throws(() => rateFor(22001), RangeError);
  assert.throws(() => rateFor(0), RangeError);
  assert.throws(() => rateFor(1.5), RangeError);
});
