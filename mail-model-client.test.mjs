import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createMailModelClient } from './mail-model-client.mjs';

test('mail uses the private model credential, never browser headers', async t => {
  const credential = 'a'.repeat(43);
  let calls = 0;
  const models = createServer(async (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, 'Bearer ' + credential);
    assert.equal(req.headers.cookie, undefined);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST') assert.equal(JSON.parse(Buffer.concat(chunks)).model, 'models/default');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  }).listen(0, '127.0.0.1');
  await once(models, 'listening');
  const app = createMailModelClient({ port: models.address().port, readKey: async () => credential }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { for (const server of [app, models]) { server.closeAllConnections(); server.close(); } });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { Cookie: 'private=never-forward', Authorization: 'ignored', 'Content-Type': 'application/json' };
  assert.equal((await fetch(url + '/v1/models', { headers })).status, 200);
  const chat = await fetch(url + '/v1/chat/completions', { method: 'POST', headers, body: '{"model":"models/default"}' });
  assert.deepEqual(await chat.json(), { ok: true });
  assert.equal((await fetch(url + '/models/connect', { headers })).status, 404);
  assert.equal(calls, 2);
});
