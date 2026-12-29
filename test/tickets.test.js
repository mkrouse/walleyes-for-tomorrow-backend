import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { buildCatalog, priceOrder, salesOpen, addFeeCoverage, feeCoverageCents } from '../src/tickets/catalog.js';
import { memoryStore } from '../src/tickets/store.js';
import { holdSeats, confirmPaid, markRefunded, ticketsFor, rosterCsv, SoldOut, ticketPrefix } from '../src/tickets/orders.js';
import { validSignature } from '../src/tickets/square.js';
import { availabilityHandler, checkoutHandler, webhookHandler, orderStatusHandler, rosterHandler, manualOrderHandler, receiptHandler, cancelOrderHandler } from '../src/tickets/handlers.js';
import { receiptPdf, receivedDate } from '../src/tickets/receipt.js';

const banquet = {
  title: '2027 Annual Fundraising Banquet', date: '2027-03-04', venue: 'The Swan Club', ticketStatus: 'On sale',
  seatCapacity: 350, orderDeadline: '2027-02-19',
  packages: [
    { id: 'gold', name: 'Gold Sponsor', price: 2000, seats: 8 },
    { id: 'bronze', name: 'Bronze Sponsor', price: 500, seats: 2 },
    { id: 'individual', name: 'Individual Banquet Ticket', price: 75, seats: 1 },
    { id: 'gun-board', name: 'Gun Board Pre-Purchase Package', price: 100, seats: 0, availableUntil: '2027-02-19' }
  ]
};
const catalog = buildCatalog(banquet);
const NOW = Date.parse('2027-01-10T18:00:00Z');
const env = {
  PUBLIC_ORIGIN: 'https://chapter.example', TICKETS_STORAGE_CONNECTION: 'x', SQUARE_ACCESS_TOKEN: 't', SQUARE_LOCATION_ID: 'L1',
  TURNSTILE_SECRET_KEY: 's', SQUARE_WEBHOOK_SIGNATURE_KEY: 'whkey', ACS_CONNECTION_STRING: 'a', MAIL_SENDER: 'no@x.example', CONTACT_INBOX: 'board@chapter.example'
};
const turnstileOk = async (url) => {
  if (String(url).includes('turnstile')) return { json: async () => ({ success: true, action: 'tickets', hostname: 'chapter.example' }) };
  if (String(url).includes('api.github.com')) return { ok: true, json: async () => ({ permissions: { push: true } }) };
  throw new Error('unexpected fetch ' + url);
};
function fakeSquare() {
  const links = [], deleted = [], orders = new Map();
  return {
    links, deleted, orders,
    async createPaymentLink(order) { const id = `link${links.length}`; links.push({ id, order }); orders.set(`sq-${order.id}`, { reference_id: order.id }); return { id, url: `https://square.link/u/${id}`, squareOrderId: `sq-${order.id}` }; },
    async deletePaymentLink(id) { deleted.push(id); },
    async getOrder(id) { return orders.get(id); },
    async getPayment(id) { return { order_id: id.replace('pay-', ''), refunded_money: { amount: 50000 } }; }
  };
}
const checkoutReq = (body, origin = env.PUBLIC_ORIGIN) => new Request('https://chapter.example/api/tickets/checkout', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body)
});
const buyer = { name: 'Pat Angler', email: 'pat@example.org', phone: '920-555-0100', company: 'Pat Bait Co' };

test('prices come from the catalog and seats add up', () => {
  const p = priceOrder(catalog, { gold: 1, individual: 2, 'gun-board': 3 }, new Date(NOW));
  assert.equal(p.seats, 10);
  assert.equal(p.totalCents, 200000 + 15000 + 30000);
  assert.throws(() => priceOrder(catalog, {}), /at least one/);
  assert.throws(() => priceOrder(catalog, { nope: 1 }), /no longer offered/);
  assert.throws(() => priceOrder(catalog, { individual: 1.5 }), /between/);
});

test('sales close after the order deadline (end of day in Green Bay)', () => {
  assert.equal(salesOpen(catalog, new Date('2027-02-20T05:59:00Z')), true); // 11:59 PM Feb 19 CST
  assert.equal(salesOpen(catalog, new Date('2027-02-20T06:01:00Z')), false);
  assert.equal(salesOpen(buildCatalog({ ...banquet, ticketStatus: 'Coming soon' }), new Date(NOW)), false);
  assert.throws(() => priceOrder(catalog, { 'gun-board': 1 }, new Date('2027-02-21T00:00:00Z')), /no longer available/);
});

test('never sells more than the seat cap, even with simultaneous orders', async () => {
  const store = memoryStore();
  const results = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => holdSeats(store, { orderId: `o${i}`, seats: 8, capacity: 350, now: NOW })));
  const held = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(held, 43); // 43 x 8 = 344; a 44th table would need 352
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof SoldOut || /Too many/.test(r.reason.message)));
  await assert.rejects(holdSeats(store, { orderId: 'big', seats: 8, capacity: 350, now: NOW }), /Only 6 seats/);
  await holdSeats(store, { orderId: 'last', seats: 6, capacity: 350, now: NOW });
  await assert.rejects(holdSeats(store, { orderId: 'one', seats: 1, capacity: 350, now: NOW }), /sold out/);
});

test('expired holds give their seats back', async () => {
  const store = memoryStore();
  await holdSeats(store, { orderId: 'a', seats: 350, capacity: 350, now: NOW, linkId: 'L-a' });
  const { expired } = await holdSeats(store, { orderId: 'b', seats: 2, capacity: 350, now: NOW + 46 * 60000 });
  assert.deepEqual(Object.keys(expired), ['a']);
});

