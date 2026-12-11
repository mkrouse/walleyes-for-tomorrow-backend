// Confirmation email to the buyer and a copy to the chapter.
import { dollars } from './catalog.js';
import { ticketsFor } from './orders.js';

export function confirmationEmail(order, catalog, prefix, origin, replyTo = '') {
  const tickets = ticketsFor(order, prefix);
  const event = [catalog.title, catalog.date && new Date(`${catalog.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }), catalog.venue, catalog.time].filter(Boolean);
  const lines = [
    `Hi ${order.buyer.name},`,
    '',
    'Thank you for supporting the Walleyes For Tomorrow Bay of Green Bay Chapter. Your banquet order is confirmed.',
    '',
    ...event,
    '',
    'Your order:',
    ...order.lines.map((l) => `  ${l.qty} x ${l.name}  ${dollars(l.totalCents)}`),
    `  Total paid: ${dollars(order.totalCents)}`,
    ''
  ];
  if (tickets.length) {
    lines.push(`Your ticket numbers (${tickets.length} seat${tickets.length === 1 ? '' : 's'}):`);
    for (const t of tickets) lines.push(`  ${t.number}  ${t.guest}${t.table ? `  (${t.table})` : ''}`);
    lines.push('', 'Give your name at the door on banquet night. Nothing needs to be printed.');
  }
  if (order.lines.some((l) => l.seats === 0)) lines.push('', 'Pre-purchased raffle packages are ready for pickup at the front door on banquet night.');
  lines.push('', `Order ${order.id}. Your Square receipt was sent separately.`, `View your tickets: ${origin}/banquet/thanks/?order=${order.id}`, '', replyTo ? `Questions? Just reply to this email, or write to ${replyTo}.` : `Questions? Contact the chapter at ${origin}/contact/.`, '', 'Walleyes For Tomorrow Bay of Green Bay Chapter');
  return { subject: `Your banquet tickets: ${tickets.length ? `${tickets[0].number}${tickets.length > 1 ? ` to ${tickets.at(-1).number}` : ''}` : `order ${order.id}`}`, plainText: lines.join('\n') };
}

export function chapterNotice(order, prefix) {
  const tickets = ticketsFor(order, prefix);
  const flags = [order.overCapacity && 'OVER THE SEAT CAP: paid after its hold expired', order.amountMismatch != null && `PAID LESS THAN THE ORDER TOTAL (${dollars(order.amountMismatch)})`].filter(Boolean);
  return {
    subject: `${flags.length ? '[CHECK] ' : ''}Banquet order: ${order.buyer.company || order.buyer.name}, ${order.seats} seat${order.seats === 1 ? '' : 's'}, ${dollars(order.totalCents)}`,
    plainText: [
      ...flags,
      `Buyer: ${order.buyer.name}${order.buyer.company ? ` (${order.buyer.company})` : ''}`,
      `Email: ${order.buyer.email}`,
      order.buyer.phone && `Phone: ${order.buyer.phone}`,
      order.buyer.address && `Address: ${order.buyer.address}`,
      `Paid by: ${order.source}`,
      '',
      ...order.lines.map((l) => `${l.qty} x ${l.name}  ${dollars(l.totalCents)}`),
      `Total: ${dollars(order.totalCents)}`,
      '',
      ...tickets.map((t) => `${t.number}  ${t.guest}`),
      order.notes && `\nNotes: ${order.notes}`,
      '',
      'The full roster is at /admin/tickets/ on the website.'
    ].filter((x) => x !== '' ? Boolean(x) : true).join('\n')
  };
}
