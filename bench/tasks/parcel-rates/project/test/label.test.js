import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLabel } from '../src/label.js';

test('a label shows the id, the weight in kilograms and the price', () => {
  assert.equal(renderLabel({ id: 'P-1', weightGrams: 1250 }), 'P-1  1.25 kg  $16.95');
});