test('payment assigns one ticket number per seat, once', async () => {
  const store = memoryStore();
  const order = { id: 'ord1', status: 'pending', buyer, guests: ['Pat Angler', 'Sam Angler'], lines: priceOrder(catalog, { bronze: 1, individual: 1, 'gun-board': 2 }, new Date(NOW)).lines, seats: 3, totalCents: 77500 };
  await store.putOrder(order);
  await holdSeats(store, { orderId: 'ord1', seats: 3, capacity: 350, now: NOW });
  const first = await confirmPaid(store, 'ord1', { capacity: 350, now: NOW });
  const again = await confirmPaid(store, 'ord1', { capacity: 350, now: NOW });
  assert.equal(first.newlyPaid, true);
  assert.equal(again.newlyPaid, false);
  assert.equal(store.inventory.seatsSold, 3);
  assert.equal(store.inventory.nextTicket, 4);
  const tickets = ticketsFor(first.order, ticketPrefix('2027-03-04'));
  assert.deepEqual(tickets.map((t) => [t.number, t.guest]), [['WFT27-001', 'Pat Angler'], ['WFT27-002', 'Sam Angler'], ['WFT27-003', 'Guest of Pat Bait Co']]);
  const csv = rosterCsv([first.order], 'WFT27');
  assert.match(csv, /WFT27-003,Guest of Pat Bait Co,Individual Banquet Ticket/);
  assert.match(csv, /,,Gun Board Pre-Purchase Package x2,/);
});

test('a full refund frees seats but never reuses numbers', async () => {
  const store = memoryStore();
  await store.putOrder({ id: 'r1', status: 'pending', buyer, lines: priceOrder(catalog, { gold: 1 }).lines, seats: 8, totalCents: 200000 });
  await confirmPaid(store, 'r1', { capacity: 350 });
  await markRefunded(store, 'r1', { refundedCents: 100000 });
  assert.equal(store.inventory.seatsSold, 8);
  await markRefunded(store, 'r1', { refundedCents: 200000 });
  assert.equal(store.inventory.seatsSold, 0);
  assert.equal(store.inventory.nextTicket, 9);
});

test('CSV cells cannot start a spreadsheet formula', () => {
  const o = { id: 'x', status: 'paid', source: 'online', firstTicket: 1, paidAt: 'now', buyer: { ...buyer, name: '=HYPERLINK("x")' }, lines: [{ name: 'Individual', qty: 1, seats: 1, totalCents: 7500 }], totalCents: 7500 };
  assert.match(rosterCsv([o], 'WFT27'), /"'=HYPERLINK\(""x""\)"/);
});

test('webhook signatures are checked against the exact URL', () => {
  const body = '{"a":1}', url = 'https://chapter.example/api/square-webhook';
  const sig = createHmac('sha256', 'k').update(url + body).digest('base64');
  assert.equal(validSignature(body, sig, { key: 'k', url }), true);
  assert.equal(validSignature(body, sig, { key: 'k', url: url + '/' }), false);
  assert.equal(validSignature(body + ' ', sig, { key: 'k', url }), false);
});

test('checkout -> Square -> webhook -> numbered tickets and emails', async () => {
  const store = memoryStore(), square = fakeSquare(), sent = [];
  const opts = { env, catalog, store, square, request: turnstileOk, send: async (m) => sent.push(m), now: () => NOW };

  const avail = await availabilityHandler(opts)(new Request('https://chapter.example/api/tickets/availability'));
  assert.equal(avail.jsonBody.open, true);
  assert.equal(avail.jsonBody.seatsLeft, 350);

  const res = await checkoutHandler(opts)(checkoutReq({ items: { gold: 1, 'gun-board': 2 }, buyer, guests: 'A\nB\nC', token: 'tok' }));
  assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
  assert.match(res.jsonBody.url, /^https:\/\/square\.link/);
  assert.equal(square.links[0].order.totalCents, 220000);
  assert.equal((await availabilityHandler(opts)(new Request('https://x/'))).jsonBody.seatsLeft, 342);

  const orderId = res.jsonBody.order;
  const event = JSON.stringify({ type: 'payment.updated', data: { object: { payment: { id: 'p1', status: 'COMPLETED', order_id: `sq-${orderId}`, amount_money: { amount: 220000 } } } } });
  const sign = (b) => createHmac('sha256', env.SQUARE_WEBHOOK_SIGNATURE_KEY).update('https://chapter.example/api/square-webhook' + b).digest('base64');
  const hook = (b, sig = sign(b)) => webhookHandler(opts)(new Request('https://chapter.example/api/square-webhook', { method: 'POST', headers: { 'x-square-hmacsha256-signature': sig }, body: b }));

  assert.equal((await hook(event, 'forged')).status, 401);
  assert.equal((await hook(event)).status, 200);
  assert.equal((await hook(event)).status, 200); // Square retries are harmless
  assert.equal(sent.length, 2);
  assert.match(sent[0].content.subject, /WFT27-001 to WFT27-008/);
  assert.equal(sent[0].recipients.to[0].address, 'pat@example.org');
  assert.equal(sent[1].recipients.to[0].address, 'board@chapter.example');
  assert.deepEqual(sent[0].replyTo, [{ address: 'board@chapter.example' }]);
  assert.match(sent[0].content.plainText, /reply to this email, or write to board@chapter\.example/);
  assert.deepEqual(sent[0].recipients.bcc, [{ address: 'board@chapter.example' }]); // news@ keeps a copy
  assert.deepEqual(sent[1].recipients.to, [{ address: 'board@chapter.example' }]);

  const status = await orderStatusHandler(opts)(new Request(`https://chapter.example/api/tickets/order?id=${orderId}`));
  assert.equal(status.jsonBody.status, 'paid');
  assert.equal(status.jsonBody.tickets.length, 8);
  assert.equal(status.jsonBody.tickets[3].guest, 'Guest of Pat Bait Co');
  assert.equal(status.jsonBody.email, undefined);

  // A donation through the same Square account is ignored.
  square.orders.set('donation', {});
  const donation = JSON.stringify({ type: 'payment.updated', data: { object: { payment: { id: 'p2', status: 'COMPLETED', order_id: 'donation' } } } });
  assert.equal((await hook(donation)).status, 200);

  const roster = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster?format=csv', { headers: { 'X-GitHub-Token': 'gh' } }));
  assert.equal(roster.status, 200);
  assert.equal(roster.body.trim().split('\r\n').length, 1 + 8 + 1);
});

