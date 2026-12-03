import { randomBytes, timingSafeEqual } from 'node:crypto';

// GitHub OAuth handshake for Decap CMS ("external OAuth client").
// Decap opens a popup at /api/auth; GitHub redirects back to /api/callback,
// which hands the token to the /admin window with postMessage.

const STATE_COOKIE = 'decap_oauth_state';
const SCOPES = new Set(['repo', 'public_repo']);

function configured(env) {
  return Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET && env.PUBLIC_ORIGIN);
}

// Azure Functions v4 drops Set-Cookie passed in `headers`; cookies must go in `cookies`.
const stateCookie = (value, maxAge) => ({
  name: STATE_COOKIE, value, path: '/api/callback', maxAge, httpOnly: true, secure: true, sameSite: 'Lax'
});

function html(status, body, cookies = []) {
  return {
    status,
    body,
    cookies,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'"
    }
  };
}

function cookie(req, name) {
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

function sameSecret(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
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
    const scope = SCOPES.has(url.searchParams.get('scope')) ? url.searchParams.get('scope') : 'repo';
    const state = randomBytes(24).toString('base64url');
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      redirect_uri: new URL('/api/callback', env.PUBLIC_ORIGIN).href,
      scope,
      state
    }).toString();
    return {
      status: 302,
      headers: { Location: authorize.href, 'Cache-Control': 'no-store' },
      cookies: [stateCookie(state, 600)]
    };
  };
}

export function callbackHandler(env = process.env, request = fetch) {
  return async (req) => {
    if (!configured(env)) return html(503, '<p>Editor sign-in is not configured yet.</p>');
    const origin = new URL(env.PUBLIC_ORIGIN).origin;
    const clear = [stateCookie('', 0)];
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    if (!code || !sameSecret(url.searchParams.get('state'), cookie(req, STATE_COOKIE))) {
      return html(400, resultPage('error', { message: 'Sign-in expired. Close this window and try again.' }, origin), clear);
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
      return html(200, resultPage('success', { token: data.access_token, provider: 'github' }, origin), clear);
    } catch {
      return html(502, resultPage('error', { message: 'GitHub sign-in failed. Close this window and try again.' }, origin), clear);
    }
  };
}
