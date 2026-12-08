import { applyPercent, formatMoney } from './money.js';

export function lineTotal(line) {
  const amount = line.quantity * line.unitCents;
  return line.discountPercent === undefined ? amount : applyPercent(amount, line.discountPercent);
}

export function invoiceTotal(lines) {
  return lines.reduce((sum, line) => sum + lineTotal(line), 0);
}

export function renderInvoice(lines) {
  const rows = lines.map((line) => {
    const discount = line.discountPercent === undefined ? '' : ` (-${line.discountPercent}%)`;
    return `${line.quantity} x ${line.description}  ${formatMoney(lineTotal(line))}${discount}`;
  });
  return [...rows, `Total  ${formatMoney(invoiceTotal(lines))}`].join('\n');
}
