import test from 'node:test';
import assert from 'node:assert/strict';
import { manifest } from '../src/manifest.js';

test('a manifest lists each parcel and adds up the total', () => {
  const m = manifest([{ id: 'P-1', weightGrams: 400 }, { id: 'P-2', weightGrams: 900 }]);
  assert.equal(m.count, 2);
  assert.equal(m.totalCents, 895 + 1250);
  assert.deepEqual(m.lines, [{ id: 'P-1', grams: 400, cents: 895 }, { id: 'P-2', grams: 900, cents: 1250 }]);
});

test('an empty manifest has no lines and a total of 0', () => {
  assert.deepEqual(manifest([]), { count: 0, totalCents: 0, lines: [] });
});