test('checkout refuses other origins, bad input and sold-out orders', async () => {
  const store = memoryStore();
  const opts = { env, catalog: buildCatalog({ ...banquet, seatCapacity: 4 }), store, square: fakeSquare(), request: turnstileOk, now: () => NOW };
  assert.equal((await checkoutHandler(opts)(checkoutReq({ items: { individual: 1 }, buyer }, 'https://evil.example'))).status, 403);
  assert.equal((await checkoutHandler(opts)(checkoutReq({ items: { individual: 1 }, buyer: { ...buyer, phone: '' } }))).status, 400);
  const full = await checkoutHandler(opts)(checkoutReq({ items: { gold: 1 }, buyer, token: 't' }));
  assert.equal(full.status, 409);
  assert.match(full.jsonBody.error, /Only 4 seats/);
});

test('roster and manual orders need board GitHub access', async () => {
  const deny = async () => ({ ok: true, json: async () => ({ permissions: { push: false } }) });
  const opts = { env, catalog, store: memoryStore(), request: deny, now: () => NOW };
  const res = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'nope' } }));
  assert.equal(res.status, 401);

  const store = memoryStore();
  const ok = { env, catalog, store, request: turnstileOk, now: () => NOW, send: async () => {} };
  const req = new Request('https://chapter.example/api/tickets/manual', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' }, body: JSON.stringify({ source: 'comp', buyer: { name: 'Guest Speaker' }, items: { individual: 2 } }) });
  const made = await manualOrderHandler(ok)(req);
  assert.equal(made.status, 200, JSON.stringify(made.jsonBody));
  assert.equal(made.jsonBody.order.totalCents, 0);
  assert.equal(made.jsonBody.order.tickets.length, 2);
  assert.equal(store.inventory.seatsSold, 2);
});

test('a mailed check is recorded as sold and the buyer gets a check confirmation', async () => {
  const store = memoryStore();
  const sent = [];
  const ok = { env, catalog, store, request: turnstileOk, now: () => NOW, send: async (m) => { sent.push(m); } };
  const post = (body) => manualOrderHandler(ok)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' }, body: JSON.stringify(body)
  }));

  const noEmail = await post({ source: 'check', checkNumber: '1042', sendEmail: true, buyer: { name: 'Lee Reed' }, items: { individual: 2 } });
  assert.equal(noEmail.status, 400);
  assert.match(noEmail.jsonBody.error, /buyer's email/);
  assert.equal(store.inventory.seatsSold, 0);

  const made = await post({ source: 'check', checkNumber: '1042', sendEmail: true, buyer: { name: 'Lee Reed', email: 'lee@example.org', address: '1 Main St, De Pere, WI' }, items: { individual: 2 } });
  assert.equal(made.status, 200, JSON.stringify(made.jsonBody));
  assert.equal(made.jsonBody.emailed, true);
  assert.equal(made.jsonBody.order.checkNumber, '1042');
  assert.equal(made.jsonBody.order.totalCents, 15000);
  assert.equal(made.jsonBody.order.tickets.length, 2);
  assert.equal(store.inventory.seatsSold, 2);

  assert.equal(sent.length, 2);
  const toBuyer = sent[0];
  assert.equal(toBuyer.recipients.to[0].address, 'lee@example.org');
  assert.deepEqual(toBuyer.replyTo, [{ address: 'board@chapter.example' }]);
  assert.deepEqual(toBuyer.recipients.bcc, [{ address: 'board@chapter.example' }]);
  assert.match(toBuyer.content.plainText, /We received your check/);
  assert.match(toBuyer.content.plainText, /Paid by check #1042: \$150/);
  assert.match(toBuyer.content.plainText, /held at the front door under Lee Reed/);
  assert.doesNotMatch(toBuyer.content.plainText, /Square/);
  assert.match(sent[1].content.plainText, /Paid by: check #1042/);

  const quiet = await post({ source: 'cash', buyer: { name: 'Walk Up' }, items: { individual: 1 } });
  assert.equal(quiet.jsonBody.emailed, false);
  assert.equal(sent.length, 3); // no buyer email, but the chapter inbox still gets the notice
  assert.deepEqual(sent[2].recipients.to, [{ address: 'board@chapter.example' }]);
  assert.match(sent[2].content.plainText, /Paid by: cash/);
  assert.equal(sent[2].replyTo, undefined);

  const csv = rosterCsv(await store.listOrders(), ticketPrefix(catalog.date));
  assert.match(csv, /check #1042/);
});

test('sandbox mode takes test orders before the banquet is On sale', async () => {
  const comingSoon = buildCatalog({ ...banquet, ticketStatus: 'Coming soon' });
  const live = await availabilityHandler({ env, catalog: comingSoon, store: memoryStore(), now: () => NOW })(new Request('https://x/'));
  assert.equal(live.jsonBody.open, false);
  const test = await availabilityHandler({ env: { ...env, SQUARE_ENVIRONMENT: 'sandbox' }, catalog: comingSoon, store: memoryStore(), now: () => NOW })(new Request('https://x/'));
  assert.equal(test.jsonBody.open, true);
  assert.equal(test.jsonBody.sandbox, true);
});

test('TICKETS_NOTIFY adds a recipient to the chapter notice without dropping the chapter inbox', async () => {
  const store = memoryStore();
  const sent = [];
  const notifyEnv = { ...env, TICKETS_NOTIFY: 'Treasurer@Chapter.example' };
  const ok = { env: notifyEnv, catalog, store, request: turnstileOk, now: () => NOW, send: async (m) => { sent.push(m); } };
  const res = await manualOrderHandler(ok)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' },
    body: JSON.stringify({ source: 'comp', sendEmail: true, buyer: { name: 'Guest', email: 'guest@example.org' }, items: { individual: 1 } })
  }));
  assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].recipients.bcc, [{ address: 'board@chapter.example' }]);
  assert.deepEqual(sent[1].recipients.to, [{ address: 'board@chapter.example' }, { address: 'Treasurer@Chapter.example' }]);
});

