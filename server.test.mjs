import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createModelsService } from './server.mjs';

const issuer = 'https://stackhub.test';
const bearer = char => 'Bearer stack_models_' + char.repeat(43);
const sse = (events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  { headers: { 'Content-Type': 'text/event-stream' } });
const messages = [{ role: 'user', content: 'private prompt' }];
const anthropic = 'anthropic/claude-test';

test('OpenAI interface isolates two callers of a single Models service', async t => {
  const accounts = new Map([
    [bearer('a'), { openai: 'gpt-test', anthropic: 'claude-test' }],
    [bearer('b'), { gemini: 'gemini-test' }],
  ]);
  const keys = { openai: 'key-openai', anthropic: 'key-anthropic', gemini: 'key-gemini' };
  const received = [];
  const app = createModelsService({ stackHubOrigin: issuer, fetcher: async (url, init) => {
    const request = new Request(url, init);
    const body = await request.json();
    assert.equal(request.redirect, 'error');
    if (request.url.startsWith(issuer + '/')) {
      const account = accounts.get(request.headers.get('authorization'));
      if (!account) return new Response(null, { status: 401 });
      if (request.url.endsWith('/catalog')) {
        assert.deepEqual(body, {});
        return Response.json({ connections: Object.entries(account).map(([provider, model]) => ({ provider, models: [model] })) });
      }
      assert.ok(!('messages' in body) && !('input' in body));
      assert.deepEqual(Object.keys(body).sort(), ['model', 'provider']);
      if (body.model !== account[body.provider]) return new Response(null, { status: 404 });
      return Response.json({ apiKey: keys[body.provider] });
    }
    received.push(request.url);
    if (request.url === 'https://api.anthropic.com/v1/messages') {
      assert.equal(request.headers.get('x-api-key'), keys.anthropic);
      assert.equal(request.headers.get('authorization'), null);
      assert.equal(body.model, 'claude-test');
      assert.equal(body.system, 'Keep it brief.');
      assert.equal(body.messages[0].content[0].text, 'private prompt');
      assert.equal(body.tools[0].name, 'search');
      if (!body.stream) return Response.json({
        content: [{ type: 'text', text: 'Claude reply' }, { type: 'tool_use', id: 'tool1', name: 'search', input: { query: 'hello' } }],
        stop_reason: 'tool_use', usage: { input_tokens: 2, output_tokens: 3 },
      });
      return sse([
        { type: 'message_start', message: { usage: { input_tokens: 2 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude reply' } },
        { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool1', name: 'search', input: {} } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query":' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"hello"}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]);
    }
    if (request.url === 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions') {
      assert.equal(request.headers.get('authorization'), 'Bearer ' + keys.gemini);
      assert.deepEqual(body, { model: 'gemini-test', messages });
      return Response.json({ choices: [{ message: { content: 'Gemini reply' } }] });
    }
    assert.equal(request.headers.get('authorization'), 'Bearer ' + keys.openai);
    assert.equal(body.model, 'gpt-test');
    if (request.url === 'https://api.openai.com/v1/responses') {
      assert.equal(body.store, false);
      assert.equal(body.input, 'private prompt');
      return Response.json({ output: [{ content: [{ text: 'OpenAI response' }] }] });
    }
    assert.equal(request.url, 'https://api.openai.com/v1/chat/completions');
    return Response.json({ choices: [{ message: { content: 'OpenAI reply' } }] });
  } }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = 'http://127.0.0.1:' + app.address().port;
  const get = (path, authorization = '') => fetch(base + path, { headers: { authorization } });
  const post = (path, authorization, body) => fetch(base + '/v1/' + path, {
    method: 'POST', headers: { authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const chat = (authorization, model, extra = {}) => post('chat/completions', authorization, { model, messages, ...extra });
  assert.equal((await get('/healthz')).status, 204);
  assert.equal((await get('/v1/models')).status, 401);
  assert.equal((await get('/v1/models', bearer('c'))).status, 401);
  const data = async auth => (await (await get('/v1/models', auth)).json()).data.map(item => item.id);
  assert.deepEqual(await data(bearer('a')), ['openai/gpt-test', anthropic]);
  assert.deepEqual(await data(bearer('b')), ['gemini/gemini-test']);
  assert.equal((await chat(bearer('b'), 'openai/gpt-test')).status, 404);
  assert.equal((await chat(bearer('a'), 'gemini/gemini-test')).status, 404);
  assert.equal(received.length, 0);
  const openai = await chat(bearer('a'), 'openai/gpt-test');
  assert.equal((await openai.json()).choices[0].message.content, 'OpenAI reply');
  const gemini = await chat(bearer('b'), 'gemini/gemini-test');
  assert.equal((await gemini.json()).choices[0].message.content, 'Gemini reply');
  const response = await post('responses', bearer('a'), { model: 'openai/gpt-test', input: 'private prompt' });
  assert.equal((await response.json()).output[0].content[0].text, 'OpenAI response');
  const extra = { messages: [{ role: 'system', content: 'Keep it brief.' }, ...messages],
    tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }] };
  const plain = await chat(bearer('a'), anthropic, extra);
  const reply = await plain.json();
  assert.equal(reply.choices[0].message.tool_calls[0].function.arguments, '{"query":"hello"}');
  assert.equal(reply.usage.total_tokens, 5);
  const stream = await chat(bearer('a'), anthropic, { ...extra, stream: true, stream_options: { include_usage: true } });
  const wire = await stream.text();
  assert.match(wire, /Claude reply/);
  assert.match(wire, /"finish_reason":"tool_calls"/);
  assert.match(wire, /"total_tokens":5/);
  assert.ok(wire.endsWith('data: [DONE]\n\n'));
  assert.ok(!wire.includes(keys.anthropic) && !wire.includes(bearer('a')));
  assert.equal(received.length, 5);
  accounts.delete(bearer('a'));
  assert.equal((await chat(bearer('a'), anthropic, extra)).status, 401);
});

test('unchanged Ollama and OpenAI clients share a local backend and download policy', async t => {
  const installed = new Set(['acme/existing:1']);
  const received = [];
  let offline = false;
  const backend = async (url, init) => {
    const req = new Request(url, init);
    const { origin, pathname } = new URL(req.url);
    received.push(req.method + ' ' + pathname);
    assert.equal(origin, 'http://127.0.0.1:11434', 'local requests never reach any cloud host');
    assert.equal(req.headers.get('authorization'), null);
    assert.equal(req.headers.get('cookie'), null);
    if (offline) throw new Error('Ollama disconnected');
    if (pathname === '/api/version') return Response.json({ version: '0.32.5' });
    if (pathname === '/api/tags') return Response.json({ models: [...installed].map(name => ({ name })) });
    if (pathname === '/v1/models') return Response.json({ data: [...installed, 'external:cloud'].map(id => ({ id, created: 42 })) });
    const body = await req.json();
    if (pathname === '/api/pull') {
      assert.deepEqual(body, { model: 'smollm2:135m' });
      installed.add(body.model);
      return new Response('{"status":"pulling"}\n{"status":"success"}\n', { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    if (!installed.has(body.model)) return Response.json({ error: 'not installed' }, { status: 404 });
    assert.equal(body.messages[0].content, 'local only');
    if (pathname === '/api/chat') return new Response('{"message":{"content":"local reply"},"done":true}\n',
      { headers: { 'Content-Type': 'application/x-ndjson' } });
    assert.equal(pathname, '/v1/chat/completions');
    return sse([{ choices: [{ delta: { content: 'local reply' } }] }]);
  };
  async function start(allowOllamaPull) {
    const server = createModelsService({ ollama: true, allowOllamaPull, fetcher: backend }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = 'http://127.0.0.1:' + server.address().port;
    return (path, body, headers) => fetch(base + path, body === undefined ? { headers } : {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
  }
  const disabled = await start(false);
  const forbidden = await disabled('/api/pull', { model: 'smollm2:135m' });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: 'Model downloads are disabled for this stack.' });
  assert.deepEqual(received, []);

  const request = await start(true);
  assert.deepEqual(await (await request('/api/version')).json(), { version: '0.32.5' });
  assert.deepEqual(await (await request('/api/tags')).json(), { models: [{ name: 'acme/existing:1' }] });
  const list = async () => (await (await request('/v1/models', undefined, { Authorization: 'Bearer ollama' })).json()).data.map(m => m.id);
  assert.deepEqual(await list(), ['ollama/acme/existing:1']);
  assert.equal((await request('/api/pull', { model: 'smollm2:135m', insecure: true })).status, 400);
  assert.equal((await request('/api/pull', { model: '127.0.0.1:9000/namespace/model' })).status, 400);
  assert.equal((await request('/api/pull', { model: 'localhost/model' })).status, 400);
  assert.equal((await request('/api/pull', { model: 'external:cloud' })).status, 400);
  assert.equal((await request('/api/delete', { model: 'acme/existing:1' })).status, 404);
  const pull = await request('/api/pull', { model: '', name: 'smollm2:135m', username: '', password: '' },
    { Cookie: 'private=session', Authorization: 'Bearer ollama' });
  assert.equal(pull.headers.get('content-type'), 'application/x-ndjson');
  assert.equal(await pull.text(), '{"status":"pulling"}\n{"status":"success"}\n');
  assert.deepEqual(await list(), ['ollama/acme/existing:1', 'ollama/smollm2:135m']);
  const prompt = { messages: [{ role: 'user', content: 'local only' }], stream: true };
  const native = await request('/api/chat', { ...prompt, model: 'smollm2:135m' });
  assert.equal(native.headers.get('content-type'), 'application/x-ndjson');
  assert.match(await native.text(), /local reply/);
  const compat = await request('/v1/chat/completions', { ...prompt, model: 'ollama/acme/existing:1' });
  assert.equal(compat.headers.get('content-type'), 'text/event-stream');
  assert.match(await compat.text(), /local reply/);
  assert.equal((await request('/v1/chat/completions', { ...prompt, model: 'ollama/new-model' })).status, 404);
  assert.equal(received.filter(path => path === 'POST /api/pull').length, 1, 'chat does not automatically download');
  offline = true;
  assert.equal((await request('/v1/chat/completions', { ...prompt, model: 'ollama/smollm2:135m' })).status, 503);
  assert.deepEqual(await list(), []);
});

test('a mixed endpoint shows cloud models only with a grant and never falls back on failure', async t => {
  let localOnline = true;
  const calls = [];
  const gateway = createModelsService({ ollama: true, stackHubOrigin: issuer, fetcher: async (url, init) => {
    const addr = new URL(url);
    calls.push(addr.hostname + addr.pathname);
    if (addr.hostname === '127.0.0.1') {
      assert.equal(init.headers, undefined);
      if (!localOnline) throw new Error('Ollama disconnected');
      return Response.json({ data: [{ id: 'qwen3:8b' }] });
    }
    assert.equal(addr.href, issuer + '/api/my-models/app/catalog');
    assert.equal(init.headers.Authorization, bearer('a'));
    return Response.json({ connections: [{ provider: 'openai', models: ['gpt-test'] }] });
  } }).listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const base = 'http://127.0.0.1:' + gateway.address().port;
  const list = async headers => (await (await fetch(base + '/v1/models', { headers })).json()).data.map(model => model.id);
  assert.deepEqual(await list(), ['ollama/qwen3:8b']);
  assert.deepEqual(calls, ['127.0.0.1/v1/models']);
  assert.deepEqual(await list({ Authorization: bearer('a') }), ['ollama/qwen3:8b', 'openai/gpt-test']);
  localOnline = false;
  assert.deepEqual(await list({ Authorization: bearer('a') }), ['openai/gpt-test']);
  const before = calls.length;
  const chat = await fetch(base + '/v1/chat/completions', {
    method: 'POST', headers: { Authorization: bearer('a'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'ollama/qwen3:8b', messages }),
  });
  assert.equal(chat.status, 503);
  assert.deepEqual(calls.slice(before), ['127.0.0.1/v1/chat/completions']);
});
