// The few Square API calls the ticket flow needs, over plain fetch.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SQUARE_VERSION = '2026-11-18';

const base = (env) => (env.SQUARE_ENVIRONMENT === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com');

export function squareClient(env = process.env, request = fetch) {
  async function call(method, path, body) {
    const res = await request(`${base(env)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
        'Square-Version': SQUARE_VERSION,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = json.errors?.map((e) => `${e.code}: ${e.detail}`).join('; ') || res.status;
      const error = new Error(`Square ${method} ${path} failed: ${detail}`);
      error.status = res.status;
      throw error;
    }
    return json;
  }

  return {
    /** Creates a hosted Square checkout page for one of our orders. */
    async createPaymentLink(order, { redirectUrl, supportEmail }) {
      const { payment_link } = await call('POST', '/v2/online-checkout/payment-links', {
        idempotency_key: order.id,
        description: `Banquet order ${order.id}`,
        order: {
          location_id: env.SQUARE_LOCATION_ID,
          reference_id: order.id,
          line_items: order.lines.map((l) => ({
            name: l.name,
            quantity: String(l.qty),
            base_price_money: { amount: l.priceCents, currency: 'USD' }
          }))
        },
        checkout_options: {
          redirect_url: redirectUrl,
          allow_tipping: false,
          ask_for_shipping_address: false,
          ...(supportEmail ? { merchant_support_email: supportEmail } : {})
        },
        pre_populated_data: { buyer_email: order.buyer.email },
        payment_note: `Banquet order ${order.id}`
      });
      return { id: payment_link.id, url: payment_link.url, squareOrderId: payment_link.order_id };
    },
    async deletePaymentLink(id) {
      try { await call('DELETE', `/v2/online-checkout/payment-links/${encodeURIComponent(id)}`); }
      catch (e) { if (e.status !== 404) throw e; }
    },
    async getOrder(id) {
      return (await call('GET', `/v2/orders/${encodeURIComponent(id)}`)).order;
    },
    async getPayment(id) {
      return (await call('GET', `/v2/payments/${encodeURIComponent(id)}`)).payment;
    }
  };
}

/**
 * Square signs each webhook: base64(HMAC-SHA256(signature key, notification URL + raw body)).
 * The URL must match the subscription's URL exactly.
 */
export function validSignature(rawBody, signature, { key, url }) {
  if (!key || !url || typeof signature !== 'string' || !signature) return false;
  const expected = Buffer.from(createHmac('sha256', key).update(url + rawBody).digest('base64'));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