test('fee coverage donation: 4% of the ticket subtotal, its own seatless line, off unless set', () => {
  const withFee = buildCatalog({ ...banquet, feeCoveragePercent: 4 });
  const priced = addFeeCoverage(withFee, priceOrder(withFee, { individual: 3 }));
  assert.equal(feeCoverageCents(withFee, 22500), 900);
  assert.equal(priced.totalCents, 23400);
  assert.equal(priced.seats, 3);
  assert.deepEqual(priced.lines.at(-1), { id: 'fee-coverage', name: 'Card fee coverage (donation)', qty: 1, priceCents: 900, seats: 0, totalCents: 900 });
  assert.equal(feeCoverageCents(withFee, 7500), 300);
  assert.equal(feeCoverageCents(withFee, 1999), 80); // rounded to the nearest cent
  assert.equal(addFeeCoverage(catalog, priceOrder(catalog, { individual: 1 })).totalCents, 7500); // no setting, no fee
  assert.equal(buildCatalog({ ...banquet, feeCoveragePercent: 50 }).feeCoveragePercent, 0);
  assert.throws(() => buildCatalog({ ...banquet, packages: [{ id: 'fee-coverage', name: 'x', price: 1, seats: 0 }] }), /Bad package id/);
  assert.throws(() => priceOrder(withFee, { 'fee-coverage': 1 }), /no longer offered/);
});

test('checkout with coverFees charges the donation through Square and reports it separately', async () => {
  const withFee = buildCatalog({ ...banquet, feeCoveragePercent: 4 });
  const store = memoryStore(), square = fakeSquare(), sent = [];
  const opts = { env, catalog: withFee, store, square, request: turnstileOk, send: async (m) => sent.push(m), now: () => NOW };
  const avail = await availabilityHandler(opts)(new Request('https://chapter.example/api/tickets/availability'));
  assert.equal(avail.jsonBody.feeCoveragePercent, 4);

  const plain = await checkoutHandler(opts)(checkoutReq({ items: { individual: 1 }, buyer, token: 'tok' }));
  assert.equal(square.links[0].order.totalCents, 7500);
  const res = await checkoutHandler(opts)(checkoutReq({ items: { bronze: 1, 'gun-board': 1 }, coverFees: true, buyer, token: 'tok' }));
  assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
  assert.equal(square.links[1].order.totalCents, 62400); // $600 + 4%
  assert.equal(square.links[1].order.lines.at(-1).priceCents, 2400);
  assert.equal(square.links[1].order.seats, 2);
  assert.ok(plain.status === 200);

  const id = res.jsonBody.order;
  const body = JSON.stringify({ type: 'payment.updated', data: { object: { payment: { id: 'p9', status: 'COMPLETED', order_id: `sq-${id}`, amount_money: { amount: 62400 } } } } });
  const sig = createHmac('sha256', env.SQUARE_WEBHOOK_SIGNATURE_KEY).update('https://chapter.example/api/square-webhook' + body).digest('base64');
  assert.equal((await webhookHandler(opts)(new Request('https://chapter.example/api/square-webhook', { method: 'POST', headers: { 'x-square-hmacsha256-signature': sig }, body }))).status, 200);
  const order = await store.getOrder(id);
  assert.equal(order.status, 'paid');
  assert.equal(order.amountMismatch, undefined);
  assert.match(sent[0].content.plainText, /1 x Card fee coverage \(donation\)  \$24/);
  assert.match(sent[0].content.plainText, /covering the card processing fees/);
  assert.match(sent[0].content.plainText, /raffle packages are ready/);

  const roster = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'board' } }));
  assert.equal(roster.jsonBody.summary.feeCoverageCents, 2400);
  assert.equal(roster.jsonBody.summary.revenueCents, 62400);
  assert.equal(roster.jsonBody.summary.byPackage['Card fee coverage (donation)'], undefined);
});

