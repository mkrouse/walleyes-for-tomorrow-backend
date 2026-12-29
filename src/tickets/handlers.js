// HTTP handlers for banquet ticket sales. Routes are registered in src/index.js.
import { createHash } from 'node:crypto';
import { line, paragraph, emailAddress, sameOrigin } from '../validation.js';
import { verifyTurnstile, sendWithAcs } from '../contact.js';
import { loadCatalog, salesOpen, packageOpen, priceOrder, addFeeCoverage, chicagoDate, GUN_BOARD_ID, GUN_BOARD_NEEDS_SEAT } from './catalog.js';
import { tableStore } from './store.js';
import { squareClient, validSignature } from './square.js';
import {
  SoldOut, newOrderId, holdSeats, setHoldLink, releaseHold, confirmPaid, markRefunded, markExpired,
  staleCheckouts, cancelBoardOrder, seatsLeft, ticketPrefix, parseGuests, ticketsFor, rosterCsv, summary
} from './orders.js';
import { confirmationEmail, chapterNotice, cancelNotice } from './email.js';
import { receiptPdf, receiptFileName, isOffline } from './receipt.js';

const MANUAL_SOURCES = ['check', 'cash', 'comp', 'square-in-person'];

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (status, body) => ({ status, jsonBody: body, headers });

export function ticketsConfigured(env) {
  return Boolean(env.PUBLIC_ORIGIN && env.TICKETS_STORAGE_CONNECTION && env.SQUARE_ACCESS_TOKEN && env.SQUARE_LOCATION_ID && env.TURNSTILE_SECRET_KEY);
}

let defaultStore;
const sandbox = (env) => env.SQUARE_ENVIRONMENT === 'sandbox';

/**
 * Orders are accepted while the banquet is On sale. In Square sandbox mode they are
 * also accepted before that, so the board can test with Square's test cards while
 * the public page still says "coming soon". No real money can move in sandbox.
 */
export function ordersOpen(catalog, env, now) {
  return ticketsConfigured(env) && (salesOpen(catalog, now) || (sandbox(env) && salesOpen({ ...catalog, onSale: true }, now)));
}
function deps(overrides) {
  const env = overrides.env ?? process.env;
  return {
    env,
    catalog: overrides.catalog ?? (() => loadCatalog()),
    store: overrides.store ?? (() => (defaultStore ??= tableStore(env.TICKETS_STORAGE_CONNECTION, sandbox(env) ? 'sandbox' : ''))),
    square: overrides.square ?? squareClient(env, overrides.request),
    send: overrides.send ?? sendWithAcs,
    request: overrides.request ?? fetch,
    now: overrides.now ?? (() => Date.now())
  };
}

const value = (x) => (typeof x === 'function' ? x() : x);

async function readJson(req, max = 16384) {
  if (!(req.headers.get('content-type') || '').startsWith('application/json')) throw new Error('Send JSON.');
  const raw = await req.text();
  if (Buffer.byteLength(raw) > max) throw new Error('Request too large.');
  return JSON.parse(raw);
}

function buyerFrom(body) {
  const b = body?.buyer ?? {};
  return {
    name: line(b.name, 'Name', 100, true),
    company: line(b.company, 'Company', 120),
    email: emailAddress(b.email),
    phone: line(b.phone, 'Phone', 40, true),
    address: line(b.address, 'Address', 200)
  };
}

/** Closes Square links whose seat holds ran out, so nobody can pay for a released seat. */
async function closeExpired(d, store, expired, context) {
  const ids = Object.keys(expired ?? {});
  if (!ids.length) return;
  for (const h of Object.values(expired)) if (h.linkId) await d.square.deletePaymentLink(h.linkId).catch((e) => context?.warn?.('delete link failed', e.message));
  await markExpired(store, ids).catch((e) => context?.warn?.('mark expired failed', e.message));
}

/**
 * Marks unpaid online checkouts whose hold ran out as expired and closes their Square
 * links, so they drop off the board page and the buyer can't pay later by accident
 * (for example after switching to a mailed check). Returns the ids it expired.
 */
