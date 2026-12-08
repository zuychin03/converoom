import { formatMoney } from './money.js';

export function lineTotal(line) {
  return line.quantity * line.unitCents;
}

export function invoiceTotal(lines) {
  return lines.reduce((sum, line) => sum + lineTotal(line), 0);
}

export function renderInvoice(lines) {
  const rows = lines.map((line) => `${line.quantity} x ${line.description}  ${formatMoney(lineTotal(line))}`);
  return [...rows, `Total  ${formatMoney(invoiceTotal(lines))}`].join('\n');
}