test('board access reads the X-GitHub-Token header, not Authorization', async () => {
  const store = memoryStore();
  const seen = [];
  const request = async (url, init) => { seen.push(init?.headers?.Authorization); return { ok: true, json: async () => ({ permissions: { push: true } }) }; };
  const opts = { env, catalog, store, request, now: () => NOW };
  const viaAuth = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { Authorization: 'Bearer swa-replaced' } }));
  assert.equal(viaAuth.status, 401);
  assert.equal(seen.length, 0);
  const none = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster'));
  assert.equal(none.status, 401);
  const ok = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'gho_board' } }));
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, ['Bearer gho_board']);
});

test('online Gun Board orders need a seat, but the board can still record Gun Board only', async () => {
  const store = memoryStore();
  const opts = { env, catalog, store, square: fakeSquare(), request: turnstileOk, now: () => NOW, send: async () => {} };
  const alone = await checkoutHandler(opts)(checkoutReq({ items: { 'gun-board': 2 }, buyer, token: 'tok' }));
  assert.equal(alone.status, 400);
  assert.match(alone.jsonBody.error, /require a banquet ticket in the same order/);
  assert.match(alone.jsonBody.error, /Contact Tom Kraft at krafty1714@gmail\.com/);
  assert.equal((await store.listOrders()).length, 0);

  const withSeat = await checkoutHandler(opts)(checkoutReq({ items: { individual: 1, 'gun-board': 2 }, buyer, token: 'tok' }));
  assert.equal(withSeat.status, 200, JSON.stringify(withSeat.jsonBody));

  const board = await manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' },
    body: JSON.stringify({ source: 'cash', buyer: { name: 'Raffle Only' }, items: { 'gun-board': 1 } })
  }));
  assert.equal(board.status, 200, JSON.stringify(board.jsonBody));
  assert.equal(board.jsonBody.order.seats, 0);
});

test('Gun Board packages allow up to 999 per order; every other package stays at 20', async () => {
  const opts = { env, catalog, store: memoryStore(), square: fakeSquare(), request: turnstileOk, now: () => NOW, send: async () => {} };
  const many = await checkoutHandler(opts)(checkoutReq({ items: { individual: 1, 'gun-board': 25 }, buyer, token: 'tok' }));
  assert.equal(many.status, 200, JSON.stringify(many.jsonBody));

  const tooMany = await checkoutHandler(opts)(checkoutReq({ items: { individual: 21 }, buyer, token: 'tok' }));
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.jsonBody.error, /between 0 and 20 of Individual Banquet Ticket/);

  const typo = await checkoutHandler(opts)(checkoutReq({ items: { individual: 1, 'gun-board': 1000 }, buyer, token: 'tok' }));
  assert.equal(typo.status, 400);
  assert.match(typo.jsonBody.error, /between 0 and 999 of Gun Board/);

  const board = await manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' },
    body: JSON.stringify({ source: 'check', checkNumber: '2001', buyer: { name: 'Raffle Fan' }, items: { 'gun-board': 150 } })
  }));
  assert.equal(board.status, 200, JSON.stringify(board.jsonBody));
  assert.equal(board.jsonBody.order.seats, 0);
  assert.equal(board.jsonBody.order.totalCents, 150 * 10000);
});

test('ticket helpers on the banquet list get the ticket page without repo access', async () => {
  const helperCatalog = buildCatalog({ ...banquet, ticketHelpers: ['@Board-Helper', ' second ', 'bad name!', ''] });
  assert.deepEqual([...helperCatalog.helpers], ['board-helper', 'second']);
  const calls = [];
  // Helper tokens have no scopes: the private repo answers 404, /user gives the username.
  const request = async (url, init) => {
    const token = init.headers.Authorization;
    calls.push(`${token} ${new URL(url).pathname}`);
    if (url.endsWith('/user')) {
      if (token === 'Bearer helper-token') return { ok: true, json: async () => ({ login: 'Board-Helper' }) };
      if (token === 'Bearer stranger-token') return { ok: true, json: async () => ({ login: 'someone-else' }) };
      return { ok: false, json: async () => ({}) };
    }
    if (token === 'Bearer editor-token') return { ok: true, json: async () => ({ permissions: { push: true } }) };
    return { ok: false, json: async () => ({ message: 'Not Found' }) };
  };
  const store = memoryStore();
  const opts = { env, catalog: helperCatalog, store, request, now: () => NOW, send: async () => {} };
  const roster = (token) => rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': token } }));
  const manual = (token) => manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': token },
    body: JSON.stringify({ source: 'cash', buyer: { name: 'Door Sale' }, items: { individual: 2 } })
  }));

  const helper = await roster('helper-token');
  assert.equal(helper.status, 200);
  assert.deepEqual(helper.jsonBody.access, { editor: false, login: 'Board-Helper' });
  const saved = await manual('helper-token');
  assert.equal(saved.status, 200, JSON.stringify(saved.jsonBody));
  assert.equal(saved.jsonBody.order.seats, 2);

  const editor = await roster('editor-token');
  assert.equal(editor.status, 200);
  assert.equal(editor.jsonBody.access.editor, true);

  const stranger = await roster('stranger-token');
  assert.equal(stranger.status, 403);
  assert.match(stranger.jsonBody.error, /someone-else isn't on the ticket page list/);
  assert.equal((await manual('stranger-token')).status, 403);
  assert.equal((await store.listOrders()).length, 1);

  // A helper taken off the list loses access on the next request, cache or not.
  const removed = { ...opts, catalog: buildCatalog({ ...banquet, ticketHelpers: ['second'] }) };
  const after = await rosterHandler(removed)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'helper-token' } }));
  assert.equal(after.status, 403);
  assert.equal(calls.filter((c) => c.startsWith('Bearer helper-token')).length, 3); // repo + /user + /user/emails, cached after
});

