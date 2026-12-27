import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexDevice } from './codex-device.mjs';
import { createModelsService } from './server.mjs';

test('ChatGPT device approval stays on the Models host and supports a normal app model picker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-codex-'));
  const issuer = 'https://stackhub.invalid';
  const grant = 'stack_models_' + 'a'.repeat(43);
  const seen = [];
  let command = { id: 'fixture-command', action: 'start' };
  const plan = createCodexDevice({ issuer, directory, binary: process.execPath,
    binaryArgs: [fileURLToPath(new URL('./codex-device.fixture.mjs', import.meta.url))],
    async fetcher(url, init) {
      assert.equal(url, issuer + '/api/my-models/app/device/chatgpt/poll');
      assert.equal(init.headers.Authorization, 'Bearer ' + grant);
      const body = JSON.parse(init.body);
      assert.match(body.device, /^[a-zA-Z0-9_-]{43}$/);
      assert.ok(!JSON.stringify(body).includes('Hello chat'), 'the relay never receives inference contents');
      if (body.result) seen.push(body.result);
      if (body.result?.id === command?.id) command = undefined;
      return Response.json({ command });
    },
  });
  t.after(async () => { plan.shutdown(); await rm(directory, { force: true, recursive: true }); });
  plan.attach(grant);
  const deadline = Date.now() + 12_000;
  while (!seen.some(item => item.status === 'connected') && Date.now() < deadline) await delay(50);
  assert.ok(seen.some(item => item.status === 'pending' && item.code === 'TEST-CODE'), 'cloud saw the verification code');
  assert.ok(seen.some(item => item.status === 'connected'), 'connection completed');
  const app = createModelsService({ chatgpt: plan, browserGrant: req => req.headers.cookie === 'fixture=ok' ? 'Bearer ' + grant : undefined })
    .listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const root = 'http://127.0.0.1:' + app.address().port + '/v1';
  const list = async headers => (await (await fetch(root + '/models', { headers })).json()).data;
  assert.deepEqual(await list({ Authorization: 'Bearer ' + grant }), []);
  assert.deepEqual((await list({ Cookie: 'fixture=ok' })).map(model => model.id), ['chatgpt/chat-test']);
  const chat = cookie => fetch(root + '/chat/completions', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ model: 'chatgpt/chat-test',
      stream: true, messages: [{ role: 'user', content: 'Hello chat' }] }) });
  assert.equal((await chat('')).status, 401);
  const response = await chat('fixture=ok');
  assert.equal(response.status, 200);
  const output = await response.text();
  assert.match(output, /Hello from Codex/);
  assert.match(output, /data: \[DONE\]/);
  const structured = await fetch(root + '/chat/completions', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'fixture=ok' },
    body: JSON.stringify({ model: 'chatgpt/chat-test', messages: [{ role: 'user', content: 'Hello chat with structured output' }],
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: {
        type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false,
      } } } }) });
  assert.equal(structured.status, 200);
  assert.match((await structured.json()).choices[0].message.content, /Hello from Codex/);

  const send = messages => fetch(root + '/chat/completions', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'fixture=ok' },
    body: JSON.stringify({ model: 'chatgpt/chat-test', stream: true, messages }) });
  const [recovered, parallel] = await Promise.all([send([
    { role: 'user', content: 'Hello chat' },
    { role: 'assistant', content: null },
    { role: 'assistant', content: [{ type: 'output_text', text: null }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Recover from a failed reply' }] },
  ]), chat('fixture=ok')]);
  for (const reply of [recovered, parallel]) {
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /Hello from Codex[\s\S]*data: \[DONE\]/);
  }
  const attachment = await send([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://fixture.invalid/image' } }] }]);
  assert.equal(attachment.status, 400);
});
