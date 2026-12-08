export function parseMoney(text) {
  const match = /^(-)?\$?(\d+)(?:\.(\d{2}))?$/.exec(String(text).trim());
  if (!match) throw new TypeError(`Not an amount: ${text}`);
  const cents = Number(match[2]) * 100 + Number(match[3] ?? 0);
  return match[1] ? -cents : cents;
}

export function formatMoney(cents) {
  if (!Number.isInteger(cents)) throw new TypeError(`Not whole cents: ${cents}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