test('ticket helpers can be listed by email, matched only against verified GitHub emails', async () => {
  const listed = buildCatalog({ ...banquet, ticketHelpers: ['Tom.Helper@Example.org', 'brad@example.net', 'not an email@'] });
  assert.deepEqual([...listed.helpers], ['tom.helper@example.org', 'brad@example.net']);
  const accounts = {
    'Bearer tom': { login: 'tomk', emails: [{ email: 'tom.helper@example.org', verified: true }] },
    'Bearer unverified': { login: 'brad-b', emails: [{ email: 'brad@example.net', verified: false }] },
    'Bearer noscope': { login: 'someone', emails: null }
  };
  const request = async (url, init) => {
    const a = accounts[init.headers.Authorization];
    const path = new URL(url).pathname;
    if (path === '/user') return { ok: true, json: async () => ({ login: a.login }) };
    if (path === '/user/emails') return a.emails ? { ok: true, json: async () => a.emails } : { ok: false, json: async () => ({ message: 'Not Found' }) };
    return { ok: false, json: async () => ({ message: 'Not Found' }) };
  };
  const opts = { env, catalog: listed, store: memoryStore(), request, now: () => NOW };
  const roster = (token) => rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': token } }));
  const tom = await roster('tom');
  assert.equal(tom.status, 200);
  assert.deepEqual(tom.jsonBody.access, { editor: false, login: 'tomk' });
  assert.equal((await roster('unverified')).status, 403);
  const noscope = await roster('noscope');
  assert.equal(noscope.status, 403);
  assert.match(noscope.jsonBody.error, /username or the email address on your GitHub account/);
});

test('unfinished online checkouts expire off the board page and their Square links close', async () => {
  const store = memoryStore(), square = fakeSquare();
  let now = NOW;
  const opts = { env, catalog, store, square, request: turnstileOk, send: async () => {}, now: () => now };
  const started = await checkoutHandler(opts)(checkoutReq({ items: { individual: 2 }, buyer, token: 't' }));
  assert.equal(started.status, 200);
  const roster = () => rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'board' } }));

  // While the hold lasts it shows as being paid, and nothing is closed.
  let r = await roster();
  assert.equal(r.jsonBody.orders.length, 1);
  assert.equal(r.jsonBody.summary.seatsHeld, 2);
  assert.deepEqual(square.deleted, []);

  // A board order after the hold ran out used to drop the hold and leave the order pending.
  now = NOW + 46 * 60000;
  const board = await manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' },
    body: JSON.stringify({ source: 'check', checkNumber: '1001', buyer: { name: 'Pat Angler', email: 'pat@example.org' }, items: { individual: 2 } })
  }));
  assert.equal(board.status, 200);
  assert.deepEqual(square.deleted, ['link0']);
  assert.equal((await store.getOrder(started.jsonBody.order)).status, 'expired');

  r = await roster();
  assert.deepEqual(r.jsonBody.orders.map((o) => [o.source, o.status]), [['check', 'paid']]);
  assert.equal(r.jsonBody.summary.seatsSold, 2);
  assert.equal(r.jsonBody.summary.seatsHeld, 0);
});

test('the board roster sweeps orphaned pending checkouts, but never a paid one', async () => {
  const store = memoryStore(), square = fakeSquare();
  const at = (min) => new Date(NOW + min * 60000).toISOString();
  // Orphan: pending, no hold left in the inventory (it was dropped earlier).
  await store.putOrder({ id: 'orphan', status: 'pending', source: 'online', createdAt: at(-120), paymentLinkId: 'L-orphan', buyer, lines: priceOrder(catalog, { individual: 1 }).lines, seats: 1, totalCents: 7500 });
  // Fresh: still inside its hold.
  await store.putOrder({ id: 'fresh', status: 'pending', source: 'online', createdAt: at(-10), paymentLinkId: 'L-fresh', buyer, lines: priceOrder(catalog, { individual: 1 }).lines, seats: 1, totalCents: 7500 });
  await holdSeats(store, { orderId: 'fresh', seats: 1, capacity: 350, now: NOW - 10 * 60000 });
  // Paid by Square at the last moment: inventory already assigned, order row not yet updated.
  await store.putOrder({ id: 'racing', status: 'pending', source: 'online', createdAt: at(-120), paymentLinkId: 'L-racing', buyer, lines: priceOrder(catalog, { individual: 1 }).lines, seats: 1, totalCents: 7500 });
  const { doc, etag } = await store.getInventory();
  doc.assigned.racing = 1; doc.nextTicket = 2; doc.seatsSold = 1;
  await store.putInventory(doc, etag);

  const opts = { env, catalog, store, square, request: turnstileOk, now: () => NOW };
  const r = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'board' } }));
  assert.deepEqual(square.deleted, ['L-orphan']);
  assert.equal((await store.getOrder('orphan')).status, 'expired');
  assert.equal((await store.getOrder('racing')).status, 'pending');
  assert.deepEqual(r.jsonBody.orders.map((o) => o.id).sort(), ['fresh', 'racing']);
});

