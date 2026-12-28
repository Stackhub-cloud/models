import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const providers = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  anthropic: 'https://api.anthropic.com/v1',
};
const cloudProvider = (provider, gateway) => Object.hasOwn(providers, provider) || (gateway && provider === 'chatgpt');
const modelId = /^[a-zA-Z0-9_.:-]{1,200}$/;
const ollamaId = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?$/;
const pullId = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_-]*\/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?$/;
const isLocalModel = value => typeof value === 'string' && value.length <= 200 &&
  ollamaId.test(value) && !/(?:^|[-:])cloud(?:$|[-:/])/i.test(value);
const ollamaOrigin = 'http://127.0.0.1:11434';
const defaultModelId = 'models/default';
const ollamaGet = new Set(['/', '/api/version', '/api/tags', '/api/ps']);
const ollamaPost = new Set(['/api/show', '/api/chat', '/api/generate', '/api/pull']);
const apiKey = /^[\x21-\x7e]{1,1024}$/;
const grant = /^Bearer stack_models_[A-Za-z0-9_-]{43}$/;
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const errorBody = (status, message) => ({ error: {
  message, type: status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' :
    status < 500 ? 'invalid_request_error' : 'api_error',
  code: status === 404 ? 'model_not_found' : null,
} });
const json = (res, status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const writeEvent = (res, value) => res.write('data: ' + JSON.stringify(value) + '\n\n');
const finishReason = reason => ({ end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length',
  tool_use: 'tool_calls', refusal: 'content_filter' })[reason] ?? 'stop';

async function readBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'Expected JSON.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) {
      req.resume();
      throw new ApiError(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Report invalid JSON without echoing the request. */ }
  throw new ApiError(400, 'Invalid JSON body.');
}

const unsupported = message => new ApiError(400, message);
function text(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')) {
    return content.map(part => part.text).join('\n');
  }
  throw unsupported('This Claude adapter supports text messages and function tools.');
}
function claudeRequest(body, model) {
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw unsupported('Tools must be an array.');
  const messages = [];
  const system = [];
  const push = (role, content) => {
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  };
  for (const message of body.messages) {
    if (message?.role === 'system' || message?.role === 'developer') system.push(text(message.content));
    else if (message?.role === 'user') push('user', [{ type: 'text', text: text(message.content) }]);
    else if (message?.role === 'tool' && typeof message.tool_call_id === 'string') {
      push('user', [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: text(message.content) }]);
    } else if (message?.role === 'assistant') {
      const content = message.content == null ? [] : [{ type: 'text', text: text(message.content) }];
      if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw unsupported('Tool calls must be an array.');
      for (const call of message.tool_calls ?? []) {
        if (call.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string') {
          throw unsupported('Invalid assistant function call.');
        }
        let input;
        try { input = JSON.parse(call.function.arguments); } catch { throw unsupported('Invalid function arguments.'); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw unsupported('Function arguments must be an object.');
        content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
      if (!content.length) throw unsupported('Assistant message is empty.');
      push('assistant', content);
    } else throw unsupported('Unsupported message role.');
  }
  if (!messages.length) throw unsupported('At least one conversation message is required.');
  if ((body.n !== undefined && body.n !== 1) || (body.response_format && body.response_format.type !== 'text') || body.logprobs) {
    throw unsupported('This Claude adapter does not support multiple choices, structured output, or log probabilities.');
  }
  const tools = body.tools?.map(tool => {
    if (tool?.type !== 'function' || typeof tool.function?.name !== 'string') throw unsupported('Only function tools are supported.');
    const { name, description, parameters } = tool.function;
    return { name, description, input_schema: parameters ?? { type: 'object', properties: {} } };
  });
  let choice;
  if (body.tool_choice === 'none') choice = { type: 'none' };
  else if (body.tool_choice === 'required') choice = { type: 'any' };
  else if (body.tool_choice?.type === 'function' && typeof body.tool_choice.function?.name === 'string') {
    choice = { type: 'tool', name: body.tool_choice.function.name };
  } else if (body.tool_choice === 'auto' || body.parallel_tool_calls === false) choice = { type: 'auto' };
  else if (body.tool_choice !== undefined) throw unsupported('Invalid tool choice.');
  if (choice && choice.type !== 'none' && body.parallel_tool_calls === false) choice.disable_parallel_tool_use = true;
  const max = body.max_completion_tokens ?? body.max_tokens ?? 8192;
  if (!Number.isSafeInteger(max) || max < 1) throw unsupported('Invalid token limit.');
  return { model, messages, stream: body.stream === true, max_tokens: max,
    ...(system.length && { system: system.join('\n\n') }),
    ...(tools?.length && { tools, ...(choice && { tool_choice: choice }) }),
    ...(body.temperature !== undefined && { temperature: body.temperature }),
    ...(body.top_p !== undefined && { top_p: body.top_p }),
    ...(body.stop && { stop_sequences: Array.isArray(body.stop) ? body.stop : [body.stop] }),
  };
}

const usageData = usage => {
  const input = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const output = usage.output_tokens ?? 0;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
};

function claudeReply(data, base) {
  const calls = data.content.filter(part => part.type === 'tool_use')
    .map(part => ({ id: part.id, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.input) } }));
  const content = data.content.filter(part => part.type === 'text').map(part => part.text).join('');
  return { ...base, object: 'chat.completion', usage: usageData(data.usage ?? {}), choices: [
    { index: 0, message: { role: 'assistant', content: content || (calls.length ? null : ''), ...(calls.length && { tool_calls: calls }) },
      finish_reason: finishReason(data.stop_reason) },
  ] };
}