async function sweepStale(d, store, orders, doc, now, context) {
  const stale = staleCheckouts(orders, doc, now);
  if (!stale.length) return new Set();
  for (const o of stale) if (o.paymentLinkId) await d.square.deletePaymentLink(o.paymentLinkId).catch((e) => context?.warn?.('delete link failed', e.message));
  await markExpired(store, stale.map((o) => o.id)).catch((e) => context?.warn?.('mark expired failed', e.message));
  return new Set(stale.map((o) => o.id));
}

// GET /api/tickets/availability
export function availabilityHandler(o = {}) {
  const d = deps(o);
  return async (_req, context) => {
    const catalog = value(d.catalog);
    const now = d.now();
    const open = ordersOpen(catalog, d.env, new Date(now));
    let left = null;
    if (open) {
      try { left = seatsLeft((await value(d.store).getInventory()).doc, catalog.capacity, now); }
      catch (e) { context?.error?.('inventory read failed', e.message); return reply(503, { open: false, error: 'Ticket sales are briefly unavailable. Please try again shortly.' }); }
    }
    return reply(200, {
      ...(sandbox(d.env) ? { sandbox: true } : {}),
      open: open && left > 0,
      soldOut: open && left === 0,
      capacity: catalog.capacity,
      feeCoveragePercent: catalog.feeCoveragePercent,
      seatsLeft: left,
      packages: [...catalog.packages.values()].map((p) => ({ id: p.id, seats: p.seats, available: open && packageOpen(p, new Date(now)) && (left ?? 0) >= p.seats }))
    });
  };
}

// POST /api/tickets/checkout { items: {id: qty}, coverFees, buyer: {...}, guests, notes, token }
// Holds the seats, records the order and returns the Square checkout URL.
export function checkoutHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    const { env } = d;
    const catalog = value(d.catalog);
    const now = d.now();
    if (!ordersOpen(catalog, env, new Date(now))) return reply(503, { error: 'Online ticket sales are closed.' });
    if (!sameOrigin(req.headers.get('origin'), env.PUBLIC_ORIGIN)) return reply(403, { error: 'Request not allowed.' });

    let body, buyer, priced, guests, notes;
    try {
      body = await readJson(req);
      if (body.website) throw new Error('Unable to accept this order.'); // honeypot
      buyer = buyerFrom(body);
      priced = priceOrder(catalog, body.items, new Date(now));
      // Online only: the board's manual order form still records Gun Board-only orders.
      if (priced.seats === 0 && priced.lines.some((l) => l.id === GUN_BOARD_ID)) throw new Error(GUN_BOARD_NEEDS_SEAT);
      if (body.coverFees === true) priced = addFeeCoverage(catalog, priced);
      guests = parseGuests(paragraph(body.guests, 'Guest names', 3000));
      notes = paragraph(body.notes, 'Notes', 1000);
    } catch (error) {
      return reply(400, { error: error instanceof SyntaxError ? 'Send the order form.' : error.message });
    }

    try {
      if (!await verifyTurnstile(body.token, 'tickets', env, d.request)) return reply(400, { error: 'Please complete the verification again.' });
    } catch {
      return reply(502, { error: 'Verification is unavailable right now. Please try again shortly.' });
    }

    const store = value(d.store);
    const id = newOrderId();
    let expired;
    try { ({ expired } = await holdSeats(store, { orderId: id, seats: priced.seats, capacity: catalog.capacity, now })); }
    catch (error) {
      if (error instanceof SoldOut) return reply(409, { error: error.message, seatsLeft: error.seatsLeft });
      context?.error?.('hold failed', error.message);
      return reply(503, { error: 'Ticket sales are briefly unavailable. Please try again shortly.' });
    }

    const order = {
      id, status: 'pending', source: 'online', createdAt: new Date(now).toISOString(),
      buyer, guests, notes, lines: priced.lines, seats: priced.seats, totalCents: priced.totalCents
    };
    try {
      await store.putOrder(order);
      const link = await d.square.createPaymentLink(order, {
        redirectUrl: `${env.PUBLIC_ORIGIN}/banquet/thanks/?order=${id}`,
        supportEmail: env.CONTACT_INBOX
      });
      Object.assign(order, { paymentLinkId: link.id, squareOrderId: link.squareOrderId });
      await store.putOrder(order);
      await setHoldLink(store, id, link.id);
      await closeExpired(d, store, expired, context);
      return reply(200, { url: link.url, order: id });
    } catch (error) {
      context?.error?.('checkout failed', error.message);
      await releaseHold(store, id).catch(() => {});
      await store.putOrder({ ...order, status: 'cancelled' }).catch(() => {});
      return reply(502, { error: 'We could not start the Square checkout. Please try again in a minute.' });
    }
  };
}