test('board check orders get a receipt email with the PDF attached and the date received', async () => {
  const store = memoryStore();
  const sent = [];
  const feeCatalog = buildCatalog({ ...banquet, feeCoveragePercent: 4 });
  const ok = { env, catalog: feeCatalog, store, request: turnstileOk, now: () => NOW, send: async (m) => { sent.push(m); } };
  const post = (body) => manualOrderHandler(ok)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' }, body: JSON.stringify(body)
  }));
  assert.match((await post({ source: 'check', receivedOn: '2027-01-11', buyer: { name: 'Lee Reed' }, items: { individual: 1 } })).jsonBody.error, /future/);
  assert.match((await post({ source: 'check', receivedOn: 'Jan 5', buyer: { name: 'Lee Reed' }, items: { individual: 1 } })).jsonBody.error, /date the payment/);

  const made = await post({ source: 'check', checkNumber: '1042', receivedOn: '2027-01-08', sendEmail: true, buyer: { name: 'Lee Reed', email: 'lee@example.org' }, items: { individual: 2 } });
  assert.equal(made.status, 200, JSON.stringify(made.jsonBody));
  assert.equal(made.jsonBody.order.receivedOn, '2027-01-08');
  const toBuyer = sent[0];
  assert.match(toBuyer.content.subject, /^Your banquet receipt: WFT27-001 to WFT27-002/);
  assert.match(toBuyer.content.plainText, /Received: January 8, 2027/);
  assert.match(toBuyer.content.plainText, /4% card processing fee does not apply to payments by check/);
  assert.match(toBuyer.content.plainText, /PDF receipt is attached/);
  assert.equal(toBuyer.attachments.length, 1);
  assert.equal(toBuyer.attachments[0].contentType, 'application/pdf');
  assert.match(toBuyer.attachments[0].name, /^banquet-receipt-WFT27-001-Lee-Reed\.pdf$/);
  assert.equal(Buffer.from(toBuyer.attachments[0].contentInBase64, 'base64').subarray(0, 5).toString(), '%PDF-');
  assert.equal(sent[1].attachments, undefined); // the chapter notice stays plain
  const saved = await store.getOrder(made.jsonBody.order.id);
  assert.equal(saved.receipts.length, 1);
  assert.equal(saved.receipts[0].to, 'lee@example.org');

  // Left blank, the date received is today in Green Bay.
  const cash = await post({ source: 'cash', buyer: { name: 'Walk Up' }, items: { individual: 1 } });
  assert.equal(cash.jsonBody.order.receivedOn, '2027-01-10');
  const comp = await post({ source: 'comp', buyer: { name: 'Speaker' }, items: { individual: 1 } });
  assert.equal(comp.jsonBody.order.receivedOn, undefined);
});

test('receipt PDF and resend: board only, paid orders only, saves a missing email', async () => {
  const store = memoryStore();
  const sent = [];
  const helperCatalog = buildCatalog({ ...banquet, ticketHelpers: ['tom.helper@example.org'] });
  const gh = async (url, init) => {
    const t = init.headers.Authorization;
    if (url.endsWith('/repos/mkrouse/walleyes-for-tomorrow')) return { ok: true, json: async () => ({ permissions: { push: t === 'Bearer board' } }) };
    if (url.endsWith('/user')) return t === 'Bearer helper' ? { ok: true, json: async () => ({ login: 'tomk' }) } : { ok: false, json: async () => ({}) };
    if (url.includes('/user/emails')) return { ok: true, json: async () => [{ email: 'Tom.Helper@example.org', verified: true }] };
    throw new Error('unexpected ' + url);
  };
  const opts = { env, catalog: helperCatalog, store, request: gh, now: () => NOW, send: async (m) => { sent.push(m); } };
  const made = await manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' },
    body: JSON.stringify({ source: 'check', checkNumber: '77', buyer: { name: 'No Email', company: 'Bait & Co' }, items: { individual: 1, 'gun-board': 2 } })
  }));
  const id = made.jsonBody.order.id;
  sent.length = 0;
  const get = (token, oid = id) => receiptHandler(opts)(new Request(`https://chapter.example/api/tickets/receipt?id=${oid}`, { headers: { 'X-GitHub-Token': token } }));
  const post = (token, body, origin = env.PUBLIC_ORIGIN) => receiptHandler(opts)(new Request('https://chapter.example/api/tickets/receipt', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-GitHub-Token': token }, body: JSON.stringify(body)
  }));

  assert.equal((await get('')).status, 401);
  const pdf = await get('helper'); // ticket helpers can print receipts too
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers['Content-Type'], 'application/pdf');
  assert.match(pdf.headers['Content-Disposition'], /banquet-receipt-WFT27-001-Bait-Co\.pdf/);
  const text = pdf.body.toString('latin1');
  assert.match(text, /^%PDF-1\.4/);
  assert.match(text, /\(RECEIPT\)/);
  assert.match(text, /\(Check #77\)/);
  assert.match(text, /\(Bait & Co\)/);
  assert.match(text, /\(WFT27-001\)/);
  assert.match(text, /\(\$275\)/);
  assert.doesNotMatch(text, /Freedom|Vandenberg/);
  assert.equal((await get('board', 'AAAAAAAAAAAAAAAA')).status, 404);

  assert.equal((await post('board', { id, email: 'buyer@example.org' }, 'https://evil.example')).status, 403);
  assert.equal((await post('board', { id, email: 'not an email' })).status, 400);
  const res = await post('helper', { id, email: 'buyer@example.org' });
  assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
  assert.equal(sent.length, 1); // receipt only, no second chapter notice
  assert.equal(sent[0].recipients.to[0].address, 'buyer@example.org');
  assert.deepEqual(sent[0].recipients.bcc, [{ address: 'board@chapter.example' }]);
  assert.match(sent[0].content.subject, /Your banquet receipt/);
  assert.equal(sent[0].attachments[0].contentType, 'application/pdf');
  const saved = await store.getOrder(id);
  assert.equal(saved.buyer.email, 'buyer@example.org');
  assert.equal(saved.receipts.length, 1);

  // A second address doesn't replace the saved one.
  await post('board', { id, email: 'other@example.org' });
  assert.equal((await store.getOrder(id)).buyer.email, 'buyer@example.org');
  assert.equal((await store.getOrder(id)).receipts.length, 2);

  // Unpaid orders have no receipt.
  await store.putOrder({ ...saved, id: 'PENDINGorder0001', status: 'pending' });
  assert.equal((await get('board', 'PENDINGorder0001')).status, 409);

  // Mail failing is reported, not hidden.
  const failing = { ...opts, send: async () => { throw new Error('down'); } };
  const bad = await receiptHandler(failing)(new Request('https://chapter.example/api/tickets/receipt', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' }, body: JSON.stringify({ id, email: 'buyer@example.org' })
  }));
  assert.equal(bad.status, 502);
});

