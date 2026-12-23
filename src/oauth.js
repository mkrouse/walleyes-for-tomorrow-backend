import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// GitHub OAuth handshake for Decap CMS ("external OAuth client").
// Decap opens a popup at /api/auth; GitHub redirects back to /api/callback,
// which hands the token to the /admin window with postMessage.
//
// The OAuth `state` is signed and time-limited instead of kept in a cookie: the
// Static Web Apps proxy does not pass Set-Cookie from managed functions through.

const STATE_TTL_MS = 10 * 60 * 1000;
const SCOPES = new Set(['repo', 'public_repo']);
// The ticket page signs board helpers in with read-only access to their email addresses
// (user:email), so the API can match them by username or by a verified email.
const TICKETS_SCOPE = 'tickets';
const TICKETS_GITHUB_SCOPE = 'user:email';

function configured(env) {
  return Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET && env.PUBLIC_ORIGIN);
}

const sign = (data, secret) => createHmac('sha256', secret).update(data).digest('base64url');

export function makeState(env, now = Date.now()) {
  const data = `${now + STATE_TTL_MS}.${randomBytes(16).toString('base64url')}`;
  return `${data}.${sign(data, env.GITHUB_OAUTH_CLIENT_SECRET)}`;
}

export function validState(state, env, now = Date.now()) {
  if (typeof state !== 'string' || state.length > 200) return false;
  const i = state.lastIndexOf('.');
  if (i < 0) return false;
  const data = state.slice(0, i);
  const expected = Buffer.from(sign(data, env.GITHUB_OAUTH_CLIENT_SECRET));
  const given = Buffer.from(state.slice(i + 1));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  const expires = Number(data.split('.')[0]);
  return Number.isFinite(expires) && now <= expires;
}

function html(status, body) {
  return {
    status,
    body,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'"
    }
  };
}

// The page posts exactly one message to the opener, and only to PUBLIC_ORIGIN.
export function resultPage(status, payload, origin) {
  const message = `authorization:github:${status}:${JSON.stringify(payload)}`;
  return `<!doctype html><meta charset="utf-8"><title>Signing in…</title><p>Signing in…</p>
<script>
(function () {
  var origin = ${JSON.stringify(origin)};
  var message = ${JSON.stringify(message).replace(/</g, '\\u003c')};
  function receive(e) {
    if (e.origin !== origin) return;
    window.removeEventListener('message', receive);
    window.opener.postMessage(message, origin);
    setTimeout(function () { window.close(); }, 250);
  }
  if (!window.opener) { document.body.textContent = 'Open the editor at ' + origin + '/admin to sign in.'; return; }
  window.addEventListener('message', receive);
  window.opener.postMessage('authorizing:github', origin);
})();
</script>`;
}

export function authHandler(env = process.env) {
  return async (req) => {
    if (!configured(env)) return html(503, '<p>Editor sign-in is not configured yet.</p>');
    const url = new URL(req.url);
    const asked = url.searchParams.get('scope');
    const scope = asked === TICKETS_SCOPE ? TICKETS_GITHUB_SCOPE : SCOPES.has(asked) ? asked : 'repo';
    const state = makeState(env);
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      redirect_uri: new URL('/api/callback', env.PUBLIC_ORIGIN).href,
      scope,
      state
    }).toString();
    return {
      status: 302,
      headers: { Location: authorize.href, 'Cache-Control': 'no-store' }
    };
  };
}

export function callbackHandler(env = process.env, request = fetch) {
  return async (req) => {
    if (!configured(env)) return html(503, '<p>Editor sign-in is not configured yet.</p>');
    const origin = new URL(env.PUBLIC_ORIGIN).origin;
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    if (!code || !validState(url.searchParams.get('state'), env)) {
      return html(400, resultPage('error', { message: 'Sign-in expired. Close this window and try again.' }, origin));
    }
    try {
      const response = await request('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: env.GITHUB_OAUTH_CLIENT_ID,
          client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
          code,
          redirect_uri: new URL('/api/callback', env.PUBLIC_ORIGIN).href
        }),
        signal: AbortSignal.timeout(8000)
      });
      const data = await response.json();
      if (!data.access_token) throw new Error(data.error || 'no token');
      return html(200, resultPage('success', { token: data.access_token, provider: 'github' }, origin));
    } catch {
      return html(502, resultPage('error', { message: 'GitHub sign-in failed. Close this window and try again.' }, origin));
    }
  };
}
