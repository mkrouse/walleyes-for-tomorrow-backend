// Confirmation email to the buyer and a copy to the chapter.
import { dollars, FEE_LINE_ID } from './catalog.js';
import { ticketsFor, paidBy } from './orders.js';
import { receivedDate, noFeeNote } from './receipt.js';

const longDate = (ymd) => (ymd ? new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');

// How the order was paid, in the buyer's words. Online orders paid through Square's checkout.
function paymentLines(order) {
  const total = dollars(order.totalCents);
  switch (order.source) {
    case 'check': return { total: `  Paid by check${order.checkNumber ? ` #${order.checkNumber}` : ''}: ${total}`, receipt: '' };
    case 'cash': return { total: `  Paid in cash: ${total}`, receipt: '' };
    case 'comp': return { total: '  Total: complimentary, no charge', receipt: '' };
    case 'square-in-person': return { total: `  Total paid: ${total}`, receipt: '' };
    default: return { total: `  Total paid: ${total}`, receipt: ' Your Square receipt was sent separately.' };
  }
}

/**
 * The buyer's email. Board orders paid by check, cash or card in person read as a receipt,
 * with the date the payment was received; pass { attached: true } when the PDF receipt
 * goes with it.
 */
export function confirmationEmail(order, catalog, prefix, origin, replyTo = '', { attached = false } = {}) {
  const tickets = ticketsFor(order, prefix);
  const pay = paymentLines(order);
  const offline = order.source && order.source !== 'online';
  const receipt = offline && order.source !== 'comp';
  const received = receipt ? longDate(receivedDate(order)) : '';
  const fee = noFeeNote(order, catalog);
  const event = [catalog.title, catalog.date && new Date(`${catalog.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }), catalog.venue, catalog.time].filter(Boolean);
  const lines = [
    `Hi ${order.buyer.name},`,
    '',
    `Thank you for supporting the Walleyes For Tomorrow Bay of Green Bay Chapter. ${order.source === 'check' ? 'We received your check, and your banquet order is confirmed.' : 'Your banquet order is confirmed.'}`,
    '',
    ...event,
    '',
    'Your order:',
    ...order.lines.map((l) => `  ${l.qty} x ${l.name}  ${dollars(l.totalCents)}`),
    pay.total,
    ...(received ? [`  Received: ${received}`] : []),
    ...(fee ? [`  ${fee}`] : []),
    ...(attached ? ['  A PDF receipt is attached for your records.'] : []),
    ''
  ];
  if (tickets.length) {
    lines.push(`Your ticket numbers (${tickets.length} seat${tickets.length === 1 ? '' : 's'}):`);
    for (const t of tickets) lines.push(`  ${t.number}  ${t.guest}${t.table ? `  (${t.table})` : ''}`);
    lines.push('', offline
      ? `Your tickets will be held at the front door under ${order.buyer.company || order.buyer.name}. Just give your name when you arrive. Nothing needs to be printed.`
      : 'Give your name at the door on banquet night. Nothing needs to be printed.');
  }
  if (order.lines.some((l) => l.seats === 0 && l.id !== FEE_LINE_ID)) lines.push('', 'Pre-purchased raffle packages are ready for pickup at the front door on banquet night.');
  if (order.lines.some((l) => l.id === FEE_LINE_ID)) lines.push('', 'Thank you for covering the card processing fees. That part of your payment is a donation to the chapter.');
  lines.push('', `Order ${order.id}.${pay.receipt}`, `View your tickets: ${origin}/banquet/thanks/?order=${order.id}`, '', replyTo ? `Questions? Just reply to this email, or write to ${replyTo}.` : `Questions? Contact the chapter at ${origin}/contact/.`, '', 'Walleyes For Tomorrow Bay of Green Bay Chapter');
  const what = receipt ? 'Your banquet receipt' : 'Your banquet tickets';
  return { subject: `${what}: ${tickets.length ? `${tickets[0].number}${tickets.length > 1 ? ` to ${tickets.at(-1).number}` : ''}` : `order ${order.id}`}`, plainText: lines.join('\n') };
}

export function chapterNotice(order, prefix) {
  const tickets = ticketsFor(order, prefix);
  const flags = [order.overCapacity && 'OVER THE SEAT CAP: paid after its hold expired', order.amountMismatch != null && `PAID LESS THAN THE ORDER TOTAL (${dollars(order.amountMismatch)})`].filter(Boolean);
  return {
    subject: `${flags.length ? '[CHECK] ' : ''}Banquet order: ${order.buyer.company || order.buyer.name}, ${order.seats} seat${order.seats === 1 ? '' : 's'}, ${dollars(order.totalCents)}`,
    plainText: [
      ...flags,
      `Buyer: ${order.buyer.name}${order.buyer.company ? ` (${order.buyer.company})` : ''}`,
      order.buyer.email && `Email: ${order.buyer.email}`,
      order.buyer.phone && `Phone: ${order.buyer.phone}`,
      order.buyer.address && `Address: ${order.buyer.address}`,
      `Paid by: ${paidBy(order)}`,
      '',
      ...order.lines.map((l) => `${l.qty} x ${l.name}  ${dollars(l.totalCents)}`),
      `Total: ${dollars(order.totalCents)}`,
      '',
      ...tickets.map((t) => `${t.number}  ${t.guest}`),
      order.notes && `\nNotes: ${order.notes}`,
      '',
      `Order ${order.id}`,
      'The full roster is at /admin/tickets/ on the website.'
    ].filter((x) => x !== '' ? Boolean(x) : true).join('\n')
  };
}

export function cancelNotice(order, prefix) {
  const numbers = (order.firstTicket && order.seats) ? `${prefix}-${String(order.firstTicket).padStart(3, '0')}${order.seats > 1 ? ` to ${prefix}-${String(order.firstTicket + order.seats - 1).padStart(3, '0')}` : ''}` : '';
  return {
    subject: `Banquet order cancelled: ${order.buyer.company || order.buyer.name}, ${order.seats} seat${order.seats === 1 ? '' : 's'}, ${dollars(order.totalCents)}`,
    plainText: [
      `This board order was cancelled on the ticket page${order.cancelledBy ? ` by ${order.cancelledBy}` : ''}. Its seats are free again and it no longer counts in the totals or lists.`,
      '',
      `Buyer: ${order.buyer.name}${order.buyer.company ? ` (${order.buyer.company})` : ''}`,
      order.buyer.email && `Email: ${order.buyer.email}`,
      `Paid by: ${paidBy(order)}`,
      ...order.lines.map((l) => `${l.qty} x ${l.name}  ${dollars(l.totalCents)}`),
      `Total: ${dollars(order.totalCents)}`,
      numbers && `Ticket numbers (not reused): ${numbers}`,
      order.cancelReason && `Reason: ${order.cancelReason}`,
      `Order ${order.id}`,
      '',
      'The buyer was not emailed.'
    ].filter((x) => x !== '' ? Boolean(x) : true).join('\n')
  };
}