// POST /api/square-webhook  (payment.created, payment.updated, refund.created, refund.updated)
export function webhookHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    const { env } = d;
    const raw = await req.text();
    const url = env.SQUARE_WEBHOOK_URL || `${env.PUBLIC_ORIGIN}/api/square-webhook`;
    if (!validSignature(raw, req.headers.get('x-square-hmacsha256-signature'), { key: env.SQUARE_WEBHOOK_SIGNATURE_KEY, url })) {
      return { status: 401, headers };
    }
    let event;
    try { event = JSON.parse(raw); } catch { return { status: 400, headers }; }
    const catalog = value(d.catalog);
    const store = value(d.store);
    const prefix = ticketPrefix(catalog.date);

    try {
      if (event.type === 'payment.created' || event.type === 'payment.updated') {
        const payment = event.data?.object?.payment;
        if (payment?.status !== 'COMPLETED' || !payment.order_id) return { status: 200, headers };
        const squareOrder = await d.square.getOrder(payment.order_id);
        const orderId = squareOrder?.reference_id;
        if (!orderId) return { status: 200, headers }; // a sale that isn't a banquet order, e.g. a donation
        const { order, newlyPaid } = await confirmPaid(store, orderId, { capacity: catalog.capacity, paymentId: payment.id, amountCents: payment.amount_money?.amount, now: d.now() });
        if (order && newlyPaid) await notify(d, order, catalog, prefix, context);
      } else if (event.type === 'refund.created' || event.type === 'refund.updated') {
        const refund = event.data?.object?.refund;
        if (refund?.status !== 'COMPLETED' || !refund.payment_id) return { status: 200, headers };
        const payment = await d.square.getPayment(refund.payment_id);
        const squareOrder = payment?.order_id && await d.square.getOrder(payment.order_id);
        if (squareOrder?.reference_id) await markRefunded(store, squareOrder.reference_id, { refundedCents: payment.refunded_money?.amount ?? 0, now: d.now() });
      }
    } catch (error) {
      context?.error?.('webhook failed', error.message);
      return { status: 500, headers }; // Square retries
    }
    return { status: 200, headers };
  };
}

// Emails the buyer and the chapter. Returns true when the buyer's email was handed to ACS.
// The chapter inbox (CONTACT_INBOX) gets a blind copy of every buyer confirmation and the
// order notice for every order, so news@ holds a full record. TICKETS_NOTIFY, if set, also
// gets the order notice. Pass { buyer: false } to skip the buyer's email (board orders
// recorded without a confirmation still send the chapter notice). Board orders (check, cash,
// in-person card, comp) carry the PDF receipt as an attachment.
async function notify(d, order, catalog, prefix, context, { buyer = true } = {}) {
  const { env } = d;
  if (!mailReady(env)) return false;
  const inbox = env.CONTACT_INBOX || '';
  const chapter = [inbox, env.TICKETS_NOTIFY || ''].filter((a, i, all) => a && all.findIndex((b) => b && same(a, b)) === i);
  let sent = false;
  if (buyer && order.buyer.email) sent = await sendBuyerEmail(d, order, catalog, prefix, order.buyer.email, context);
  if (chapter.length) {
    await mail(d, {
      recipients: { to: chapter.map((address) => ({ address })) },
      ...(order.buyer.email ? { replyTo: [{ address: order.buyer.email, displayName: order.buyer.name }] } : {}),
      content: chapterNotice(order, prefix)
    }, context);
  }
  return sent;
}

