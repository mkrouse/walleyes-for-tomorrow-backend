import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authHandler, callbackHandler, resultPage, makeState, validState } from '../src/oauth.js';

const env = { GITHUB_OAUTH_CLIENT_ID: 'client-id', GITHUB_OAUTH_CLIENT_SECRET: 'test-secret', PUBLIC_ORIGIN: 'https://chapter.example' };
const get = (path) => new Request(`https://chapter.example${path}`);
const ok = () => encodeURIComponent(makeState(env));

test('auth is closed until configured', async () => {
  assert.equal((await authHandler({})(get('/api/auth'))).status, 503);
});

test('auth redirects to GitHub with a signed state and fixed callback', async () => {
  const res = await authHandler(env)(get('/api/auth?provider=github&scope=repo'));
  assert.equal(res.status, 302);
  const location = new URL(res.headers.Location);
  assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(location.searchParams.get('redirect_uri'), 'https://chapter.example/api/callback');
  assert.equal(location.searchParams.get('scope'), 'repo');
  assert.equal(validState(location.searchParams.get('state'), env), true);
});

test('the ticket page asks GitHub only to read email addresses', async () => {
  const res = await authHandler(env)(get('/api/auth?scope=tickets'));
  const location = new URL(res.headers.Location);
  assert.equal(location.searchParams.get('scope'), 'user:email');
  assert.equal(validState(location.searchParams.get('state'), env), true);
});

test('auth ignores unexpected scopes', async () => {
  const res = await authHandler(env)(get('/api/auth?scope=admin:org'));
  assert.equal(new URL(res.headers.Location).searchParams.get('scope'), 'repo');
});

test('callback rejects a missing or mismatched state without calling GitHub', async () => {
  let called = false;
  const request = async () => { called = true; };
  assert.equal((await callbackHandler(env, request)(get('/api/callback?code=c'))).status, 400);
  assert.equal((await callbackHandler(env, request)(get('/api/callback?code=c&state=abc'))).status, 400);
  const forged = makeState({ GITHUB_OAUTH_CLIENT_SECRET: 'other-secret' });
  assert.equal((await callbackHandler(env, request)(get(`/api/callback?code=c&state=${encodeURIComponent(forged)}`))).status, 400);
  const expired = makeState(env, Date.now() - 11 * 60 * 1000);
  assert.equal((await callbackHandler(env, request)(get(`/api/callback?code=c&state=${encodeURIComponent(expired)}`))).status, 400);
  assert.equal(called, false);
});

test('callback exchanges the code and posts the token only to PUBLIC_ORIGIN', async () => {
  let sent;
  const request = async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return { json: async () => ({ access_token: 'gho_test' }) }; };
  const res = await callbackHandler(env, request)(get(`/api/callback?code=c0de&state=${ok()}`));
  assert.equal(res.status, 200);
  assert.equal(sent.url, 'https://github.com/login/oauth/access_token');
  assert.equal(sent.body.code, 'c0de');
  assert.match(res.body, /authorization:github:success:/);
  assert.match(res.body, /gho_test/);
  assert.match(res.body, /var origin = "https:\/\/chapter.example"/);
  assert.doesNotMatch(res.body, /postMessage\(message, '\*'\)/);
});

test('callback reports GitHub errors to the editor', async () => {
  const request = async () => ({ json: async () => ({ error: 'bad_verification_code' }) });
  const res = await callbackHandler(env, request)(get(`/api/callback?code=c&state=${ok()}`));
  assert.equal(res.status, 502);
  assert.match(res.body, /authorization:github:error:/);
});

test('result page escapes script-breaking content', () => {
  assert.doesNotMatch(resultPage('error', { message: '</script><script>alert(1)</script>' }, 'https://chapter.example'), /<\/script><script>alert/);
});
