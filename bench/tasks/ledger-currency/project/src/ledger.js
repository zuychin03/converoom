// The entries' amounts added up by category. An entry is { date: 'YYYY-MM-DD', amount, category }, with amount in cents.
export function totals(entries) {
  const out = {};
  for (const entry of entries) out[entry.category] = (out[entry.category] ?? 0) + entry.amount;
  return out;
}