const mailReady = (env) => Boolean(env.ACS_CONNECTION_STRING && env.MAIL_SENDER);
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const mail = (d, message, context) => d.send({ senderAddress: d.env.MAIL_SENDER, ...message }, d.env)
  .then(() => true, (e) => { context?.warn?.('ticket email failed', e.message); return false; });

/**
 * The buyer's confirmation (a receipt for board orders) to one address, with a blind copy to
 * the chapter inbox. The sender is a no-reply address, so replies go to the chapter inbox.
 */
async function sendBuyerEmail(d, order, catalog, prefix, to, context) {
  const { env } = d;
  const inbox = env.CONTACT_INBOX || '';
  const replyTo = inbox || env.TICKETS_NOTIFY || '';
  const attach = isOffline(order);
  const copy = inbox && !same(inbox, to) ? { bcc: [{ address: inbox }] } : {};
  return mail(d, {
    recipients: { to: [{ address: to }], ...copy },
    ...(replyTo ? { replyTo: [{ address: replyTo }] } : {}),
    content: confirmationEmail(order, catalog, prefix, env.PUBLIC_ORIGIN, replyTo, { attached: attach }),
    ...(attach ? { attachments: [{ name: receiptFileName(order, prefix), contentType: 'application/pdf', contentInBase64: receiptPdf(order, catalog, prefix, { origin: env.PUBLIC_ORIGIN, contact: inbox }).toString('base64') }] } : {})
  }, context);
}

/** Keeps a short record of receipt emails on the order, shown on the board page. */
function logReceipt(order, to, now) {
  order.receipts = [...(order.receipts ?? []), { to, at: new Date(now).toISOString() }].slice(-20);
}

// GET /api/tickets/order?id=...  The thank-you page. The order id is the secret.
export function orderStatusHandler(o = {}) {
  const d = deps(o);
  return async (req) => {
    const id = new URL(req.url).searchParams.get('id') || '';
    if (!/^[A-Za-z0-9_-]{16}$/.test(id) || !d.env.TICKETS_STORAGE_CONNECTION && !o.store) return reply(404, { error: 'Order not found.' });
    const order = await value(d.store).getOrder(id);
    if (!order) return reply(404, { error: 'Order not found.' });
    const prefix = ticketPrefix(value(d.catalog).date);
    return reply(200, {
      id: order.id, status: order.status, name: order.buyer.name,
      lines: order.lines.map(({ name, qty, totalCents }) => ({ name, qty, totalCents })),
      totalCents: order.totalCents, seats: order.seats,
      tickets: ticketsFor(order, prefix).map(({ number, guest, table }) => ({ number, guest, table }))
    });
  };
}

