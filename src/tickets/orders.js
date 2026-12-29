// Seat holds, payment confirmation, ticket numbers and the roster.
// Everything here works against the store interface in store.js.

import { randomBytes } from 'node:crypto';
import { Conflict } from './store.js';
import { dollars, FEE_LINE_ID } from './catalog.js';

export const HOLD_MINUTES = 45;
const RETRIES = 25;
const pause = (attempt) => new Promise((r) => setTimeout(r, Math.random() * 25 * Math.min(attempt + 1, 8)));

export class SoldOut extends Error {
  constructor(seatsLeft) {
    super(seatsLeft > 0
      ? `Only ${seatsLeft} seat${seatsLeft === 1 ? ' is' : 's are'} left. Please lower the number of seats in your order.`
      : 'The banquet is sold out.');
    this.seatsLeft = seatsLeft;
  }
}

export const newOrderId = () => randomBytes(12).toString('base64url');

/** Splits holds into active and expired, without changing the document. */
function splitHolds(doc, now) {
  const active = {}, expired = {};
  for (const [id, h] of Object.entries(doc.holds ?? {})) (h.expires > now ? active : expired)[id] = h;
  return { active, expired };
}

export function seatsHeld(doc, now = Date.now()) {
  return Object.values(splitHolds(doc, now).active).reduce((n, h) => n + h.seats, 0);
}

export function seatsLeft(doc, capacity, now = Date.now()) {
  return Math.max(0, capacity - doc.seatsSold - seatsHeld(doc, now));
}

/** Retries an inventory change until it lands without a conflicting write. */
async function withInventory(store, change) {
  for (let i = 0; i < RETRIES; i++) {
    const { doc, etag } = await store.getInventory();
    const result = change(doc);
    if (result?.skipWrite) return result;
    try { await store.putInventory(doc, etag); return result; }
    catch (e) { if (!(e instanceof Conflict)) throw e; }
    await pause(i);
  }
  throw new Error('Too many people are ordering at once. Please try again.');
}

/**
 * Holds `seats` seats for an order, or throws SoldOut. Expired holds are dropped
 * and returned so the caller can close their Square links.
 */
export async function holdSeats(store, { orderId, seats, capacity, now = Date.now(), minutes = HOLD_MINUTES, linkId }) {
  return withInventory(store, (doc) => {
    const { active, expired } = splitHolds(doc, now);
    doc.holds = active;
    const left = seatsLeft(doc, capacity, now);
    if (seats > left) throw new SoldOut(left);
    if (seats > 0) doc.holds[orderId] = { seats, expires: now + minutes * 60000, ...(linkId ? { linkId } : {}) };
    return { expired };
  });
}

export async function setHoldLink(store, orderId, linkId) {
  return withInventory(store, (doc) => {
    if (!doc.holds?.[orderId]) return { skipWrite: true };
    doc.holds[orderId].linkId = linkId;
  });
}

export async function releaseHold(store, orderId) {
  return withInventory(store, (doc) => {
    if (!doc.holds?.[orderId]) return { skipWrite: true };
    delete doc.holds[orderId];
  });
}

/**
 * Marks an order paid and gives each seat a ticket number. Safe to call twice:
 * the second call changes nothing and returns newlyPaid: false.
 */
export async function confirmPaid(store, orderId, { capacity, paymentId, amountCents, now = Date.now() } = {}) {
  const order = await store.getOrder(orderId);
  if (!order) return { order: null, newlyPaid: false };
  if (order.status === 'paid' || order.status === 'refunded') return { order, newlyPaid: false };

  const { first, sold } = await withInventory(store, (doc) => {
    doc.assigned ??= {};
    if (orderId in doc.assigned) return { skipWrite: true, first: doc.assigned[orderId], sold: doc.seatsSold };
    const first = order.seats > 0 ? doc.nextTicket : 0;
    doc.nextTicket += order.seats;
    doc.assigned[orderId] = first;
    doc.seatsSold += order.seats;
    delete doc.holds?.[orderId];
    return { first, sold: doc.seatsSold };
  });

  Object.assign(order, {
    status: 'paid',
    firstTicket: first,
    paidAt: new Date(now).toISOString(),
    ...(paymentId ? { paymentId } : {}),
    ...(capacity && sold > capacity ? { overCapacity: true } : {}),
    ...(amountCents != null && amountCents < order.totalCents ? { amountMismatch: amountCents } : {})
  });
  await store.putOrder(order);
  return { order, newlyPaid: true };
}

/** A full refund frees the seats (their ticket numbers are never reused). */
export async function markRefunded(store, orderId, { refundedCents, now = Date.now() }) {
  const order = await store.getOrder(orderId);
  if (!order || order.status !== 'paid') return order;
  order.refundedCents = refundedCents;
  if (refundedCents >= order.totalCents) {
    await withInventory(store, (doc) => { doc.seatsSold = Math.max(0, doc.seatsSold - order.seats); });
    order.status = 'refunded';
    order.refundedAt = new Date(now).toISOString();
  }
  await store.putOrder(order);
  return order;
}

