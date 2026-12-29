// Receipt of purchase for a paid banquet order, as a one-or-more page PDF.
// Board members download it from /admin/tickets/, and it rides along as an attachment on
// receipt emails. Written by hand (standard Helvetica, no fonts embedded) so the API needs
// no PDF library. No mailing address or check payee is printed: the receipt only records
// what was paid, how, and when.
import { dollars, FEE_LINE_ID, chicagoDate } from './catalog.js';
import { ticketsFor } from './orders.js';

export const CHAPTER = 'Walleyes For Tomorrow Bay of Green Bay Chapter';
const OFFLINE = ['check', 'cash', 'square-in-person', 'comp'];

// Helvetica and Helvetica-Bold widths (1/1000 em) for ASCII 32-126, from the standard AFM files.
const W = {
  regular: [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584],
  bold: [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584]
};

// WinAnsi codes for the few non-Latin-1 characters people type (curly quotes, dashes, bullet).
const WIN = { '\u2018': 0x91, '\u2019': 0x92, '\u201c': 0x93, '\u201d': 0x94, '\u2022': 0x95, '\u2013': 0x96, '\u2014': 0x97, '\u2026': 0x85, '\u20ac': 0x80 };
const codes = (s) => [...String(s ?? '')].map((ch) => {
  const c = ch.codePointAt(0);
  if (WIN[ch]) return WIN[ch];
  if (c === 9 || c === 10 || c === 13) return 32;
  return c >= 32 && c <= 255 && !(c >= 127 && c < 160) ? c : 63; // '?'
});
const width = (s, size, bold = false) => codes(s).reduce((n, c) => n + (c >= 32 && c <= 126 ? W[bold ? 'bold' : 'regular'][c - 32] : 556), 0) * size / 1000;
const pdfString = (s) => `(${codes(s).map((c) => (c === 40 || c === 41 || c === 92 ? `\\${String.fromCharCode(c)}` : c > 126 ? `\\${c.toString(8).padStart(3, '0')}` : String.fromCharCode(c))).join('')})`;

/** Splits text into lines no wider than max points. */
function wrap(text, size, max, bold) {
  const out = [];
  for (const para of String(text ?? '').split('\n')) {
    let lineText = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = lineText ? `${lineText} ${word}` : word;
      if (width(next, size, bold) <= max || !lineText) lineText = next;
      else { out.push(lineText); lineText = word; }
    }
    out.push(lineText);
  }
  return out;
}

const longDate = (ymd) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd ?? '')
  ? new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  : '');

/** The day the payment came in: the date the board entered, else the day it was recorded, in Green Bay. */
export function receivedDate(order) {
  return order.receivedOn || (order.paidAt ? chicagoDate(new Date(order.paidAt)) : '');
}

/** How it was paid, in plain words, for the receipt and the receipt email. */
export function paymentDescription(order) {
  switch (order.source) {
    case 'check': return `Check${order.checkNumber ? ` #${order.checkNumber}` : ''}`;
    case 'cash': return 'Cash';
    case 'square-in-person': return 'Card, in person (Square)';
    case 'comp': return 'Complimentary, no charge';
    default: return 'Card, online (Square)';
  }
}

/** A line that a check or cash buyer paid no card processing fee, or '' where it doesn't apply. */
export function noFeeNote(order, catalog) {
  if (!catalog.feeCoveragePercent || !['check', 'cash'].includes(order.source)) return '';
  return `The optional ${catalog.feeCoveragePercent}% card processing fee does not apply to payments by ${order.source === 'check' ? 'check' : 'cash'}.`;
}

