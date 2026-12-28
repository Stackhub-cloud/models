import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createCodexDevice } from './codex-device.mjs';
import { ApiError, createModelsService } from './server.mjs';
import { modelPreferences, suggestedDefault } from './model-preferences.mjs';
import { modelConnections } from './provider-connections.mjs';
import { setupPage } from './models-setup-page.mjs';

const connect = '/models/connect';
const verification = 'https://auth.openai.com/codex/device';
const browserName = 'models_codex_browser';
const skipName = 'models_codex_skip';
const token = () => randomBytes(32).toString('base64url');
const opaque = /^[A-Za-z0-9_-]{43}$/;
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`;
async function fields(req) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'Expected a form.');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) throw new ApiError(413, 'The form is too large.');
  }
  const params = new URLSearchParams(body);
  return name => params.getAll(name).length === 1 ? params.get(name) : undefined;
}

export function createLocalConnect({ origin, chatgpt, owner, preferences, listModels = () => chatgpt.catalog(), connections }) {
  const site = new URL(origin);
  if (site.origin !== origin || (owner ? site.protocol !== 'https:' :
    site.protocol !== 'http:' || site.hostname !== '127.0.0.1' || !site.port)) {
    throw new Error('Use an exact HTTPS SSO origin or HTTP 127.0.0.1 with a port for standalone ChatGPT.');
  }
  const finish = owner ? '/login/complete' : '/';
  const protectedCookie = (name, value, age) => cookie(name, value, age) + (owner ? '; Secure' : '');
  let pendingBrowser;
  async function ready(skipped) {
    if (!preferences) return skipped || (await chatgpt.localStatus()).connected;
    const selected = await preferences.state();
    if (selected === 'none' || (!selected && skipped)) return true;
    if (!selected) return false;
    const [provider] = selected.split('/');
    if (provider === 'chatgpt') return (await chatgpt.localStatus()).connected;
    if (provider === 'ollama') return true;
    if (provider === 'edge') return Boolean(await connections?.hasEdgeModel(selected));
    return Boolean(await connections?.endpoint(provider));
  }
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

    async function page(status, note = '', httpStatus = 200) {
      const nonce = token();
      const [available, providers, selected] = await Promise.all([preferences ? listModels().catch(() => []) : [],
        connections?.snapshot().catch(() => []) ?? [], preferences?.read().catch(() => undefined)]);
      const choices = [...new Map([...available, ...providers.flatMap(item => item.models)].map(item => [item.id, item])).values()];
      const localRank = ({ id }) => id.startsWith('edge/') ? 0 : id.startsWith('ollama/') ? 1 : 2;
      choices.sort((a, b) => localRank(a) - localRank(b));
      const first = choices[0];
      const saved = choices.find(item => item.id === selected);
      return send(httpStatus, setupPage({ nonce, connect, finish, status, note, choices, connections: providers,
        selected: saved?.id ?? (first && localRank(first) < 2 ? first.id : suggestedDefault(choices)),
        verification, preferences: Boolean(preferences) }), {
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
          if (await ready(readCookie(skipName) === '1')) return send(204);
          return owner && !navigation ? send(409) : redirect(owner ? connect + '?handoff=1' : connect);
        }
        if (path === connect) {
          const state = await chatgpt.localStatus();
          if (owner && url.search === '?handoff=1' && await ready(readCookie(skipName) === '1')) return redirect(finish);
          if (!browser) res.setHeader('Set-Cookie', protectedCookie(browserName, token(), 86400));
          return await page(view(state));
        }
        if (path === connect + '/status') {
          const { connected, status } = view(await chatgpt.localStatus());
          return send(200, JSON.stringify({ connected, status }), { 'Content-Type': 'application/json' });
        }
      } else if (path === connect + '/skip') {
        if (!browser) return send(403);
        await preferences?.skip();
        return redirect(finish, [protectedCookie(skipName, '1', 30 * 86400)]);
      } else if (path === connect + '/default' && preferences) {
        if (!browser) return send(403);
        const picked = (await fields(req))('model');
        const [choices, connected] = await Promise.all([listModels(), connections?.snapshot() ?? []]);
        if (!await preferences.save(picked, [...choices, ...connected.flatMap(item => item.models)])) {
          return await page(view(await chatgpt.localStatus()), 'Choose an available model.', 400);
        }
        return redirect(finish, [protectedCookie(skipName, '', 0)]);
      } else if (path.startsWith(connect + '/')) {
        const action = path.slice(connect.length + 1);
        const provider = /^provider\/(openai|anthropic|gemini|edge)(\/disconnect)?$/.exec(action);
        if (provider && connections && browser) {
          if (provider[1] === 'openai' && !provider[2]) return send(404);
          if (provider[2]) await connections.disconnect(provider[1]);
          else {
            const field = await fields(req);
            await connections.connect(provider[1], { key: field('key'), port: field('port') });
          }
          return redirect(connect);
        }
        if (!browser || !['start', 'cancel', 'disconnect'].includes(action)) return send(403);
        const state = await chatgpt.localStatus();
        if (['pending', 'starting'].includes(state.status) && pendingBrowser !== browser) return await page(view(state), '', 409);
        if (action === 'start' && (state.connected || state.status === 'pending')) return redirect(connect);
        await chatgpt.localAction(action);
        if (action === 'start') pendingBrowser = browser;
        return redirect(connect, [protectedCookie(skipName, '', 0)]);
      }
      return send(404);
    } catch (failure) {
      if (res.headersSent) return res.end();
      const state = await chatgpt.localStatus().catch(() => ({ connected: false, status: 'idle' }));
      return page(view(state), failure instanceof ApiError ? failure.message :
        'Models is unavailable. Try again.', failure instanceof ApiError ? failure.status : 502);
    }
  });
}

export function serveLocalModels(env, owner, authorize = owner, toolClient) {
  const chatgpt = createCodexDevice({ directory: '/models-state/codex', local: true,
    binary: '/opt/models-codex/node_modules/.bin/codex' });
  const bind = env.BIND_ADDRESS || '127.0.0.1';
  const preferences = modelPreferences('/models-state/default-model');
  const connections = modelConnections('/models-state/providers.json');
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
  createLocalConnect({ origin: env.MODELS_PUBLIC_ORIGIN, chatgpt, owner, preferences, listModels, connections }).listen(8788, bind);
  createModelsService({ chatgpt, ollama: true, allowOllamaPull: true, authorize, preferences,
    modelConnections: connections, acceptShortDefault: env.MODELS_MAIL_CLIENT === '1', toolClient }).listen(8789, bind);
}
