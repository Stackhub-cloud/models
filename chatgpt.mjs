import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, createModelsService } from './server.mjs';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const registration = 'dynamic_agent_client';
const callback = '/auth/callback';
const settings = '/models/connect';
const clientPattern = /^oaiapp_[A-Za-z0-9_-]{1,200}$/;
const slugPattern = /^[A-Za-z0-9_.:-]{1,200}$/;
const secret = () => randomBytes(32).toString('base64url');
const hasPlan = account => account?.scopes?.includes('chatgpt.tokens.use.direct') && account.scopes.includes('resource.invoke');
const accountId = ({ clientId, subject, email }) => ({ clientId, subject, email });
const needsSignIn = () => new ApiError(401, 'Reconnect ChatGPT from the local Models connection page.');
const escapeHtml = text => String(text).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

async function verifyIdentity(token, clientId, nonce, fetcher, now) {
  const parts = typeof token === 'string' && token.length < 32_768 ? token.split('.') : [];
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid ID token.');
  const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString());
  const header = decode(parts[0]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) throw new Error('Invalid ID token.');
  const response = await fetcher(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('OpenAI signing keys are unavailable.');
  const { keys } = await response.json();
  const key = keys.find(key => key.kid === header.kid && key.kty === 'RSA' &&
    (key.use === undefined || key.use === 'sig') && (key.alg === undefined || key.alg === 'RS256'));
  if (!key || !verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
    createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw new Error('Invalid ID token signature.');
  const identity = decode(parts[1]);
  const aud = Array.isArray(identity.aud) ? identity.aud : [identity.aud];
  const time = now() / 1000;
  if (identity.iss !== issuer || !aud.includes(clientId) ||
      ((aud.length > 1 || identity.azp !== undefined) && identity.azp !== clientId) ||
      !Number.isFinite(identity.exp) || identity.exp <= time ||
      (identity.nbf !== undefined && (!Number.isFinite(identity.nbf) || identity.nbf > time + 60)) ||
      !Number.isFinite(identity.iat) || identity.iat > time + 60 || identity.nonce !== nonce ||
      typeof identity.sub !== 'string' || !identity.sub) throw new Error('Invalid ID token claims.');
  return { subject: identity.sub, email: identity.email_verified === true && typeof identity.email === 'string' ? identity.email : '' };
}

function credentials(payload, previous, now) {
  if (typeof payload.token_type !== 'string' || payload.token_type.toLowerCase() !== 'bearer' ||
      typeof payload.access_token !== 'string' || !payload.access_token ||
      typeof payload.refresh_token !== 'string' || !payload.refresh_token ||
      !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) throw new Error('Incomplete token response.');
  return {
    access: payload.access_token, refresh: payload.refresh_token, expires: now() + 1000 * payload.expires_in,
    scopes: typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : previous?.scopes ?? [],
  };
}

const messageText = content => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')) {
    return content.map(part => part.text).join('\n');
  }
  throw new ApiError(400, 'ChatGPT plan chat currently supports text only.');
};

function inferenceBody(body, model) {
  if (!slugPattern.test(model) || !Array.isArray(body.messages) || !body.messages.length ||
      (body.n !== undefined && body.n !== 1) || body.logprobs ||
      (body.response_format && body.response_format.type !== 'text') || body.tools?.length || body.functions?.length) {
    throw new ApiError(400, 'Use a ChatGPT plan model with one text response and no tools.');
  }
  const input = body.messages.map(message => {
    const role = message?.role === 'system' ? 'developer' : message?.role;
    if (!['developer', 'user', 'assistant'].includes(role) || message.tool_calls?.length) {
      throw new ApiError(400, 'ChatGPT plan chat currently supports text only.');
    }
    return { role, content: messageText(message.content) };
  });
  // The plan API requires a fresh, non-stored stream and does not accept
  // sampling controls or output caps from Chat Completions clients.
  return { model, input, store: false, stream: true };
}