export const receiptFileName = (order, prefix) => {
  const t = ticketsFor(order, prefix);
  const who = (order.buyer.company || order.buyer.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'order';
  return `banquet-receipt-${t.length ? `${t[0].number}-` : ''}${who}.pdf`;
};

/**
 * Builds the receipt PDF. contact is the chapter's public email (CONTACT_INBOX), origin the site.
 * Returns a Buffer.
 */
export function receiptPdf(order, catalog, prefix, { origin = '', contact = '' } = {}) {
  const tickets = ticketsFor(order, prefix);
  const pages = [];
  let ops = [];
  let y = 0;
  const L = 54, R = 558, BOTTOM = 70;
  const GREEN = '0.110 0.294 0.212', GOLD = '0.784 0.592 0.165', GREY = '0.42 0.45 0.50', INK = '0.11 0.11 0.11';

  const text = (s, x, yy, { size = 10, bold = false, color = INK, align = 'left' } = {}) => {
    const w = width(s, size, bold);
    const tx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
    ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${color} rg ${tx.toFixed(2)} ${yy.toFixed(2)} Td ${pdfString(s)} Tj ET`);
  };
  const rule = (yy, color = '0.85 0.83 0.78', lw = 0.75) => ops.push(`${color} RG ${lw} w ${L} ${yy.toFixed(2)} m ${R} ${yy.toFixed(2)} l S`);
  const newPage = (first) => {
    if (ops.length) pages.push(ops);
    ops = [];
    if (first) {
      ops.push(`${GREEN} rg 0 702 612 90 re f`, `${GOLD} rg 0 698 612 4 re f`);
      text('Walleyes For Tomorrow', L, 752, { size: 20, bold: true, color: '1 1 1' });
      text('Bay of Green Bay Chapter', L, 732, { size: 12, color: '0.86 0.92 0.88' });
      text('RECEIPT', R, 752, { size: 20, bold: true, color: '1 1 1', align: 'right' });
      text('Banquet ticket purchase', R, 732, { size: 11, color: '0.86 0.92 0.88', align: 'right' });
      y = 666;
    } else {
      text(`${CHAPTER}: receipt (continued)`, L, 750, { size: 10, bold: true, color: GREEN });
      rule(742);
      y = 720;
    }
  };
  const need = (h) => { if (y - h < BOTTOM) newPage(false); };

  newPage(true);

  // Who and when.
  const received = longDate(receivedDate(order));
  const left = [
    ['Received from', [order.buyer.name, order.buyer.company, ...(order.buyer.address ? wrap(order.buyer.address, 10, 250) : []), order.buyer.email].filter(Boolean)]
  ];
  const right = [
    ['Date received', received || '-'],
    ['Payment', paymentDescription(order)],
    ['Order', order.id]
  ];
  text(left[0][0].toUpperCase(), L, y, { size: 8, bold: true, color: GREY });
  right.forEach(([label], i) => text(label.toUpperCase(), 360, y - i * 30, { size: 8, bold: true, color: GREY }));
  left[0][1].forEach((s, i) => text(s, L, y - 14 - i * 13, { size: i === 0 ? 12 : 10, bold: i === 0 }));
  right.forEach(([, v], i) => text(v, 360, y - 14 - i * 30, { size: 11, bold: i < 2 }));
  y -= Math.max(14 + left[0][1].length * 13, 14 + right.length * 30) + 12;

  // The event.
  const eventDate = catalog.date ? new Date(`${catalog.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
  rule(y + 6);
  y -= 14;
  text(catalog.title, L, y, { size: 13, bold: true, color: GREEN });
  y -= 15;
  text([eventDate, catalog.venue].filter(Boolean).join(' · '), L, y, { size: 10 });
  if (catalog.time) { y -= 13; for (const s of wrap(catalog.time, 10, R - L)) { text(s, L, y, { size: 10, color: GREY }); y -= 13; } y += 13; }
  y -= 26;

  // Items.
  const cols = { qty: 380, price: 470, amount: R };
  ops.push(`0.945 0.937 0.910 rg ${L} ${(y - 6).toFixed(2)} ${R - L} 20 re f`);
  text('Item', L + 6, y, { size: 9, bold: true });
  text('Qty', cols.qty, y, { size: 9, bold: true, align: 'right' });
  text('Price', cols.price, y, { size: 9, bold: true, align: 'right' });
  text('Amount', cols.amount - 6, y, { size: 9, bold: true, align: 'right' });
  y -= 22;
  const comp = order.source === 'comp';
  for (const l of order.lines) {
    const name = wrap(l.name, 10, cols.qty - L - 50);
    need(name.length * 13 + 8);
    name.forEach((s, i) => text(s, L + 6, y - i * 13, { size: 10 }));
    text(String(l.qty), cols.qty, y, { size: 10, align: 'right' });
    text(comp ? '-' : dollars(l.priceCents ?? Math.round(l.totalCents / l.qty)), cols.price, y, { size: 10, align: 'right' });
    text(comp ? '$0' : dollars(l.totalCents), cols.amount - 6, y, { size: 10, align: 'right' });
    y -= name.length * 13 + 6;
    rule(y + 9, '0.92 0.91 0.88', 0.5);
  }
  need(40);
  y -= 8;
  text(comp ? 'Total' : 'Total paid', cols.price, y, { size: 12, bold: true, align: 'right' });
  text(comp ? '$0' : dollars(order.totalCents), cols.amount - 6, y, { size: 12, bold: true, align: 'right', color: GREEN });
  y -= 18;
  const paidLine = comp
    ? 'Complimentary: no payment was due.'
    : `Paid in full${order.source === 'check' ? ` by check${order.checkNumber ? ` #${order.checkNumber}` : ''}` : order.source === 'cash' ? ' in cash' : ' by card'}${received ? `, received ${received}` : ''}.`;
  for (const s of wrap(paidLine, 10, R - L)) { text(s, L, y, { size: 10 }); y -= 13; }
  const fee = noFeeNote(order, catalog);
  if (fee) for (const s of wrap(fee, 10, R - L)) { text(s, L, y, { size: 10, color: GREY }); y -= 13; }
  if (order.lines.some((l) => l.id === FEE_LINE_ID)) for (const s of wrap('The card fee coverage line is a donation to the chapter.', 10, R - L)) { text(s, L, y, { size: 10, color: GREY }); y -= 13; }
  y -= 14;

  // Tickets, two columns.
  if (tickets.length) {
    need(40);
    text(`Ticket numbers (${tickets.length} seat${tickets.length === 1 ? '' : 's'})`, L, y, { size: 11, bold: true, color: GREEN });
    y -= 6;
    rule(y);
    y -= 15;
    const half = Math.ceil(tickets.length / 2);
    const colX = [L, 312];
    for (let i = 0; i < half; i++) {
      need(14);
      for (const [c, t] of [[0, tickets[i]], [1, tickets[i + half]]]) {
        if (!t) continue;
        text(t.number, colX[c], y, { size: 10, bold: true });
        const guest = wrap(t.guest, 10, 180)[0];
        text(guest, colX[c] + 72, y, { size: 10 });
      }
      y -= 14;
    }
    y -= 6;
    need(30);
    for (const s of wrap(`Tickets are held at the front door under ${order.buyer.company || order.buyer.name}. Give your name when you arrive; nothing needs to be printed.`, 10, R - L)) { text(s, L, y, { size: 10 }); y -= 13; }
  }
  if (order.lines.some((l) => l.seats === 0 && l.id !== FEE_LINE_ID)) {
    need(16);
    for (const s of wrap('Pre-purchased raffle packages are ready for pickup at the front door on banquet night.', 10, R - L)) { text(s, L, y, { size: 10 }); y -= 13; }
  }

  // Footer on the last page.
  need(60);
  y -= 16;
  rule(y);
  y -= 16;
  text(`Thank you for supporting the ${CHAPTER}.`, L, y, { size: 10, bold: true, color: GREEN });
  y -= 13;
  const site = origin.replace(/^https?:\/\//, '');
  const reach = [contact && `Questions: ${contact}`, site].filter(Boolean).join(' · ');
  if (reach) text(reach, L, y, { size: 9, color: GREY });
  pages.push(ops);

  // Page numbers when it runs over one page.
  if (pages.length > 1) pages.forEach((p, i) => {
    ops = p;
    text(`Page ${i + 1} of ${pages.length}`, R, 40, { size: 8, color: GREY, align: 'right' });
  });

  return buildPdf(pages, `Banquet receipt, ${order.buyer.company || order.buyer.name}`);
}

function buildPdf(pages, title) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalogId = add(null);
  const pagesId = add(null);
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const p of pages) {
    const stream = Buffer.from(p.join('\n'), 'latin1');
    const content = add({ stream });
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const info = add(`<< /Title ${pdfString(title)} /Producer (Walleyes For Tomorrow Bay of Green Bay Chapter) >>`);

  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const part = body?.stream
      ? Buffer.concat([head, Buffer.from(`<< /Length ${body.stream.length} >>\nstream\n`, 'latin1'), body.stream, Buffer.from('\nendstream\nendobj\n', 'latin1')])
      : Buffer.concat([head, Buffer.from(`${body}\nendobj\n`, 'latin1')]);
    chunks.push(part);
    offset += part.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${info} 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}

export const isOffline = (order) => OFFLINE.includes(order.source);
