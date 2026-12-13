import test from 'node:test';
import assert from 'node:assert/strict';
import { totals } from '../src/ledger.js';

test('adds up the amounts by category', () => {
  const entries = [
    { date: '2026-03-02', amount: 1200, category: 'food' },
    { date: '2026-03-09', amount: 800, category: 'food' },
    { date: '2026-03-05', amount: 50000, category: 'rent' },
  ];
  assert.deepEqual(totals(entries), { food: 2000, rent: 50000 });
});

test('no entries give no totals', () => {
  assert.deepEqual(totals([]), {});
});
