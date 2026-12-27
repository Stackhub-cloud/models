import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalConnect } from './local-connect.mjs';
import { modelPreferences } from './model-preferences.mjs';
import { createModelsService } from './server.mjs';
import { edgeHost, modelConnections, requestModelEndpoint } from './provider-connections.mjs';

test('connects providers locally, merges their catalog, chooses a default and can continue without one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'models-providers-'));
  const path = join(root, 'connections.json');
  const preferences = modelPreferences(join(root, 'default'));
  const calls = [];
  const key = 'fixture-secret-not-for-browser';
  let edgeReachable = false;
  const endpoints = {
    'api.openai.com': ['openai', 'gpt-test'], 'api.anthropic.com': ['anthropic', 'claude-test'],
    'generativelanguage.googleapis.com': ['gemini', 'gemini-test'], [edgeHost]: ['edge', 'local/test'],
  };
  const fetcher = async (url, options) => {
    url = new URL(url);
    const [provider, model] = endpoints[url.hostname];
    assert.equal(options.redirect, 'error');
    if (provider === 'edge') {
      assert.ok(['11434', '1234'].includes(url.port));
      assert.equal(options.headers.Authorization, undefined);
      if (!edgeReachable) return new Response(null, { status: 503 });
    } else if (provider === 'anthropic') {
      assert.equal(options.headers['x-api-key'], key);
      assert.equal(options.headers['anthropic-version'], '2023-06-01');
    } else assert.equal(options.headers.Authorization, 'Bearer ' + key);
    calls.push([provider, url.pathname]);
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: model, display_name: `${provider} display` }, { id: 'embedding-test' }] });
    assert.equal(JSON.parse(options.body).model, model);
    return provider === 'anthropic' ? Response.json({ content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn' }) : Response.json({ response: 'Hello' });
  };
  const connections = modelConnections(path, { fetcher });
  const chatgpt = { localStatus: async () => ({ connected: false, status: 'idle' }), catalog: async () => [] };
  const origin = 'http://127.0.0.1:19474';
  const page = createLocalConnect({ origin, chatgpt, preferences, connections }).listen(0, '127.0.0.1');
  const api = createModelsService({ preferences, modelConnections: connections, fetcher, acceptShortDefault: true }).listen(0, '127.0.0.1');
  await Promise.all([once(page, 'listening'), once(api, 'listening')]);
  t.after(async () => {
    for (const server of [page, api]) { server.closeAllConnections(); server.close(); }
    await rm(root, { recursive: true, force: true });
  });
  const flow = '/models/connect';
  let cookie = '';
  const visit = (path, data, from = origin) => new Promise((resolve, reject) => {
    const body = data ? new URLSearchParams(data).toString() : undefined;
    const req = request({ host: '127.0.0.1', port: page.address().port, path, method: data ? 'POST' : 'GET',
      headers: { Host: '127.0.0.1:19474', Cookie: cookie, ...(data && { Origin: from,
        'Content-Type': 'application/x-www-form-urlencoded' }) } }, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(parts),
        { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject);
    req.end(body);
  });
  const first = await visit(flow);
  cookie = first.headers.get('set-cookie').split(';')[0];
  const initial = await first.text();
  assert.match(initial, /Continue with ChatGPT/);
  assert.match(initial, /Connect Anthropic/);
  assert.match(initial, /Connect Google Gemini/);
  assert.match(initial, /Continue without a model/);
  assert.doesNotMatch(initial, /Connect local models|Local models|edge\/local\/test|provider\/openai|OpenAI API key/);
  edgeReachable = true;
  const reachable = await (await visit(flow)).text();
  assert.match(reachable, /Connect local models/);
  assert.match(reachable, /Continue without a model/, 'an available but unconnected server does not provide models');
  assert.doesNotMatch(reachable, /edge\/local\/test/, 'the user has not connected the available server yet');
  assert.equal((await visit(flow + '/provider/openai', { key }, 'https://outside.test')).status, 403);
  assert.equal((await visit(flow + '/provider/openai', { key })).status, 404);
  assert.equal((await visit(flow + '/provider/edge', { port: 'http://bad.test' })).status, 400);
  assert.ok(calls.every(([id]) => id === 'edge'));
  await connections.connect('openai', { key }); // Simulate an existing connection from an earlier version.
  for (const id of ['anthropic', 'gemini', 'edge']) {
    assert.equal((await visit(flow + '/provider/' + id, id === 'edge' ? { port: '1234' } : { key })).status, 303);
  }
  const html = await (await visit(flow)).text();
  assert.doesNotMatch(html, new RegExp(key));
  assert.match(html, /Existing OpenAI connection/);
  assert.match(html, /provider\/openai\/disconnect/);
  assert.match(html, /id="model-default"/);
  assert.equal((html.match(/ checked required/g) ?? []).length, 1, 'one default is selected when the catalog loads');
  assert.doesNotMatch(html, /Continue without a model/);
  assert.doesNotMatch(html, /action="\/models\/connect\/provider\/openai"/);
  for (const [id, model] of Object.values(endpoints)) assert.ok(html.includes(`${id}/${model}`));
  assert.doesNotMatch(html, /Continue to |DaMail|Inbox/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok(JSON.parse(await readFile(path, 'utf8')).openai);

  const base = `http://127.0.0.1:${api.address().port}/v1`;
  for (const [id, model] of Object.values(endpoints)) {
    assert.equal((await visit(flow + '/default', { model: `${id}/${model}` })).status, 303);
    assert.equal((await visit('/_models/local-ready')).status, 204);
    assert.ok((await (await visit(flow)).text()).includes(`value="${id}/${model}" checked required`));
    const catalog = (await (await fetch(base + '/models')).json()).data;
    assert.equal(catalog[0].id, 'models/default');
    assert.equal(catalog[0].owned_by, id);
    const result = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id === 'openai' ? 'default' : 'models/default', messages: [{ role: 'user', content: 'Hello' }] }) });
    assert.equal(result.status, 200);
  }
  edgeReachable = false;
  const lost = await (await visit(flow)).text();
  assert.doesNotMatch(lost, /Connect local models|Local models|edge\/local\/test/);
  assert.ok(!(await (await fetch(base + '/models')).json()).data.some(item => item.id.startsWith('edge/')));
  await visit(flow + '/provider/edge/disconnect', {});
  assert.equal((await visit('/_models/local-ready')).status, 303);
  assert.equal((await visit(flow + '/skip', {})).status, 303);
  assert.equal(await preferences.read(), undefined);
  assert.equal((await visit('/_models/local-ready')).status, 204);
  assert.ok(!(await (await fetch(base + '/models')).json()).data.some(item => item.id === 'models/default'));
  assert.ok(calls.some(([id, path]) => id === 'anthropic' && path === '/v1/messages'));
});