// Board access: a GitHub token sent in the X-GitHub-Token header (Static Web Apps
// replaces the Authorization header before it reaches the managed API). Two kinds:
// - editors: the token Decap keeps after /admin sign-in, with push access to the website repo;
// - ticket helpers: anyone whose GitHub username, or a verified email on their GitHub
//   account, is in the banquet entry's ticketHelpers list. They sign in on the ticket page
//   itself with a user:email token and need no repo access.
// Returns { ok, login, editor }. Results are cached for 10 minutes; the helper list itself is
// checked on every request, so a removal takes effect with the next deploy.
const adminCache = new Map();
const gh = (request, path, token) => request(`https://api.github.com${path}`, {
  headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'wft-tickets' },
  signal: AbortSignal.timeout(8000)
});
export async function boardAccess(req, env, request = fetch, now = Date.now(), helpers = new Set()) {
  const token = (req.headers.get('x-github-token') || '').trim();
  if (!token || token.length > 500) return { ok: false };
  const key = createHash('sha256').update(token).digest('hex');
  let hit = adminCache.get(key);
  if (!hit || hit.expires <= now) {
    const repo = env.TICKETS_ADMIN_REPO || 'mkrouse/walleyes-for-tomorrow';
    let editor = false, login = '', emails = [];
    try {
      const res = await gh(request, `/repos/${repo}`, token);
      editor = res.ok && (await res.json()).permissions?.push === true;
    } catch { editor = false; }
    if (!editor) {
      try {
        const res = await gh(request, '/user', token);
        login = res.ok ? String((await res.json()).login || '') : '';
      } catch { login = ''; }
      if (login) {
        try {
          const res = await gh(request, '/user/emails?per_page=100', token);
          const list = res.ok ? await res.json() : [];
          emails = Array.isArray(list) ? list.filter((e) => e?.verified === true && e.email).map((e) => String(e.email).toLowerCase()) : [];
        } catch { emails = []; }
      }
    }
    hit = { editor, login, emails, expires: now + 10 * 60000 };
    adminCache.set(key, hit);
  }
  const helper = Boolean(hit.login) && (helpers.has(hit.login.toLowerCase()) || hit.emails.some((e) => helpers.has(e)));
  return { ok: hit.editor || helper, editor: hit.editor, login: hit.login };
}
export async function isAdmin(req, env, request = fetch, now = Date.now(), helpers) {
  return (await boardAccess(req, env, request, now, helpers)).ok;
}

const SIGN_IN = 'Sign in with GitHub on this page first.';
function denied(access) {
  if (access.login) return reply(403, { error: `The GitHub account ${access.login} isn't on the ticket page list yet. Ask the banquet chair to add your GitHub username or the email address on your GitHub account.`, login: access.login });
  return reply(401, { error: SIGN_IN });
}

