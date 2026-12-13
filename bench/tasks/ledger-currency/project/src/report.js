import { totals } from './ledger.js';
import { formatMoney } from './money.js';

// A text report: one line per category in name order, then the total.
export function renderReport(entries) {
  const byCategory = totals(entries), names = Object.keys(byCategory).sort();
  const sum = names.reduce((total, name) => total + byCategory[name], 0);
  return [...names.map((name) => `${name}: ${formatMoney(byCategory[name])}`), `Total: ${formatMoney(sum)}`].join('\n');
}
