import { createHash, randomBytes } from 'node:crypto';
import { link, readFile, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createModelsService } from './server.mjs';
import { createCodexDevice } from './codex-device.mjs';

const opaque = /^[A-Za-z0-9_-]{43}$/;
const opaqueValue = value => typeof value === 'string' && opaque.test(value);
const newToken = () => randomBytes(32).toString('base64url');
const sha = value => createHash('sha256').update(value).digest('base64url');
const authPrefix = '/api/auth/stack/local';
const browserCookie = (req, name) => {
  const prefix = '__Host-models_' + name + '=';
  const matches = (req.headers.cookie ?? '').split(';').map(item => item.trim()).filter(item => item.startsWith(prefix));
  const value = matches.length === 1 && matches[0].slice(prefix.length);
  return opaqueValue(value) ? value : undefined;
};
const setCookie = (name, value, ttl) => `__Host-models_${name}=${value}; Path=/; Max-Age=${ttl}; HttpOnly; Secure; SameSite=Lax`;
const htmlEscape = value => value.replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

export function createWebUISessions({ publicOrigin, issuer, ownerFile, fetcher = fetch, now = Date.now, onGrant, onRevoke }) {
  for (const value of [publicOrigin, issuer]) {
    if (!value?.startsWith('https://') || new URL(value).origin !== value) throw new Error('Use exact HTTPS origins for the browser and StackHub.');
  }
  const map = new Map();
  const attempts = new Map();
  async function ownsInstallation(subject) {
    const other = ownerFile + '.' + newToken();
    try {
      return await readFile(ownerFile, 'utf8') === subject;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await writeFile(other, subject, { mode: 0o600, flag: 'wx' });
    try {
      await link(other, ownerFile);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await unlink(other);
    }
    return await readFile(ownerFile, 'utf8') === subject;
  }
  async function remote(path, body) {
    const response = await fetcher(issuer + authPrefix + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('StackHub sign-in request failed.');
    return response.json();
  }
  function read(req, kind, records) {
    const cookie = browserCookie(req, kind);
    const value = cookie && records.get(sha(cookie));
    return value && value.expires > now() ? value : undefined;
  }
  function session(req) { return read(req, 'session', map); }
  function browserGrant(req) {
    const proof = session(req)?.grant;
    return proof && 'Bearer ' + proof;
  }
  const auth = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body = '', headers = {}) => res.writeHead(status, headers).end(body);
    const redirect = (location, cookies) => send(303, '', { Location: location, ...(cookies && { 'Set-Cookie': cookies }) });
    try {
      const url = new URL(req.url, publicOrigin);
      if (url.origin !== publicOrigin) return send(400);
      if (req.method === 'GET' && url.pathname === '/_models/check') {
        const account = session(req);
        if (!account) return redirect('/login');
        return send(204, '', { 'X-StackHub-WebUI-User': account.subject + '@stackhub.local' });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/auths/signout') {
        if (req.headers.origin !== publicOrigin) return send(403);
        const account = session(req);
        const cookie = browserCookie(req, 'session');
        if (cookie) map.delete(sha(cookie));
        if (account?.grant) onRevoke?.(account.grant);
        if (account?.grant) await remote('/models-revoke', { modelSession: account.grant }).catch(() => {});
        return send(200, '{"status":true,"redirect_url":"/login"}', {
          'Content-Type': 'application/json',
          'Set-Cookie': [setCookie('session', '', 0), 'token=; Path=/; Max-Age=0; Secure; HttpOnly'],
        });
      }
      if (req.method !== 'GET' || url.pathname !== '/login') return send(404);
      if (session(req)) return redirect('/');
      for (const records of [map, attempts]) {
        for (const [id, value] of records) if (value.expires <= now()) records.delete(id);
      }
      const ticket = url.searchParams.get('ticket');
      if (ticket !== null || url.searchParams.has('state') || url.searchParams.has('error')) {
        const attempt = read(req, 'attempt', attempts);
        if (!attempt || !opaqueValue(ticket) || url.searchParams.get('state') !== attempt.state ||
            url.searchParams.getAll('ticket').length !== 1 || url.searchParams.getAll('state').length !== 1 ||
            url.searchParams.has('error')) return send(401, 'Sign-in did not complete. Open /login to retry.');
        attempts.delete(sha(browserCookie(req, 'attempt')));
        const result = await remote('/redeem', { ticket, state: attempt.state, verifier: attempt.verifier, models: true });
        if (result.identity?.issuer !== issuer || result.localOrigin !== publicOrigin ||
            !/^user_[a-f0-9]{64}$/.test(result.identity?.subject ?? '') ||
            !/^stack_models_[A-Za-z0-9_-]{43}$/.test(result.modelSession ?? '')) {
          return send(403, 'This stack is not authorized for StackHub My Models.');
        }
        if (!await ownsInstallation(result.identity.subject)) {
          await remote('/models-revoke', { modelSession: result.modelSession }).catch(() => {});
          return send(403, 'This Open WebUI installation belongs to a different StackHub account.');
        }
        if (map.size >= 4096) return send(429);
        const local = newToken();
        map.set(sha(local), { subject: result.identity.subject, grant: result.modelSession, expires: now() + 28_800_000 });
        onGrant?.(result.modelSession);
        return redirect('/', [setCookie('session', local, 28_800), setCookie('attempt', '', 0)]);
      }
      if (attempts.size >= 128) return send(429);
      const state = newToken();
      const verifier = newToken();
      const id = newToken();
      attempts.set(sha(id), { state, verifier, expires: now() + 600_000 });
      const { attempt } = await remote('/attempts', { state, challenge: sha(verifier) });
      if (!opaqueValue(attempt)) throw new Error('Unexpected sign-in attempt');
      const nonce = newToken();
      return send(200, `<!doctype html><meta charset="utf-8"><title>StackHub sign-in</title><form method="post" action="${htmlEscape(issuer + authPrefix + '/start')}"><input type="hidden" name="attempt" value="${attempt}"><noscript><button>Sign in with StackHub</button></noscript></form><script nonce="${nonce}">document.forms[0].submit()</script>`, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-${nonce}'; form-action 'self' ${issuer}`,
        'Referrer-Policy': 'origin',
        'Set-Cookie': setCookie('attempt', id, 600),
      });
    } catch {
      return send(503, 'StackHub sign-in is unavailable.');
    }
  });
  return { auth, browserGrant };
}

export function serveWebUIModels(env) {
  const bind = env.BIND_ADDRESS || '0.0.0.0';
  const chatgpt = env.MODELS_CODEX_DEVICE === '1' ? createCodexDevice({
    issuer: env.MODELS_STACKHUB_ORIGIN, directory: '/owner/chatgpt',
  }) : undefined;
  const { auth, browserGrant } = createWebUISessions({
    publicOrigin: env.MODELS_PUBLIC_ORIGIN, issuer: env.MODELS_STACKHUB_ORIGIN,
    ownerFile: '/owner/subject', onGrant: chatgpt?.attach, onRevoke: chatgpt?.detach,
  });
  auth.listen(8788, bind);
  createModelsService({ stackHubOrigin: env.MODELS_STACKHUB_ORIGIN, stackHubGateway: env.MODELS_STACKHUB_GATEWAY === '1',
    browserGrant, chatgpt, ollama: true, allowOllamaPull: true })
    .listen(8789, bind);
}
