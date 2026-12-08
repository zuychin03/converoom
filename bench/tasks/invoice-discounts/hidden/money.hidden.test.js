import test from 'node:test';
import assert from 'node:assert/strict';
// A namespace import, so a missing export fails each test instead of the whole file.
import * as money from '../src/money.js';

test('applyPercent rounds a positive half away from zero', () => {
  assert.equal(money.applyPercent(1005, 50), 503);
});

test('applyPercent rounds a negative half away from zero', () => {
  assert.equal(money.applyPercent(-1006, 25), -755);
});

test('applyPercent keeps the amount at 0 and takes all of it at 100', () => {
  assert.equal(money.applyPercent(1234, 0), 1234);
  assert.ok(money.applyPercent(1234, 100) === 0);
});

test('applyPercent accepts a fractional percent', () => {
  assert.equal(money.applyPercent(999, 12.5), 874);
});

test('applyPercent refuses a percent that is not a finite number from 0 to 100', () => {
  assert.throws(() => money.applyPercent(100, -1), RangeError);
  assert.throws(() => money.applyPercent(100, 101), RangeError);
  assert.throws(() => money.applyPercent(100, Number.NaN), RangeError);
  assert.throws(() => money.applyPercent(100, Number.POSITIVE_INFINITY), RangeError);
});

// The brief says anything else throws a RangeError; a message built from a Symbol throws a TypeError first.
test('applyPercent refuses a percent that is not a number with a RangeError', () => {
  for (const percent of ['50', null, undefined, 50n, Symbol('percent'), {}]) assert.throws(() => money.applyPercent(100, percent), RangeError);
});
