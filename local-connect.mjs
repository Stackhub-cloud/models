import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createCodexDevice } from './codex-device.mjs';
import { ApiError, createModelsService } from './server.mjs';

const connect = '/models/connect';
const verification = 'https://auth.openai.com/codex/device';
const browserName = 'models_codex_browser';
const skipName = 'models_codex_skip';
const token = () => randomBytes(32).toString('base64url');
const opaque = /^[A-Za-z0-9_-]{43}$/;
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const escape = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const css = `:root{color-scheme:light dark;font:16px system-ui,sans-serif}
body{margin:0;padding:12vh 22px 24px;color:#191b21;background:#f6f7f9}
main{max-width:29rem;margin:auto;background:#fff;border:1px solid #dfe2e8;border-radius:8px;padding:1.5rem}
h1{font-size:1.5rem;margin:0 0 .55rem}p{line-height:1.5;margin:.5rem 0 1.15rem}
.actions,.device{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center}
.device{margin-bottom:1rem}.device code{font-size:1.15rem;font-weight:700;background:#edf1f6;padding:.55rem .7rem;border-radius:4px}
form{margin:0}button,a.action{font:inherit;display:inline-block;text-decoration:none;border:1px solid #bfc5d1;border-radius:6px;
padding:.55rem .85rem;color:inherit;background:transparent;cursor:pointer}button.primary,a.primary{background:#244bc4;color:#fff;border-color:#244bc4}
:focus-visible{outline:2px solid #5c7ef6;outline-offset:2px}.note{color:#555e6a;font-size:.875rem}
@media(prefers-color-scheme:dark){body{background:#15171b;color:#f2f3f5}main{background:#202329;border-color:#383f49}.note{color:#b8c0cc}
.device code{background:#303949}button,a.action{border-color:#626a76}button.primary,a.primary{border-color:#3159d0;background:#3159d0}}`;

