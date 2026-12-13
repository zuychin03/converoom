import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReport } from '../src/report.js';

test('the report lists categories in name order, then the total', () => {
  const entries = [
    { date: '2026-03-05', amount: 50000, category: 'rent' },
    { date: '2026-03-02', amount: 1200, category: 'food' },
  ];
  assert.equal(renderReport(entries), 'food: $12.00\nrent: $500.00\nTotal: $512.00');
});
