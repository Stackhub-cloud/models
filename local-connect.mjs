import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createCodexDevice } from './codex-device.mjs';
import { ApiError, createModelsService } from './server.mjs';
import { modelPreferences } from './model-preferences.mjs';

const connect = '/models/connect';
const verification = 'https://auth.openai.com/codex/device';
const browserName = 'models_codex_browser';
const skipName = 'models_codex_skip';
const token = () => randomBytes(32).toString('base64url');
const opaque = /^[A-Za-z0-9_-]{43}$/;
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const escape = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const css = `:root{color-scheme:light dark;font:16px system-ui,sans-serif;--canvas:#ececec;--surface:#fafafa;--line:#d0d0d0;
--tile:#f0f0f0;--text:#1a1a1a;--muted:#595959;--focus:#2563eb;--ok:#167448;--primary:linear-gradient(#5a5a5a,#2e2e2e);--button:#fafafa}
*{box-sizing:border-box}body{margin:0;padding:clamp(22px,9vh,88px) 16px 30px;background:var(--canvas);color:var(--text)}
.wrap{width:min(100%,560px);margin:auto}.brand{font-weight:750;font-size:.92rem;margin:0 0 14px;color:var(--text)}
main{border:1px solid var(--line);background:var(--surface);border-radius:8px;box-shadow:0 2px 8px #0001;overflow:hidden}
header{border-bottom:1px solid var(--line);padding:18px 22px;background:var(--tile)}h1{font-size:1.3rem;font-weight:720;margin:0}
.content{padding:20px 22px}.account{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.account p{margin:0;font-weight:650}.status{font-size:.8rem;color:var(--muted)}.ok{color:var(--ok);font-weight:700}
p{line-height:1.5}.note{color:var(--muted);font-size:.875rem;margin:12px 0}.actions,.device{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:16px}
.device code{font-size:1.1rem;font-weight:700;background:var(--tile);border:1px solid var(--line);border-radius:4px;padding:.55rem .7rem}
form{margin:0}button,a.action{font:650 .875rem system-ui;display:inline-block;max-width:100%;text-align:center;text-decoration:none;border:1px solid var(--line);
border-radius:6px;padding:.58rem .85rem;color:inherit;background:var(--button);cursor:pointer;overflow-wrap:anywhere}
button.primary,a.primary{background:var(--primary);color:#f0f0f0;border-color:#222;box-shadow:inset 0 1px 0 #ffffff24,0 2px 4px #0002}
.selection{border-top:1px solid var(--line);margin-top:16px;padding-top:16px}.selection label{display:block;font-size:.875rem;font-weight:650;margin-bottom:7px}
select{display:block;width:100%;font:inherit;font-size:.9rem;padding:9px;border:1px solid var(--line);border-radius:6px;background:var(--tile);color:var(--text)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}@media(prefers-color-scheme:dark){:root{--canvas:#111;--surface:#191919;
--line:#383838;--tile:#222;--text:#eee;--muted:#bcbcbc;--focus:#80aaff;--ok:#77d6a6;--button:#252525}}`;

async function requestedModel(req) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) return;
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) throw new ApiError(413, 'Model choice is too large.');
  }
  const values = new URLSearchParams(body).getAll('model');
  return values.length === 1 ? values[0] : undefined;
}