/**
 * Cancels a board-recorded order (a mistake, a test, a bounced check): frees its seats and
 * drops it from the totals and lists. Its ticket numbers are never reused. Online orders
 * are refunded in Square instead, which frees their seats through the webhook.
 */
export async function cancelBoardOrder(store, orderId, { now = Date.now(), by = '', reason = '' } = {}) {
  const order = await store.getOrder(orderId);
  if (!order || order.status !== 'paid') return { order, cancelled: false };
  await withInventory(store, (doc) => { doc.seatsSold = Math.max(0, doc.seatsSold - order.seats); });
  Object.assign(order, { status: 'cancelled', cancelledAt: new Date(now).toISOString(), ...(by ? { cancelledBy: by } : {}), ...(reason ? { cancelReason: reason } : {}) });
  await store.putOrder(order);
  return { order, cancelled: true };
}

/**
 * Online orders whose checkout was started but never paid, and whose seat hold has run out.
 * Normally the next checkout closes these, but a hold can also be dropped by a board order
 * (or simply sit there when nobody else orders), so the board roster sweeps them too.
 * Skips anything Square has already confirmed (doc.assigned) and gives a few extra minutes
 * past the hold so a payment finishing right at the end is never cut off.
 */
export function staleCheckouts(orders, doc, now = Date.now(), minutes = HOLD_MINUTES + 5) {
  const { active } = splitHolds(doc, now);
  return orders.filter((o) => o.status === 'pending' && o.source === 'online'
    && !(o.id in active) && !(o.id in (doc.assigned ?? {}))
    && Date.parse(o.createdAt) + minutes * 60000 <= now);
}

export async function markExpired(store, orderIds) {
  for (const id of orderIds) {
    const order = await store.getOrder(id);
    if (order?.status === 'pending') { order.status = 'expired'; await store.putOrder(order); }
  }
}

/** Ticket numbers look like WFT27-001; the year comes from the banquet date. */
export function ticketPrefix(date) {
  return /^\d{4}/.test(date ?? '') ? `WFT${date.slice(2, 4)}` : 'WFT';
}

export function parseGuests(text) {
  if (typeof text !== 'string') return [];
  return text.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 60);
}

/** One entry per seat: ticket number, package and guest name. */
export function ticketsFor(order, prefix) {
  if (!['paid', 'refunded'].includes(order.status) || !order.firstTicket) return [];
  const out = [];
  let n = order.firstTicket;
  const guests = [...(order.guests ?? [])];
  for (const line of order.lines) {
    const perPackage = line.seats / line.qty;
    for (let i = 0; i < line.seats; i++) {
      out.push({
        number: `${prefix}-${String(n++).padStart(3, '0')}`,
        package: line.name,
        table: perPackage > 1 ? `${line.name} #${Math.floor(i / perPackage) + 1}` : '',
        guest: guests.shift() || `Guest of ${order.buyer.company || order.buyer.name}`
      });
    }
  }
  return out;
}

const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheet formulas out
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

/** How an order was paid, for the roster and the chapter's copy (adds the check number). */
export function paidBy(order) {
  return order.source === 'check' && order.checkNumber ? `check #${order.checkNumber}` : order.source;
}

/** One row per seat (paid and refunded orders), then one row per seatless add-on. */
export function rosterCsv(orders, prefix) {
  const header = ['Ticket', 'Guest', 'Package', 'Table', 'Buyer', 'Company', 'Email', 'Phone', 'Address', 'Order', 'Paid by', 'Status', 'Order total', 'Paid at', 'Notes'];
  const rows = [header];
  const sorted = orders.filter((o) => ['paid', 'refunded'].includes(o.status)).sort((a, b) => (a.firstTicket || 1e9) - (b.firstTicket || 1e9) || a.paidAt.localeCompare(b.paidAt));
  for (const o of sorted) {
    const base = [o.buyer.name, o.buyer.company, o.buyer.email, o.buyer.phone, o.buyer.address, o.id, paidBy(o), o.status, dollars(o.totalCents), o.paidAt, o.notes];
    for (const t of ticketsFor(o, prefix)) rows.push([t.number, t.guest, t.package, t.table, ...base]);
    for (const l of o.lines.filter((l) => l.seats === 0)) rows.push(['', '', `${l.name} x${l.qty}`, '', ...base]);
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function summary(orders, inventoryDoc, capacity, now = Date.now()) {
  const paid = orders.filter((o) => o.status === 'paid');
  const byPackage = {};
  let feeCoverageCents = 0;
  for (const o of paid) for (const l of o.lines) {
    if (l.id === FEE_LINE_ID) { feeCoverageCents += l.totalCents; continue; }
    byPackage[l.name] = (byPackage[l.name] ?? 0) + l.qty;
  }
  return {
    capacity,
    seatsSold: inventoryDoc.seatsSold,
    seatsHeld: seatsHeld(inventoryDoc, now),
    seatsLeft: seatsLeft(inventoryDoc, capacity, now),
    orders: paid.length,
    revenueCents: paid.reduce((n, o) => n + o.totalCents, 0),
    // Part of revenueCents: optional card fee coverage donations.
    feeCoverageCents,
    byPackage
  };
}