test('receipt PDFs run onto more pages for big orders and use the recorded day as a fallback date', () => {
  const order = { id: 'Big0000000000001', status: 'paid', source: 'check', paidAt: '2027-01-11T03:00:00Z', firstTicket: 1, buyer: { name: 'Big Buyer', company: '' }, guests: [],
    lines: [{ id: 'gold', name: 'Gold Sponsor', qty: 5, priceCents: 200000, seats: 40, totalCents: 1000000 }], seats: 40, totalCents: 1000000 };
  assert.equal(receivedDate(order), '2027-01-10'); // 9 PM Jan 10 in Green Bay
  const text = receiptPdf(order, catalog, 'WFT27').toString('latin1');
  assert.match(text, /\/Count 2/);
  assert.match(text, /Page 2 of 2/);
  assert.match(text, /\(WFT27-040\)/);
});

test('board orders can be cancelled: seats freed, off the totals, numbers not reused; online orders refuse', async () => {
  const store = memoryStore();
  const sent = [];
  const opts = { env, catalog, store, request: turnstileOk, now: () => NOW, send: async (m) => { sent.push(m); } };
  const manual = (body) => manualOrderHandler(opts)(new Request('https://chapter.example/api/tickets/manual', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: env.PUBLIC_ORIGIN, 'X-GitHub-Token': 'board' }, body: JSON.stringify(body)
  }));
  const cancel = (body, token = 'board', origin = env.PUBLIC_ORIGIN) => cancelOrderHandler(opts)(new Request('https://chapter.example/api/tickets/cancel', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-GitHub-Token': token }, body: JSON.stringify(body)
  }));
  const test1 = await manual({ source: 'check', checkNumber: '1', buyer: { name: 'Test Order' }, items: { individual: 2, 'gun-board': 1 } });
  const keep = await manual({ source: 'cash', buyer: { name: 'Real Buyer' }, items: { individual: 1 } });
  assert.equal(store.inventory.seatsSold, 3);
  sent.length = 0;

  assert.equal((await cancel({ id: test1.jsonBody.order.id }, 'board', 'https://evil.example')).status, 403);
  const res = await cancel({ id: test1.jsonBody.order.id, reason: 'Test order' });
  assert.equal(res.status, 200, JSON.stringify(res.jsonBody));
  assert.equal(store.inventory.seatsSold, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].recipients.to, [{ address: 'board@chapter.example' }]);
  assert.match(sent[0].content.subject, /Banquet order cancelled: Test Order, 2 seats, \$250/);
  assert.match(sent[0].content.plainText, /WFT27-001 to WFT27-002/);
  assert.match(sent[0].content.plainText, /Reason: Test order/);
  assert.equal((await cancel({ id: test1.jsonBody.order.id })).status, 409); // only once

  const roster = await rosterHandler(opts)(new Request('https://chapter.example/api/tickets/roster', { headers: { 'X-GitHub-Token': 'board' } }));
  assert.deepEqual(roster.jsonBody.orders.map((x) => x.buyer.name), ['Real Buyer']);
  assert.equal(roster.jsonBody.summary.revenueCents, 7500);
  assert.equal(roster.jsonBody.summary.byPackage['Gun Board Pre-Purchase Package'], undefined);
  assert.doesNotMatch(rosterCsv(await store.listOrders(), 'WFT27'), /Test Order/);

  // The next order gets new numbers; the cancelled ones are not reused.
  const next = await manual({ source: 'cash', buyer: { name: 'Later Buyer' }, items: { individual: 1 } });
  assert.equal(next.jsonBody.order.tickets[0].number, 'WFT27-004');
  assert.equal(keep.jsonBody.order.tickets[0].number, 'WFT27-003');

  // Online orders are refunded in Square, not cancelled here.
  await store.putOrder({ ...(await store.getOrder(keep.jsonBody.order.id)), id: 'ONLINEorder00001', source: 'online' });
  assert.match((await cancel({ id: 'ONLINEorder00001' })).jsonBody.error, /refunding them in Square/);
  assert.equal((await cancel({ id: 'ONLINEorder00001' }, '')).status, 401);
});