export function createLocalConnect({ origin, chatgpt, owner, preferences, listModels = () => chatgpt.catalog(), appName = 'Open WebUI' }) {
  const site = new URL(origin);
  if (site.origin !== origin || (owner ? site.protocol !== 'https:' :
    site.protocol !== 'http:' || site.hostname !== '127.0.0.1' || !site.port)) {
    throw new Error('Use an exact HTTPS SSO origin or HTTP 127.0.0.1 with a port for standalone ChatGPT.');
  }
  const finish = owner ? '/login/complete' : '/';
  const protectedCookie = (name, value, age) => cookie(name, value, age) + (owner ? '; Secure' : '');
  const destination = escape(appName);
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

    function page(status, note = '', httpStatus = 200, choices = [], selected) {
      const nonce = token();
      const pending = status.status === 'pending' && Boolean(status.userCode);
      const button = (action, label, primary = false) => `<form method="post" action="${connect}/${action}"><button${primary ? ' class="primary"' : ''}>${label}</button></form>`;
      const message = note || (status.status === 'failed' ? 'ChatGPT did not complete the connection. Try again.' : '');
      const choice = choices.length && !pending ? `<form class="selection" method="post" action="${connect}/default">
<label for="default-model">Default model</label><select id="default-model" name="model" required>
<option value="" disabled${selected ? '' : ' selected'}>Choose a model</option>${choices.map(item =>
        `<option value="${escape(item.id)}"${item.id === selected ? ' selected' : ''}>${escape(item.name || item.id)}</option>`).join('')}</select>
${appName === 'Open WebUI' ? '' : `<p class="note">${destination} AI features can send email content to the selected model.</p>`}
<div class="actions"><button class="primary">Continue to ${destination}</button></div></form>` : '';
      return send(httpStatus, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Models | StackHub</title><style>${css}</style><div class="wrap"><div class="brand">StackHub</div><main><header><h1>Models</h1></header>
<div class="content"><div class="account"><p>ChatGPT</p><span class="status${status.connected ? ' ok' : ''}">${status.connected ? 'Connected' : pending ? 'Awaiting approval' : 'Not connected'}</span></div>
${pending ? '<p class="note">Enter this code on OpenAI to approve the connection.</p>' : status.status === 'busy' ? '<p class="note">A connection is already in progress in another tab.</p>' : ''}
${message ? `<p role="status" class="note">${escape(message)}</p>` : ''}
${pending ? `<div class="device"><code id="code">${escape(status.userCode)}</code><button type="button" id="copy">Copy code</button></div>` : ''}
${choice}<div class="actions">${status.connected ? `${!preferences ? `<a class="action primary" href="${finish}">Open ${destination}</a>` : ''}${button('disconnect', 'Disconnect')}` :
    pending ? `<a class="action primary" href="${verification}" target="_blank" rel="noopener noreferrer">Open ChatGPT</a>${button('cancel', 'Cancel')}` :
    `${status.status === 'busy' ? '' : button('start', 'Continue with ChatGPT', !choice)}${button('skip', `Open ${destination} without ChatGPT`)}`}</div>
${pending ? `<p class="note" role="status">Waiting for approval</p><script nonce="${nonce}">
const copy = document.querySelector('#copy');
copy.onclick = () => navigator.clipboard.writeText(document.querySelector('#code').textContent).then(() => { copy.textContent = 'Copied'; }).catch(() => {});
async function check() {
  try {
    const response = await fetch('${connect}/status', { cache: 'no-store' });
    if (response.ok) {
      const state = await response.json();
      if (state.connected) return location.replace('${preferences ? connect : finish}');
      if (state.status !== 'pending' && state.status !== 'starting') return location.reload();
    }
  } catch {}
  setTimeout(check, 1600);
}
setTimeout(check, 1600);
</script><noscript><p><a href="${connect}">Check connection</a></p></noscript>` : ''}</div></main></div></html>`, {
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
          const selected = preferences && await preferences.read();
          if (readCookie(skipName) === '1' || selected?.startsWith('ollama/') ||
              ((!preferences || selected) && (await chatgpt.localStatus()).connected)) return send(204);
          return owner && !navigation ? send(409) : redirect(owner ? connect + '?handoff=1' : connect);
        }
        if (path === connect) {
          const state = await chatgpt.localStatus();
          const selected = preferences && await preferences.read();
          if (owner && url.search === '?handoff=1' && (readCookie(skipName) === '1' || selected?.startsWith('ollama/') ||
              (state.connected && (!preferences || selected)))) return redirect(finish);
          if (!browser) res.setHeader('Set-Cookie', protectedCookie(browserName, token(), 86400));
          return page(view(state), '', 200, preferences ? await listModels() : [], selected);
        }
        if (path === connect + '/status') {
          const { connected, status } = view(await chatgpt.localStatus());
          return send(200, JSON.stringify({ connected, status }), { 'Content-Type': 'application/json' });
        }
      } else if (path === connect + '/skip') {
        return redirect(finish, [protectedCookie(skipName, '1', 30 * 86400)]);
      } else if (path === connect + '/default' && preferences) {
        if (!browser) return send(403);
        const picked = await requestedModel(req);
        const choices = await listModels();
        if (!await preferences.save(picked, choices)) return page(view(await chatgpt.localStatus()), 'Choose an available model.', 400, choices);
        return redirect(finish, [protectedCookie(skipName, '', 0)]);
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

export function serveLocalModels(env, owner, authorize = owner) {
  const chatgpt = createCodexDevice({ directory: '/models-state/codex', local: true,
    binary: '/opt/models-codex/node_modules/.bin/codex' });
  const bind = env.BIND_ADDRESS || '127.0.0.1';
  const preferences = modelPreferences('/models-state/default-model');
  async function listModels() {
    const [plan, local] = await Promise.all([chatgpt.catalog().catch(() => []),
      fetch('http://127.0.0.1:11434/v1/models', { signal: AbortSignal.timeout(800), redirect: 'error' }).then(async res => {
        if (!res.ok) { await res.body?.cancel(); return []; }
        const { data } = await res.json();
        return data.filter(x => typeof x?.id === 'string' && /^[A-Za-z0-9_.:/-]{1,200}$/.test(x.id) && !/(?:^|[-:])cloud(?:$|[-:/])/i.test(x.id))
          .map(x => ({ id: 'ollama/' + x.id }));
      }).catch(() => [])]);
    return [...plan, ...local];
  }
  createLocalConnect({ origin: env.MODELS_PUBLIC_ORIGIN, chatgpt, owner, preferences, listModels, appName: env.MODELS_APP_NAME }).listen(8788, bind);
  createModelsService({ chatgpt, ollama: true, allowOllamaPull: true, authorize, preferences }).listen(8789, bind);
}