test('uses the older Sandbox alias only on edge DNS failure and preserves the requested Host', async () => {
  const url = `http://${edgeHost}:11434/v1/models`;
  const calls = [];
  const options = { redirect: 'error', headers: {} };
  assert.equal((await requestModelEndpoint(async (target, init) => {
    calls.push(target.hostname);
    if (calls.length === 1) throw new TypeError('DNS unavailable', { cause: { code: 'ENOTFOUND' } });
    assert.equal(init.headers.Host, `${edgeHost}:11434`);
    assert.equal(init.headers.Authorization, undefined);
    return new Response('{}');
  }, url, options, async () => [])).status, 200);
  assert.deepEqual(calls, [edgeHost, 'com.microstacks.edge.local']);
  await assert.rejects(requestModelEndpoint(async target => {
    assert.equal(target.hostname, edgeHost);
    throw new TypeError('Refused', { cause: { code: 'ECONNREFUSED' } });
  }, url, options), /Refused/);
  const attempts = [];
  await requestModelEndpoint(async (target, init) => {
    attempts.push(target.hostname);
    if (attempts.length < 3) throw new TypeError('DNS unavailable', { cause: { code: 'ENOTFOUND' } });
    assert.equal(init.headers.Host, `${edgeHost}:11434`);
    return new Response('{}');
  }, url, options, async host => host === edgeHost ? ['8.8.8.8'] : ['192.168.64.1']);
  assert.deepEqual(attempts, [edgeHost, 'com.microstacks.edge.local', '192.168.64.1']);
});