// GET /api/tickets/roster  (board only)  JSON, or ?format=csv
export function rosterHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    if (!d.env.TICKETS_STORAGE_CONNECTION && !o.store) return reply(503, { error: 'Ticket storage is not set up yet.' });
    const catalog = value(d.catalog);
    const access = await boardAccess(req, d.env, d.request, d.now(), catalog.helpers);
    if (!access.ok) return denied(access);
    const store = value(d.store);
    const prefix = ticketPrefix(catalog.date);
    const [listed, { doc }] = await Promise.all([store.listOrders(), store.getInventory()]);
    const expiredNow = await sweepStale(d, store, listed, doc, d.now(), context);
    const orders = listed.map((x) => (expiredNow.has(x.id) ? { ...x, status: 'expired' } : x));
    if (new URL(req.url).searchParams.get('format') === 'csv') {
      return {
        status: 200,
        body: rosterCsv(orders, prefix),
        headers: { ...headers, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="banquet-roster-${new Date(d.now()).toISOString().slice(0, 10)}.csv"` }
      };
    }
    const shown = orders.filter((x) => x.status !== 'cancelled' && x.status !== 'expired').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return reply(200, {
      access: { editor: access.editor, ...(access.login ? { login: access.login } : {}) },
      summary: summary(orders, doc, catalog.capacity, d.now()),
      orders: shown.map((x) => ({ ...x, tickets: ticketsFor(x, prefix) }))
    });
  };
}

// POST /api/tickets/manual (board only): record a mailed check, cash, in-person Square or
// complimentary order. It counts against the seat cap and gets ticket numbers right away.
// The chapter inbox always gets the order notice. With sendEmail: true the buyer also gets
// the confirmation email, with a blind copy to the chapter inbox.
export function manualOrderHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    const { env } = d;
    if (!env.TICKETS_STORAGE_CONNECTION && !o.store) return reply(503, { error: 'Ticket storage is not set up yet.' });
    if (!sameOrigin(req.headers.get('origin'), env.PUBLIC_ORIGIN)) return reply(403, { error: 'Request not allowed.' });
    const catalog = value(d.catalog);
    const access = await boardAccess(req, env, d.request, d.now(), catalog.helpers);
    if (!access.ok) return denied(access);
    const now = d.now();
    let body, order, sendEmail;
    try {
      body = await readJson(req);
      const source = MANUAL_SOURCES.includes(body.source) ? body.source : null;
      if (!source) throw new Error('Choose how it was paid.');
      const b = body.buyer ?? {};
      const buyer = {
        name: line(b.name, 'Name', 100, true),
        company: line(b.company, 'Company', 120),
        email: b.email ? emailAddress(b.email) : '',
        phone: line(b.phone, 'Phone', 40),
        address: line(b.address, 'Address', 200)
      };
      sendEmail = body.sendEmail === true;
      if (sendEmail && !buyer.email) throw new Error("Add the buyer's email to send a confirmation, or untick the email box.");
      const checkNumber = source === 'check' ? line(body.checkNumber, 'Check number', 30) : '';
      const receivedOn = source === 'comp' ? '' : receivedDay(body.receivedOn, now);
      const priced = priceOrder(catalog, body.items, new Date(0)); // board can record past-deadline add-ons
      if (source === 'comp') priced.lines.forEach((l) => { l.totalCents = 0; });
      order = {
        id: newOrderId(), status: 'pending', source, createdAt: new Date(now).toISOString(),
        buyer, guests: parseGuests(paragraph(body.guests, 'Guest names', 3000)), notes: paragraph(body.notes, 'Notes', 1000),
        lines: priced.lines, seats: priced.seats, totalCents: source === 'comp' ? 0 : priced.totalCents,
        ...(checkNumber ? { checkNumber } : {}),
        ...(receivedOn ? { receivedOn } : {})
      };
    } catch (error) {
      return reply(400, { error: error instanceof SyntaxError ? 'Send the order form.' : error.message });
    }
    const store = value(d.store);
    try {
      const { expired } = await holdSeats(store, { orderId: order.id, seats: order.seats, capacity: catalog.capacity, now });
      await store.putOrder(order);
      await closeExpired(d, store, expired, context);
      const { order: paid, newlyPaid } = await confirmPaid(store, order.id, { capacity: catalog.capacity, now });
      const emailed = newlyPaid ? await notify(d, paid, catalog, ticketPrefix(catalog.date), context, { buyer: sendEmail }) : false;
      if (emailed) {
        logReceipt(paid, paid.buyer.email, d.now());
        await store.putOrder(paid).catch((e) => context?.warn?.('receipt log failed', e.message));
      }
      return reply(200, { emailed, order: { ...paid, tickets: ticketsFor(paid, ticketPrefix(catalog.date)) } });
    } catch (error) {
      if (error instanceof SoldOut) return reply(409, { error: error.message });
      context?.error?.('manual order failed', error.message);
      return reply(500, { error: 'Could not save the order. Please try again.' });
    }
  };
}

/** The day a board order's payment came in: YYYY-MM-DD, today in Green Bay if left blank. */
function receivedDay(raw, now) {
  const today = chicagoDate(new Date(now));
  if (raw == null || raw === '') return today;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T12:00:00Z`))) throw new Error('Enter the date the payment was received.');
  if (raw > today) throw new Error("The date received can't be in the future.");
  if (raw < '2025-01-01') throw new Error('Check the date received; it looks too old.');
  return raw;
}