async function claudeStream(source, res, base, includeUsage) {
  const lines = createInterface({ input: Readable.fromWeb(source), crlfDelay: Infinity });
  let fragments = [];
  let stopped = false;
  const tools = new Map();
  let usage = {};
  const chunk = (delta, finish_reason = null) => writeEvent(res, {
    ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
    ...(includeUsage && { usage: null }),
  });
  for await (const line of lines) {
    if (line.startsWith('data:')) {
      fragments.push(line.slice(5).trimStart());
      continue;
    }
    if (line || !fragments.length) continue;
    const event = JSON.parse(fragments.join('\n'));
    fragments = [];
    if (event.type === 'error') throw new ApiError(502, 'The model provider interrupted the stream.');
    if (event.type === 'message_start') {
      usage = event.message.usage ?? {};
      chunk({ role: 'assistant' });
    } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
      const block = event.content_block;
      const index = tools.size;
      tools.set(event.index, index);
      const args = Object.keys(block.input ?? {}).length ? JSON.stringify(block.input) : '';
      chunk({ tool_calls: [{ index, id: block.id, type: 'function', function: { name: block.name, arguments: args } }] });
    } else if (event.type === 'content_block_delta') {
      const delta = event.delta;
      if (delta.type === 'text_delta') chunk({ content: delta.text });
      else if (delta.type === 'input_json_delta' && tools.has(event.index)) {
        chunk({ tool_calls: [{ index: tools.get(event.index), function: { arguments: delta.partial_json } }] });
      }
    } else if (event.type === 'message_delta') {
      usage = { ...usage, ...event.usage };
      if (event.delta.stop_reason) chunk({}, finishReason(event.delta.stop_reason));
    } else if (event.type === 'message_stop') {
      stopped = true;
      break;
    }
  }
  if (!stopped) throw new ApiError(502, 'The model provider interrupted the stream.');
  if (includeUsage) writeEvent(res, { ...base, object: 'chat.completion.chunk', choices: [], usage: usageData(usage) });
  res.end('data: [DONE]\n\n');
}