export function createLocalConnect({ origin, chatgpt, owner }) {
  const site = new URL(origin);
  if (site.origin !== origin || (owner ? site.protocol !== 'https:' :
    site.protocol !== 'http:' || site.hostname !== '127.0.0.1' || !site.port)) {
    throw new Error('Use an exact HTTPS SSO origin or HTTP 127.0.0.1 with a port for standalone ChatGPT.');
  }
  const finish = owner ? '/login/complete' : '/';
  const protectedCookie = (name, value, age) => cookie(name, value, age) + (owner ? '; Secure' : '');
  let pendingBrowser;
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    const send = (status, body = '', headers = {}) => res.writeHead(status, headers).end(body);
    const redirect = (location, cookies) => send(303, '', { Location: location, ...(cookies && { 'Set-Cookie': cookies }) });
    const privateCheck = owner && req.method === 'GET' && ['/_models/local-ready', '/_models/local-ready?navigation=1'].includes(req.url);
    if ((!privateCheck && req.headers.host !== site.host) || !['GET', 'POST'].includes(req.method) ||
        (req.method === 'POST' && req.headers.origin !== origin)) return send(403);
    const readCookie = name => req.headers.cookie?.split(/;\s*/).find(item => item.startsWith(name + '='))?.slice(name.length + 1);
    const rawBrowser = readCookie(browserName);
    const browser = opaque.test(rawBrowser ?? '') ? rawBrowser : undefined;

    function page(status, note = '', httpStatus = 200) {
      const nonce = token();
      const pending = status.status === 'pending' && Boolean(status.userCode);
      const button = (action, label, primary = false) => `<form method="post" action="${connect}/${action}"><button${primary ? ' class="primary"' : ''}>${label}</button></form>`;
      const message = note || (status.status === 'failed' ? 'ChatGPT did not complete the connection. Try again.' : '');
      return send(httpStatus, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ChatGPT</title><style>${css}</style><main><h1>Connect ChatGPT</h1>
${status.connected ? '<p>ChatGPT is connected.</p>' : pending ? '<p>Enter this code on OpenAI to approve the connection.</p>' :
    status.status === 'busy' ? '<p>A connection is already in progress in another tab or browser.</p>' : '<p>Use your ChatGPT account with Open WebUI.</p>'}
${message ? `<p role="status" class="note">${escape(message)}</p>` : ''}
${pending ? `<div class="device"><code id="code">${escape(status.userCode)}</code><button type="button" id="copy">Copy code</button></div>` : ''}
<div class="actions">${status.connected ? `<a class="action primary" href="${finish}">Open WebUI</a>${button('disconnect', 'Disconnect')}` :
    pending ? `<a class="action primary" href="${verification}" target="_blank" rel="noopener noreferrer">Open ChatGPT</a>${button('cancel', 'Cancel')}` :
    `${status.status === 'busy' ? '' : button('start', 'Continue with ChatGPT', true)}${button('skip', 'Open WebUI without ChatGPT')}`}</div>
${pending ? `<p class="note" role="status">Waiting for approval</p><script nonce="${nonce}">
const copy = document.querySelector('#copy');
copy.onclick = () => navigator.clipboard.writeText(document.querySelector('#code').textContent).then(() => { copy.textContent = 'Copied'; }).catch(() => {});
async function check() {
  try {
    const response = await fetch('${connect}/status', { cache: 'no-store' });
    if (response.ok) {
      const state = await response.json();
      if (state.connected) return location.replace('${finish}');
      if (state.status !== 'pending' && state.status !== 'starting') return location.reload();
    }
  } catch {}
  setTimeout(check, 1600);
}
setTimeout(check, 1600);
</script><noscript><p><a href="${connect}">Check connection</a></p></noscript>` : ''}</main></html>`, {
        'Content-Type': 'text/html; charset=utf-8',
        // no-referrer makes a browser's form POST send Origin: null.
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      });
    }

    function view(state) {
      if (['pending', 'starting'].includes(state.status) && (!browser || browser !== pendingBrowser)) return { connected: false, status: 'busy' };
      return state;
    }

    try {
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return send(403);
      const path = url.pathname;
      const navigation = path === '/_models/local-ready' && url.search === '?navigation=1';
      if (owner) {
        const access = await owner(req, req.method === 'GET' && path === connect);
        if (access === 401 && (navigation || (req.method === 'GET' && path === connect))) return redirect('/login');
        if (access === 409 && navigation) return redirect(connect + '?handoff=1');
        if (access !== 204) return send(access);
      }
      if (req.method === 'GET') {
        if (path === '/_models/local-ready') {
          if (readCookie(skipName) === '1' || (await chatgpt.localStatus()).connected) return send(204);
          return owner && !navigation ? send(409) : redirect(owner ? connect + '?handoff=1' : connect);
        }
        if (path === connect) {
          const state = await chatgpt.localStatus();
          if (owner && url.search === '?handoff=1' && (state.connected || readCookie(skipName) === '1')) return redirect(finish);
          if (!browser) res.setHeader('Set-Cookie', protectedCookie(browserName, token(), 86400));
          return page(view(state));
        }
        if (path === connect + '/status') {
          const { connected, status } = view(await chatgpt.localStatus());
          return send(200, JSON.stringify({ connected, status }), { 'Content-Type': 'application/json' });
        }
      } else if (path === connect + '/skip') {
        return redirect(finish, [protectedCookie(skipName, '1', 30 * 86400)]);
      } else if (path.startsWith(connect + '/')) {
        const action = path.slice(connect.length + 1);
        if (!browser || !['start', 'cancel', 'disconnect'].includes(action)) return send(403);
        const state = await chatgpt.localStatus();
        if (['pending', 'starting'].includes(state.status) && pendingBrowser !== browser) return page(view(state), '', 409);
        if (action === 'start' && (state.connected || state.status === 'pending')) return redirect(connect);
        await chatgpt.localAction(action);
        if (action === 'start') pendingBrowser = browser;
        return redirect(connect, [protectedCookie(skipName, '', 0)]);
      }
      return send(404);
    } catch (failure) {
      return page({ connected: false, status: 'idle' }, failure instanceof ApiError ? failure.message :
        'ChatGPT is unavailable. Try again.', failure instanceof ApiError ? failure.status : 502);
    }
  });
}

export function serveLocalModels(env, owner) {
  const chatgpt = createCodexDevice({ directory: '/models-state/codex', local: true,
    binary: '/opt/models-codex/node_modules/.bin/codex' });
  const bind = env.BIND_ADDRESS || '127.0.0.1';
  createLocalConnect({ origin: env.MODELS_PUBLIC_ORIGIN, chatgpt, owner }).listen(8788, bind);
  createModelsService({ chatgpt, ollama: true, allowOllamaPull: true, authorize: owner }).listen(8789, bind);
}
