import test from 'node:test';
import assert from 'node:assert/strict';
import { quote } from '../src/quote.js';

test('a parcel is priced by its weight in grams', () => {
  const q = quote({ id: 'P-1', weightGrams: 750 });
  assert.equal(q.id, 'P-1');
  assert.equal(q.grams, 750);
  assert.equal(q.cents, 1250);
});
