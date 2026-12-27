import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexDevice } from './codex-device.mjs';
import { createLocalConnect } from './local-connect.mjs';
import { createModelsService } from './server.mjs';

test('local ChatGPT prompts once, waits for the same browser, and survives replacement', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-local-'));
  const origin = 'http://127.0.0.1:14555';
  const runtimes = [], servers = [];
  t.after(async () => {
    for (const runtime of runtimes) runtime.shutdown();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    await rm(directory, { force: true, recursive: true });
  });
  function makePlan() {
    const runtime = createCodexDevice({ directory, local: true, binary: process.execPath,
      binaryArgs: [fileURLToPath(new URL('./codex-device.fixture.mjs', import.meta.url)), 'fixture-local'],
      fetcher() { assert.fail('local login must never use a StackHub relay'); },
    });
    runtimes.push(runtime);
    return runtime;
  }
  const plan = makePlan();
  let browser;
  async function listen(server) {
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    return server;
  }
  const server = await listen(createLocalConnect({ origin, chatgpt: plan }));
  const connect = '/models/connect';
  const visit = (path, { method = 'GET', cookie = browser, host = '127.0.0.1:14555', from = origin } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.address().port, path, method,
        headers: { Host: host, ...(cookie && { Cookie: cookie }), ...(method === 'POST' && { Origin: from }) },
      }, res => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });

  assert.equal((await visit('/_models/local-ready')).headers.location, connect);
  assert.equal((await visit(connect, { host: 'outside.invalid' })).status, 403);
  const page = await visit(connect);
  browser = page.headers['set-cookie'][0].split(';')[0];
  assert.match(page.body, /Continue with ChatGPT/);
  assert.equal(page.headers['referrer-policy'], 'same-origin');
  assert.equal((await visit(connect + '/start', { method: 'POST', from: 'null' })).status, 403);
  assert.equal((await visit(connect + '/start', { method: 'POST', from: 'http://outside.invalid' })).status, 403);
  const skip = await visit(connect + '/skip', { method: 'POST' });
  assert.equal((await visit('/_models/local-ready', { cookie: skip.headers['set-cookie'][0].split(';')[0] })).status, 204);
  assert.equal((await visit(connect + '/start', { method: 'POST' })).status, 303);
  const code = await visit(connect);
  assert.match(code.body, /TEST-CODE/);
  assert.match(code.body, /https:\/\/auth.openai.com\/codex\/device/);
  assert.doesNotMatch((await visit(connect, { cookie: '' })).body, /TEST-CODE/);
  assert.doesNotMatch((await visit(connect + '/status')).body, /TEST-CODE/);
  const until = Date.now() + 4000;
  while ((await visit('/_models/local-ready')).status !== 204 && Date.now() < until) await delay(50);
  assert.equal((await visit('/_models/local-ready')).status, 204);
  plan.shutdown();

  const restored = makePlan();
  assert.equal((await restored.localStatus()).connected, true);
  const models = await listen(createModelsService({ chatgpt: restored }));
  const api = `http://127.0.0.1:${models.address().port}/v1`;
  const catalog = await (await fetch(api + '/models')).json();
  assert.deepEqual(catalog.data.map(item => item.id), ['chatgpt/chat-test']);
  const tools = [{ type: 'function', function: { name: 'web_search', description: 'Optional Open WebUI tool',
    parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  const chat = patch => fetch(api + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/chat-test', messages: [{ role: 'user', content: 'Hello chat' }], tools, ...patch }) });
  const required = await chat({ tool_choice: 'required' });
  assert.equal(required.status, 400);
  assert.match((await required.json()).error.message, /required tool/);
  const attachment = await chat({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'unused' } }] }] });
  assert.equal(attachment.status, 400);
  const reply = await chat({});
  assert.equal((await reply.json()).choices[0].message.content, 'Hello from Codex');
  const logoutDeadline = Date.now() + 4000;
  while (true) {
    try { await restored.localAction('disconnect'); break; }
    catch (error) {
      if (error.status !== 409 || Date.now() >= logoutDeadline) throw error;
      await delay(25);
    }
  }
  assert.equal((await makePlan().localStatus()).connected, false);
});