export function createModelsService({ stackHubOrigin, stackHubGateway = false, ollama = false, allowOllamaPull = false,
  fetcher = fetch, browserGrant, chatgpt, authorize, preferences, modelConnections, acceptShortDefault = false, toolClient,
  restrictToCatalog = false }) {
  const origin = stackHubOrigin ? new URL(stackHubOrigin) : undefined;
  if (origin && (origin.protocol !== 'https:' || origin.origin !== stackHubOrigin)) {
    throw new Error('Configure an exact HTTPS StackHub origin.');
  }
  if (!origin && !ollama && !chatgpt && !modelConnections) throw new Error('Configure StackHub or enable a local backend.');
  if (stackHubGateway && !origin) throw new Error('Configure a StackHub origin for gateway inference.');
  if (allowOllamaPull && !ollama) throw new Error('Enable Ollama before permitting pulls.');
  let pulling = false;

  async function localRequest(path, { method = 'GET', body, signal }) {
    try {
      return await fetcher(ollamaOrigin + path, { method, redirect: 'error', signal,
        ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    } catch {
      throw new ApiError(503, 'The local Ollama backend is unavailable.');
    }
  }
  async function localCatalog(signal) {
    const response = await localRequest('/v1/models', { signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError(503, 'The local Ollama catalog is unavailable.');
    }
    const { data } = await response.json();
    return data.filter(model => isLocalModel(model?.id)).map(({ id, created }) => ({
      id: 'ollama/' + id, object: 'model', created: Number.isSafeInteger(created) ? created : 0, owned_by: 'ollama',
    }));
  }
  async function native(req, res, path, signal) {
    const post = req.method === 'POST';
    const pull = path === '/api/pull';
    if (pull && !allowOllamaPull) throw new ApiError(403, 'Model downloads are disabled for this stack.');
    let body;
    if (post) {
      body = await readBody(req);
      // The stock CLI still sends an empty model field and a populated name.
      const model = body.model == null || body.model === '' ? body.name : body.model;
      if (!isLocalModel(model)) throw unsupported('Specify a local Ollama model.');
      if (pull) {
        if (!pullId.test(model) || /^localhost\//i.test(model) || (body.insecure !== undefined && body.insecure !== false)) {
          throw unsupported('Pull an Ollama registry model over HTTPS.');
        }
        if (pulling) throw new ApiError(429, 'A model download is already running.');
        body = { model, ...(body.stream === false && { stream: false }) };
        pulling = true;
      }
    }
    try {
      const upstream = await localRequest(path, { method: req.method, body, signal });
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
        'X-Accel-Buffering': 'no' });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res, { signal });
      else res.end();
    } finally {
      if (pull) pulling = false;
    }
  }
  function stackHubRequest(path, authorization, body, signal) {
    if (!origin) throw new ApiError(404, 'Cloud models are not configured.');
    if (!authorization || !grant.test(authorization)) throw new ApiError(401, 'A current StackHub model grant is required.');
    return fetcher(new URL('/api/my-models/app/' + path, origin), {
      method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal,
    });
  }
  async function broker(path, authorization, body, signal) {
    const response = await stackHubRequest(path, authorization, body, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (response.status === 401 || response.status === 403) throw new ApiError(401, 'A current StackHub model grant is required.');
    if (path === 'credential' && response.status === 404) throw new ApiError(404, 'This model is not available for this account.');
    if (!response.ok) throw new ApiError(503, 'StackHub My Models is unavailable.');
    return response.json();
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const cancel = new AbortController();
    res.on('close', () => cancel.abort());
    const path = req.url;
    const nativePath = ollama && (path === '/' || path?.startsWith('/api/'));
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(path === '/api/pull' ? 1_800_000 : 180_000)]);
    try {
      if (req.method === 'GET' && path === '/healthz') return res.writeHead(204).end();
      if (authorize) {
        const status = await authorize(req);
        if (status !== 204) throw new ApiError(status === 403 ? 403 : 401, 'Sign in as the Models owner.');
      }
      if (ollama && ((req.method === 'GET' && ollamaGet.has(path)) ||
          (req.method === 'HEAD' && path === '/') || (req.method === 'POST' && ollamaPost.has(path)))) {
        return await native(req, res, path, signal);
      }
      const list = req.method === 'GET' && path === '/v1/models';
      const responses = path === '/v1/responses';
      if (!list && !(req.method === 'POST' && (responses || path === '/v1/chat/completions'))) {
        throw new ApiError(404, 'Unknown endpoint.');
      }
      // An SSO-mounted endpoint reads the verified browser session instead
      // of accepting a shared API key from the app's connection settings.
      const authorization = browserGrant ? browserGrant(req) : req.headers.authorization;
      if (list) {
        // Stock local clients may send no token or a placeholder API key. Only
        // a StackHub model grant can add the caller's cloud catalog.
        const wantsCloud = origin && (!ollama || authorization?.startsWith('Bearer stack_models_'));
        const { connections, hostedChatGPT } = wantsCloud ? await broker('catalog', authorization, {}, signal) : { connections: [] };
        const local = ollama ? await localCatalog(AbortSignal.any([signal, AbortSignal.timeout(2000)])).catch(() => []) : [];
        const seen = new Set();
        const cloud = connections.flatMap(({ provider, models }) => cloudProvider(provider, stackHubGateway) ?
          models.filter(id => typeof id === 'string' && modelId.test(id)).map(model => ({
            id: provider + '/' + model, object: 'model', created: 0, owned_by: provider,
          })) : []);
        const plan = !hostedChatGPT && chatgpt && (!browserGrant || grant.test(authorization ?? '')) ? await chatgpt.catalog(signal).catch(error => {
          if (!ollama) throw error;
          return [];
        }) : [];
        const connected = modelConnections ? await modelConnections.snapshot() : [];
        const edge = connected.find(connection => connection.id === 'edge')?.models ?? [];
        const hosted = connected.filter(connection => connection.id !== 'edge').flatMap(connection => connection.models);
        const data = [...edge, ...local, ...cloud, ...plan, ...hosted].filter(({ id }) => !seen.has(id) && seen.add(id));
        const preferred = preferences && await preferences.read();
        const selected = preferred && data.find(item => item.id === preferred);
        if (selected) data.unshift({ ...selected, id: defaultModelId, name: 'Default: ' + (selected.name || selected.id) });
        return json(res, 200, { object: 'list', data });
      }
      const body = await readBody(req);
      // DaMail removes a leading `models/` from IDs when it syncs a channel.
      if (preferences && (body.model === defaultModelId || (acceptShortDefault && body.model === 'default'))) {
        const preferred = await preferences.read();
        if (!preferred) throw new ApiError(409, 'Choose a default model in Models.');
        body.model = preferred;
      }
      const slash = typeof body.model === 'string' ? body.model.indexOf('/') : -1;
      const provider = slash > 0 ? body.model.slice(0, slash) : '';
      const model = slash > 0 ? body.model.slice(slash + 1) : '';
      if (chatgpt && provider === 'chatgpt') {
        if (browserGrant && !grant.test(authorization ?? '')) throw new ApiError(401, 'Sign in to this Models deployment.');
        if (responses) throw unsupported('Use /v1/chat/completions for ChatGPT plan models.');
        const cloud = stackHubGateway && grant.test(authorization ?? '') &&
          (await broker('catalog', authorization, {}, signal)).hostedChatGPT;
        if (!cloud) return await chatgpt.complete(body, model, res, signal, toolClient?.(req));
      }
      const local = provider === 'ollama' && ollama;
      const connected = await modelConnections?.endpoint(provider);
      if (restrictToCatalog && !local && (!connected || !(await modelConnections.snapshot()).some(connection =>
        connection.id === provider && connection.models.some(item => item.id === body.model)))) {
        throw new ApiError(404, 'This model is not available for this account.');
      }
      if (local ? !isLocalModel(model) : connected ? !isLocalModel(model) : !cloudProvider(provider, stackHubGateway) || !modelId.test(model)) {
        throw unsupported('Use a provider/model ID from /v1/models.');
      }
      if (responses && provider !== 'openai') throw unsupported('Use /v1/chat/completions for models from this provider.');
      if (!responses && (!Array.isArray(body.messages) || !body.messages.length)) throw unsupported('Messages are required.');
      const anthropic = provider === 'anthropic' && (!stackHubGateway || connected);
      const payload = anthropic ? claudeRequest(body, model) : { ...body, model };
      if (responses) payload.store = false;
      let upstream;
      if (local) {
        upstream = await localRequest('/v1/chat/completions', { method: 'POST', body: payload, signal });
      } else if (connected) {
        upstream = await modelConnections.request(fetcher, connected.base + (anthropic ? '/messages' : responses ? '/responses' : '/chat/completions'), {
          method: 'POST', headers: { ...connected.headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload), redirect: 'error', signal,
        });
      } else if (stackHubGateway) {
        upstream = await stackHubRequest(responses ? 'responses' : 'chat/completions', authorization, { ...payload, model: body.model }, signal);
      } else {
        const { apiKey: secret } = await broker('credential', authorization, { provider, model }, signal);
        if (typeof secret !== 'string' || !apiKey.test(secret)) throw new ApiError(503, 'A provider credential is unavailable.');
        const headers = anthropic ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01' } :
          { Authorization: 'Bearer ' + secret };
        upstream = await fetcher(providers[provider] + (anthropic ? '/messages' : responses ? '/responses' : '/chat/completions'), {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload), redirect: 'error', signal,
        });
      }
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if (local && upstream.status === 404) throw new ApiError(404, 'This model is not installed in Ollama.');
        if (!local && stackHubGateway) {
          if (upstream.status === 401) throw new ApiError(401, 'Sign in again to access My Models.');
          if (upstream.status === 404) throw new ApiError(404, 'This model is not available for this account.');
          if (upstream.status === 503) throw new ApiError(503, 'The StackHub models gateway is unavailable.');
        }
        const status = upstream.status === 429 ? 429 : [400, 413, 422].includes(upstream.status) ? 400 : 502;
        throw new ApiError(status, status === 429 ? 'The model provider rate limited this request.' : 'The model provider rejected this request.');
      }
      const streaming = body.stream === true;
      const contentType = upstream.headers.get('content-type') ?? '';
      if (!upstream.body || !(streaming ? /^text\/event-stream\b/.test(contentType) : /^application\/json\b/.test(contentType))) {
        await upstream.body?.cancel();
        throw new ApiError(502, 'Unexpected response from the model provider.');
      }
      const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model: body.model };
      if (anthropic && !streaming) return json(res, 200, claudeReply(await upstream.json(), base));
      res.writeHead(200, { 'Content-Type': streaming ? 'text/event-stream' : 'application/json',
        ...(streaming && { 'X-Accel-Buffering': 'no' }) });
      if (anthropic) await claudeStream(upstream.body, res, base, body.stream_options?.include_usage === true);
      else await pipeline(Readable.fromWeb(upstream.body), res, { signal });
    } catch (failure) {
      if (res.destroyed) return;
      const { status, message } = failure instanceof ApiError ? failure : new ApiError(502, 'The model request could not be completed.');
      if (!res.headersSent) json(res, status, nativePath ? { error: message } : errorBody(status, message));
      else if (!res.writableEnded) {
        writeEvent(res, errorBody(status, message));
        res.end();
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createModelsService({ stackHubOrigin: process.env.MODELS_STACKHUB_ORIGIN,
    stackHubGateway: process.env.MODELS_STACKHUB_GATEWAY === '1',
    ollama: process.env.MODELS_OLLAMA === '1', allowOllamaPull: process.env.MODELS_OLLAMA_ALLOW_PULL === '1' })
    .listen(Number(process.env.MODELS_PORT || 8789), process.env.BIND_ADDRESS || process.env.MODELS_HOST || '127.0.0.1');
}
