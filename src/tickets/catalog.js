// Ticket packages, prices and the seat cap come from the website's banquet entry
// (src/content/settings/banquet.json, edited in /admin). The website's deploy
// workflow copies that file to api/banquet.json, next to this package, so the
// prices people see and the prices Square charges are always the same file.

import { readFileSync } from 'node:fs';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** GitHub usernames: letters, digits and single hyphens, at most 39 characters. */
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Board members who may use the ticket page (roster, check-in, recording orders) without
 * being able to edit the website: the banquet entry's ticketHelpers list. Each entry is a
 * GitHub username or an email address, matched against a verified email on the person's
 * GitHub account (so the board can add someone before they make their account).
 * Stored lowercase; bad entries are skipped.
 */
export function ticketHelpers(banquet) {
  const list = Array.isArray(banquet?.ticketHelpers) ? banquet.ticketHelpers : [];
  return new Set(list.map((x) => String(x ?? '').trim().toLowerCase())
    .map((x) => (x.includes('@') && !x.startsWith('@') ? x : x.replace(/^@/, '')))
    .filter((x) => EMAIL.test(x) || GITHUB_LOGIN.test(x)));
}

export const MAX_SEATS_PER_ORDER = 40;
/** Gun Board packages carry no seat, so online they must come with a banquet ticket. */
export const GUN_BOARD_ID = 'gun-board';
export const GUN_BOARD_NEEDS_SEAT = 'Gun Board packages require a banquet ticket in the same order. Already have a ticket and want more? Contact Tom Kraft at krafty1714@gmail.com.';

export const FEE_LINE_ID = 'fee-coverage';
export const FEE_LINE_NAME = 'Card fee coverage (donation)';
export const MAX_QTY_PER_PACKAGE = 20;
/** Gun Board packages have no real cap; 999 only catches a typo. */
export const MAX_GUN_BOARD_PER_ORDER = 999;
export const maxQtyFor = (id) => (id === GUN_BOARD_ID ? MAX_GUN_BOARD_PER_ORDER : MAX_QTY_PER_PACKAGE);

/** Today's date in Green Bay as YYYY-MM-DD. */
export function chicagoDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
}

/** A date like 2027-02-01 is open through the end of that day in Green Bay. */
export function openOn(date, now = new Date()) {
  return !DATE.test(date ?? '') || chicagoDate(now) <= date;
}

function money(value) {
  const n = typeof value === 'string' ? Number(value.replace(/[$,\s]/g, '')) : value;
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Bad price: ${value}`);
  return Math.round(n * 100);
}

export function buildCatalog(banquet) {
  const packages = new Map();
  for (const p of banquet?.packages ?? []) {
    if (!p?.id || !/^[a-z0-9-]{1,40}$/.test(p.id) || p.id === FEE_LINE_ID || packages.has(p.id)) throw new Error(`Bad package id: ${p?.id}`);
    const seats = Number(p.seats ?? 0);
    if (!Number.isInteger(seats) || seats < 0 || seats > 20) throw new Error(`Bad seats for ${p.id}`);
    packages.set(p.id, {
      id: p.id,
      name: String(p.name || p.id),
      priceCents: money(p.price),
      seats,
      availableUntil: DATE.test(p.availableUntil ?? '') ? p.availableUntil : ''
    });
  }
  const capacity = Number(banquet?.seatCapacity ?? 0);
  // Optional donation that covers card fees, as a percent of the ticket subtotal. 0 turns it off.
  const fee = Number(banquet?.feeCoveragePercent ?? 0);
  return {
    title: String(banquet?.title || 'Banquet'),
    date: banquet?.date || '',
    venue: banquet?.venue || '',
    time: banquet?.time || '',
    onSale: banquet?.ticketStatus === 'On sale',
    orderDeadline: DATE.test(banquet?.orderDeadline ?? '') ? banquet.orderDeadline : '',
    capacity: Number.isInteger(capacity) && capacity > 0 ? capacity : 0,
    feeCoveragePercent: Number.isFinite(fee) && fee > 0 && fee <= 10 ? fee : 0,
    helpers: ticketHelpers(banquet),
    packages
  };
}

let cached;
export function loadCatalog(path = new URL('../../banquet.json', import.meta.url)) {
  cached ??= buildCatalog(JSON.parse(readFileSync(path, 'utf8')));
  return cached;
}

/** Online orders are open while the banquet is On sale, a seat cap is set, and the deadline hasn't passed. */
export function salesOpen(catalog, now = new Date()) {
  return catalog.onSale && catalog.capacity > 0 && catalog.packages.size > 0 && openOn(catalog.orderDeadline, now);
}

export function packageOpen(pkg, now = new Date()) {
  return openOn(pkg.availableUntil, now);
}

/**
 * Turns { packageId: quantity } into priced lines. Throws a message safe to show
 * the buyer. Prices always come from the catalog, never from the browser.
 */
export function priceOrder(catalog, items, now = new Date()) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new Error('Choose at least one ticket option.');
  const lines = [];
  for (const [id, raw] of Object.entries(items)) {
    const qty = Number(raw);
    if (!qty) continue;
    const pkg = catalog.packages.get(id);
    if (!pkg) throw new Error('One of the ticket options is no longer offered. Please reload the page.');
    const max = maxQtyFor(id);
    if (!Number.isInteger(qty) || qty < 0 || qty > max) throw new Error(`Choose between 0 and ${max} of ${pkg.name}.`);
    if (!packageOpen(pkg, now)) throw new Error(`${pkg.name} is no longer available.`);
    lines.push({ id, name: pkg.name, qty, priceCents: pkg.priceCents, seats: pkg.seats * qty, totalCents: pkg.priceCents * qty });
  }
  if (!lines.length) throw new Error('Choose at least one ticket option.');
  const seats = lines.reduce((n, l) => n + l.seats, 0);
  if (seats > MAX_SEATS_PER_ORDER) throw new Error(`Online orders are limited to ${MAX_SEATS_PER_ORDER} seats. Please contact the chapter for larger groups.`);
  return { lines, seats, totalCents: lines.reduce((n, l) => n + l.totalCents, 0) };
}

/** The fee coverage donation for a ticket subtotal, in cents, rounded to the nearest cent. */
export function feeCoverageCents(catalog, subtotalCents) {
  return catalog.feeCoveragePercent > 0 ? Math.round((subtotalCents * catalog.feeCoveragePercent) / 100) : 0;
}

/**
 * Adds the buyer's optional card fee coverage donation as its own line. It takes no seat
 * and is worked out here from the ticket subtotal, never taken from the browser.
 */
export function addFeeCoverage(catalog, priced) {
  const cents = feeCoverageCents(catalog, priced.totalCents);
  if (!cents) return priced;
  const line = { id: FEE_LINE_ID, name: FEE_LINE_NAME, qty: 1, priceCents: cents, seats: 0, totalCents: cents };
  return { ...priced, lines: [...priced.lines, line], totalCents: priced.totalCents + cents, feeCoverageCents: cents };
}

export const dollars = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
