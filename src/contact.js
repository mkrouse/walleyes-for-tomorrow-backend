import { EmailClient } from '@azure/communication-email';
import { FORM_TYPES, submission, emailBody, sameOrigin } from './validation.js';

const reply = (status, body) => ({
  status,
  jsonBody: body,
  headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
});

export function configured(env = process.env) {
  return Boolean(env.PUBLIC_ORIGIN && env.TURNSTILE_SECRET_KEY && env.ACS_CONNECTION_STRING && env.MAIL_SENDER && env.CONTACT_INBOX);
}

export async function verifyTurnstile(token, action, env = process.env, request = fetch) {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const response = await request('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token }),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json();
  return result.success === true && result.action === action && result.hostname === new URL(env.PUBLIC_ORIGIN).hostname;
}

let client;
export async function sendWithAcs(message, env = process.env) {
  client ??= new EmailClient(env.ACS_CONNECTION_STRING);
  const poller = await client.beginSend(message);
  const result = await poller.pollUntilDone();
  if (result.status !== 'Succeeded') throw new Error(`Email send ${result.status}`);
}

async function readJson(req) {
  if (!(req.headers.get('content-type') || '').startsWith('application/json')) throw new Error('Send JSON.');
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 8192) throw new Error('Message too large.');
  return JSON.parse(raw);
}

// POST /api/contact  { type: "contact" | "volunteer", name, email, phone?, interests?, message, token }
// Verifies Turnstile, then emails the chapter inbox with Reply-To set to the visitor. Stores nothing.
export function contactHandler({ env = process.env, send = sendWithAcs, request = fetch } = {}) {
  return async (req, context) => {
    if (!configured(env)) return reply(503, { error: 'The form is not open yet. Please email the chapter directly.' });
    if (!sameOrigin(req.headers.get('origin'), env.PUBLIC_ORIGIN)) return reply(403, { error: 'Request not allowed.' });

    let body, form;
    try { body = await readJson(req); form = submission(body); }
    catch (error) { return reply(400, { error: error instanceof SyntaxError ? 'Send the form fields.' : error.message }); }

    try {
      if (!await verifyTurnstile(body.token, form.type, env, request)) return reply(400, { error: 'Please complete the verification again.' });
    } catch {
      return reply(502, { error: 'Verification is unavailable right now. Please try again shortly.' });
    }

    try {
      await send({
        senderAddress: env.MAIL_SENDER,
        recipients: { to: [{ address: env.CONTACT_INBOX }] },
        replyTo: [{ address: form.email, displayName: form.name }],
        content: { subject: `${FORM_TYPES[form.type].subject}: ${form.name}`, plainText: emailBody(form) }
      }, env);
    } catch (error) {
      context?.error?.('contact email failed', error?.message);
      return reply(502, { error: 'Your message could not be sent. Please try again or email the chapter directly.' });
    }
    return reply(200, { message: form.type === 'volunteer' ? 'Thanks for volunteering! Someone from the chapter will be in touch.' : 'Thanks! Your message was sent to the chapter.' });
  };
}

// GET /api/contact-config: what the browser needs to render the form.
export function configHandler(env = process.env) {
  return async () => reply(200, { enabled: configured(env), siteKey: configured(env) ? env.TURNSTILE_SITE_KEY || null : null });
}
