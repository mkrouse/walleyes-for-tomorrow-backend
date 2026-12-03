import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactHandler, configHandler } from '../src/contact.js';

const env = {
  PUBLIC_ORIGIN: 'https://chapter.example',
  TURNSTILE_SITE_KEY: 'site-key',
  TURNSTILE_SECRET_KEY: 'test-secret',
  ACS_CONNECTION_STRING: 'endpoint=https://test.example/;accesskey=not-a-real-key',
  MAIL_SENDER: 'DoNotReply@test.azurecomm.net',
  CONTACT_INBOX: 'inbox@chapter.example'
};
const form = { type: 'contact', name: 'Pat Angler', email: 'pat@example.org', message: 'Hello', token: 'tok' };
const request = (body = form, origin = env.PUBLIC_ORIGIN) => new Request('https://chapter.example/api/contact', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body)
});
const turnstile = (result) => async () => ({ json: async () => result });
const ok = { success: true, action: 'contact', hostname: 'chapter.example' };

test('closed until fully configured', async () => {
  const res = await contactHandler({ env: { ...env, CONTACT_INBOX: '' } })(request());
  assert.equal(res.status, 503);
});

test('rejects other origins before reading the body', async () => {
  const res = await contactHandler({ env })(request(form, 'https://evil.example'));
  assert.equal(res.status, 403);
});

test('rejects invalid input with a visitor-safe message', async () => {
  const res = await contactHandler({ env })(request({ ...form, email: 'bad' }));
  assert.equal(res.status, 400);
  assert.match(res.jsonBody.error, /valid email/);
});

test('rejects Turnstile results for another host or action', async () => {
  for (const result of [{ ...ok, hostname: 'evil.example' }, { ...ok, action: 'volunteer' }, { success: false }]) {
    let sent = false;
    const res = await contactHandler({ env, request: turnstile(result), send: async () => { sent = true; } })(request());
    assert.equal(res.status, 400);
    assert.equal(sent, false);
  }
});

test('sends one email to the inbox with reply-to set to the visitor', async () => {
  const messages = [];
  const res = await contactHandler({ env, request: turnstile(ok), send: async (m) => { messages.push(m); } })(request());
  assert.equal(res.status, 200);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].recipients.to, [{ address: env.CONTACT_INBOX }]);
  assert.deepEqual(messages[0].replyTo, [{ address: 'pat@example.org', displayName: 'Pat Angler' }]);
  assert.equal(messages[0].senderAddress, env.MAIL_SENDER);
  assert.match(messages[0].content.subject, /^Website contact message: Pat Angler$/);
});

test('volunteer form uses its own subject and Turnstile action', async () => {
  const messages = [];
  const res = await contactHandler({ env, request: turnstile({ ...ok, action: 'volunteer' }), send: async (m) => { messages.push(m); } })(
    request({ ...form, type: 'volunteer', message: '', interests: 'Workdays' }));
  assert.equal(res.status, 200);
  assert.match(messages[0].content.subject, /^Volunteer interest/);
});

test('email failure returns 502 without leaking details', async () => {
  const res = await contactHandler({ env, request: turnstile(ok), send: async () => { throw new Error('secret detail'); } })(request());
  assert.equal(res.status, 502);
  assert.doesNotMatch(JSON.stringify(res.jsonBody), /secret detail/);
});

test('config exposes the site key only when the form is open', async () => {
  assert.deepEqual((await configHandler(env)()).jsonBody, { enabled: true, siteKey: 'site-key' });
  assert.deepEqual((await configHandler({})()).jsonBody, { enabled: false, siteKey: null });
});
