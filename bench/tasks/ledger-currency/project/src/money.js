// Formats whole cents as dollars, for example 1234 as '$12.34' and -50 as '-$0.50'.
export function formatMoney(cents) {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