async function* events(body) {
  const input = Readable.fromWeb(body);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    let data = [];
    for await (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      else if (!line && data.length) {
        const event = data.join('\n');
        data = [];
        if (event !== '[DONE]') yield JSON.parse(event);
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function createChatGPT({ origin, directory, fetcher = fetch, now = Date.now }) {
  const url = new URL(origin);
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || url.origin !== origin) {
    throw new Error('ChatGPT requires an exact HTTP 127.0.0.1 origin.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'chatgpt.json');
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  async function save(next) {
    const temp = file + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, file);
      state = next;
    } finally {
      await rm(temp, { force: true });
    }
  }
  if (!state) await save({ hostId: 'urn:uuid:' + randomUUID() });
  const redirectUri = origin + callback;
  let pending;
  let queue = Promise.resolve();
  function update(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  }
  async function form(endpoint, data) {
    return fetcher(endpoint, { method: 'POST', body: new URLSearchParams(data),
      redirect: 'error', signal: AbortSignal.timeout(8000) });
  }
  async function token(data) {
    const response = await form(issuer + '/api/accounts/oauth/token', { ...data, resource });
    const payload = await response.json();
    if (!response.ok) {
      const err = new Error('OpenAI could not authorize this connection.');
      err.invalidGrant = payload.error === 'invalid_grant';
      throw err;
    }
    return payload;
  }
  async function access() {
    const current = state.account;
    if (!current?.access || !hasPlan(current)) throw needsSignIn();
    if (current.expires > now() + 30_000) return current.access;
    return update(async () => {
      const selected = state.account;
      if (!selected?.access || !hasPlan(selected)) throw needsSignIn();
      if (selected.expires > now() + 30_000) return selected.access;
      let fresh;
      try {
        fresh = credentials(await token({ grant_type: 'refresh_token', client_id: selected.clientId,
          refresh_token: selected.refresh }), selected, now);
      } catch (err) {
        if (!err.invalidGrant) throw new ApiError(503, 'Could not renew the ChatGPT session. Try again.');
        await save({ ...state, account: accountId(selected) });
        throw needsSignIn();
      }
      const account = { ...selected, ...fresh };
      await save({ ...state, account });
      if (!hasPlan(account)) throw needsSignIn();
      return account.access;
    });
  }
  async function api(path, method, body, signal) {
    const bearer = await access();
    signal.throwIfAborted();
    const upstream = await fetcher(resource + path, { method, redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + bearer, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }) });
    if (upstream.ok) return upstream;
    await upstream.body?.cancel();
    if (upstream.status === 401 || upstream.status === 403) throw needsSignIn();
    if (upstream.status === 429) throw new ApiError(429, 'OpenAI rate limited this ChatGPT plan request.');
    if (upstream.status === 404) throw new ApiError(404, 'This model is not available on the connected ChatGPT account.');
    if ([400, 413, 422].includes(upstream.status)) throw new ApiError(400, 'OpenAI rejected this ChatGPT plan request.');
    throw new ApiError(502, 'OpenAI could not complete the ChatGPT plan request.');
  }
  async function catalog(signal) {
    if (!state.account?.access || !hasPlan(state.account)) return [];
    const upstream = await api('/models', 'GET', null, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    const { models } = await upstream.json();
    if (!Array.isArray(models)) throw new ApiError(502, 'Unexpected ChatGPT model catalog.');
    return models.filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && slugPattern.test(model.slug))
      .map(({ slug, display_name }) => ({ id: 'chatgpt/' + slug, name: typeof display_name === 'string' ? display_name : slug,
        object: 'model', created: 0, owned_by: 'chatgpt' }));
  }
  async function complete(body, model, res, signal) {
    const upstream = await api('/responses', 'POST', inferenceBody(body, model), signal);
    if (!upstream.body || !/^text\/event-stream\b/i.test(upstream.headers.get('content-type') ?? '')) {
      await upstream.body?.cancel();
      throw new ApiError(502, 'OpenAI did not return a ChatGPT event stream.');
    }
    const stream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;
    const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(now() / 1000), model: body.model };
    const send = (choices, usage) => res.write('data: ' + JSON.stringify({
      ...base, object: 'chat.completion.chunk', choices, ...(usage !== undefined && { usage }),
    }) + '\n\n');
    const chunk = (delta, finish_reason = null) => send([{ index: 0, delta, finish_reason }], includeUsage ? null : undefined);
    if (stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      chunk({ role: 'assistant' });
    }
    let content = '';
    for await (const event of events(upstream.body)) {
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
        if (typeof event.delta !== 'string') continue;
        if (stream) chunk({ content: event.delta });
        else content += event.delta;
      } else if (event.type === 'response.completed') {
        const info = event.response?.usage;
        const usage = info && { prompt_tokens: info.input_tokens, completion_tokens: info.output_tokens, total_tokens: info.total_tokens };
        if (!stream) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage,
        }));
        chunk({}, 'stop');
        if (includeUsage && usage) send([], usage);
        return res.end('data: [DONE]\n\n');
      } else if (['response.incomplete', 'response.failed', 'error'].includes(event.type)) break;
    }
    throw new ApiError(502, 'The ChatGPT response stream ended before completion.');
  }

  function page(res, message = '', status = 200) {
    const account = state.account;
    const connected = account?.access && hasPlan(account);
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Models | ChatGPT</title>
<style>body{font:1rem system-ui;color:#171717;margin:10vh auto;padding:0 1.25rem;max-width:34rem}
button{font:inherit;cursor:pointer;border:1px solid #171717;border-radius:6px;padding:.6rem 1rem;background:#171717;color:white}
form{display:inline-block;margin:0 .5rem .75rem 0}a{color:#175ba2}</style>
<main><h1>Connect ChatGPT</h1>
${connected ? '<p>Connected' + (account.email ? ' as ' + escapeHtml(account.email) : '') + '.</p>' : '<p>No ChatGPT plan connected.</p>'}
${message ? '<p role="status">' + escapeHtml(message) + '</p>' : ''}
<form method="post" action="${settings}"><button>Continue with ChatGPT</button></form>
${account?.access ? '<form method="post" action="/models/disconnect"><button>Disconnect</button></form>' : ''}
<p><a href="/">Open WebUI</a></p></main></html>`);
  }
  function redirect(res, target, cookie) {
    res.writeHead(303, { Location: target, ...(cookie && { 'Set-Cookie': cookie }) }).end();
  }
  const cookie = value => 'models_oauth=' + value + '; Path=' + callback + '; HttpOnly; SameSite=Lax; Max-Age=' + (value ? 600 : 0);
  const browser = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' " + issuer);
    if (req.headers.host !== url.host || (req.method === 'POST' && req.headers.origin !== origin)) {
      return res.writeHead(403).end();
    }
    try {
      const query = new URL(req.url, origin);
      if (query.origin !== origin) return res.writeHead(403).end();
      if (req.method === 'GET' && query.pathname === settings) {
        return page(res, query.searchParams.get('status') === 'revocation-unconfirmed' ?
          'Disconnected locally. To confirm revocation, remove this app in ChatGPT Settings.' : '');
      }
      if (req.method === 'POST' && query.pathname === settings) {
        await update(() => {
          const account = state.account;
          const attempt = { account: account && accountId(account), state: secret(), nonce: secret(),
            verifier: secret(), browser: secret(), expires: now() + 600_000 };
          pending = attempt;
          const endpoint = new URL(issuer + '/api/accounts/authorize');
          endpoint.search = new URLSearchParams({
            client_id: account?.clientId ?? registration, ext_agent_host_id: state.hostId,
            ...(!account && { agent_name_hint: 'Microstacks Models' }),
            ...(account?.email && { login_hint: account.email }),
            response_type: 'code', redirect_uri: redirectUri, scope: scopes, resource, state: attempt.state,
            nonce: attempt.nonce, code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
          }).toString();
          redirect(res, endpoint.toString(), cookie(attempt.browser));
        });
        return;
      }
      if (req.method === 'GET' && query.pathname === callback) {
        const params = query.searchParams;
        const attempt = pending;
        if (!attempt || attempt.expires < now() || params.getAll('state').length !== 1 || params.get('state') !== attempt.state ||
            !req.headers.cookie?.split(/;\s*/).includes('models_oauth=' + attempt.browser)) {
          return page(res, 'This sign-in attempt has expired. Start again from this page.', 400);
        }
        pending = undefined;
        res.setHeader('Set-Cookie', cookie(''));
        if (params.has('error')) return page(res, 'ChatGPT did not authorize this connection.', 400);
        const clientId = params.get('client_id') ?? attempt.account?.clientId;
        if (!clientPattern.test(clientId ?? '') || (attempt.account && attempt.account.clientId !== clientId) ||
            params.getAll('client_id').length > 1 || params.getAll('code').length !== 1 || !params.get('code')) {
          return page(res, 'ChatGPT returned an incomplete registration. Try again.', 400);
        }
        await update(async () => {
          const payload = await token({ grant_type: 'authorization_code', client_id: clientId,
            code: params.get('code'), code_verifier: attempt.verifier, redirect_uri: redirectUri });
          const identity = await verifyIdentity(payload.id_token, clientId, attempt.nonce, fetcher, now);
          if (attempt.account && identity.subject !== attempt.account.subject) throw new Error('Wrong account.');
          const account = { clientId, ...identity, ...credentials(payload, undefined, now) };
          if (!hasPlan(account)) return page(res, 'ChatGPT sign-in succeeded, but plan access was not granted.', 403);
          await save({ ...state, account });
          redirect(res, settings, cookie(''));
        });
        return;
      }
      if (req.method === 'POST' && query.pathname === '/models/disconnect') {
        await update(async () => {
          pending = undefined;
          const account = state.account;
          let confirmed = !account?.refresh;
          for (let attempt = 0; !confirmed && attempt < 2; attempt++) {
            try {
              const metadata = await fetcher(issuer + '/.well-known/openid-configuration', {
                redirect: 'error', signal: AbortSignal.timeout(5000),
              });
              if (!metadata.ok) throw new Error('OpenID configuration unavailable.');
              const endpoint = new URL((await metadata.json()).revocation_endpoint);
              if (endpoint.origin !== issuer || endpoint.username || endpoint.password) throw new Error('Invalid revocation endpoint.');
              const response = await form(endpoint.href, { token: account.refresh, token_type_hint: 'refresh_token', client_id: account.clientId });
              confirmed = response.ok;
              if (!confirmed && response.status < 500) break;
              await response.body?.cancel();
            } catch { /* Allow local disconnect if OpenAI cannot be reached. */ }
            if (!confirmed && attempt === 0) await delay(300);
          }
          if (account) await save({ ...state, account: accountId(account) });
          redirect(res, settings + (confirmed ? '' : '?status=revocation-unconfirmed'));
        });
        return;
      }
      res.writeHead(404).end();
    } catch {
      page(res, 'Could not finish the ChatGPT connection. Try again.', 502);
    }
  });
  return { browser, catalog, complete };
}

export async function serveLocalModels(env) {
  const chatgpt = await createChatGPT({ origin: env.MODELS_PUBLIC_ORIGIN, directory: '/models-state' });
  const bind = env.BIND_ADDRESS || '127.0.0.1';
  chatgpt.browser.listen(8788, bind);
  createModelsService({ chatgpt, ollama: true, allowOllamaPull: true }).listen(8789, bind);
}