// GET  /api/tickets/receipt?id=...           (board only) the PDF receipt for a paid order
// POST /api/tickets/receipt { id, email }     (board only) emails the receipt, PDF attached,
//      with a blind copy to the chapter inbox. If the order had no email, this one is saved.
export function receiptHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    const { env } = d;
    if (!env.TICKETS_STORAGE_CONNECTION && !o.store) return reply(503, { error: 'Ticket storage is not set up yet.' });
    const post = req.method === 'POST';
    if (post && !sameOrigin(req.headers.get('origin'), env.PUBLIC_ORIGIN)) return reply(403, { error: 'Request not allowed.' });
    const catalog = value(d.catalog);
    const access = await boardAccess(req, env, d.request, d.now(), catalog.helpers);
    if (!access.ok) return denied(access);

    let id, to = '';
    try {
      if (post) {
        const body = await readJson(req, 2048);
        id = String(body.id ?? '');
        to = emailAddress(body.email);
      } else {
        id = new URL(req.url).searchParams.get('id') || '';
      }
    } catch (error) {
      return reply(400, { error: error instanceof SyntaxError ? 'Send the receipt form.' : error.message });
    }
    if (!/^[A-Za-z0-9_-]{16}$/.test(id)) return reply(404, { error: 'Order not found.' });
    const store = value(d.store);
    const order = await store.getOrder(id);
    if (!order) return reply(404, { error: 'Order not found.' });
    if (order.status !== 'paid') return reply(409, { error: order.status === 'refunded' ? 'This order was refunded, so there is no receipt to give.' : 'This order is not paid yet, so there is no receipt yet.' });
    const prefix = ticketPrefix(catalog.date);

    if (!post) {
      return {
        status: 200,
        body: receiptPdf(order, catalog, prefix, { origin: env.PUBLIC_ORIGIN, contact: env.CONTACT_INBOX || '' }),
        headers: { ...headers, 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${receiptFileName(order, prefix)}"` }
      };
    }

    if (!mailReady(env)) return reply(503, { error: 'Email is not set up, so the receipt could not be sent. Download the PDF receipt instead.' });
    const sent = await sendBuyerEmail(d, order, catalog, prefix, to, context);
    if (!sent) return reply(502, { error: 'The receipt email did not go out. Try again, or download the PDF receipt and send it yourself.' });
    if (!order.buyer.email) order.buyer.email = to;
    logReceipt(order, to, d.now());
    await store.putOrder(order).catch((e) => context?.warn?.('receipt log failed', e.message));
    return reply(200, { emailed: true, to, receipts: order.receipts, email: order.buyer.email });
  };
}

// POST /api/tickets/cancel { id, reason }  (board only) cancels a check, cash, in-person or
// comp order recorded on the board page: frees its seats and takes it off the totals, the
// check-in list and the envelope list. Ticket numbers are not reused. The chapter inbox gets
// a note. The buyer is not emailed. Online orders are refunded in Square instead.
export function cancelOrderHandler(o = {}) {
  const d = deps(o);
  return async (req, context) => {
    const { env } = d;
    if (!env.TICKETS_STORAGE_CONNECTION && !o.store) return reply(503, { error: 'Ticket storage is not set up yet.' });
    if (!sameOrigin(req.headers.get('origin'), env.PUBLIC_ORIGIN)) return reply(403, { error: 'Request not allowed.' });
    const catalog = value(d.catalog);
    const access = await boardAccess(req, env, d.request, d.now(), catalog.helpers);
    if (!access.ok) return denied(access);
    let id, reason;
    try {
      const body = await readJson(req, 4096);
      id = String(body.id ?? '');
      reason = line(body.reason, 'Reason', 200);
    } catch (error) {
      return reply(400, { error: error instanceof SyntaxError ? 'Send the cancel form.' : error.message });
    }
    if (!/^[A-Za-z0-9_-]{16}$/.test(id)) return reply(404, { error: 'Order not found.' });
    const store = value(d.store);
    const found = await store.getOrder(id);
    if (!found) return reply(404, { error: 'Order not found.' });
    if (!MANUAL_SOURCES.includes(found.source)) return reply(409, { error: 'Online orders are cancelled by refunding them in Square. The seats free up once the refund goes through.' });
    if (found.status !== 'paid') return reply(409, { error: `This order is already ${found.status}.` });
    const { order } = await cancelBoardOrder(store, id, { now: d.now(), by: access.login || (access.editor ? 'site editor' : ''), reason });
    if (mailReady(env) && env.CONTACT_INBOX) await mail(d, { recipients: { to: [{ address: env.CONTACT_INBOX }] }, content: cancelNotice(order, ticketPrefix(catalog.date)) }, context);
    return reply(200, { cancelled: true, order: { id: order.id, status: order.status, cancelledAt: order.cancelledAt } });
  };
}
