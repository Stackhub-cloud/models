import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalOwner } from './local-owner.mjs';
import { createLocalConnect } from './local-connect.mjs';
import { createModelsService } from './server.mjs';
import { modelPreferences } from './model-preferences.mjs';

test('the shared Models block allows only its verified owner and drops access on logout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-sso-'));
  const origin = 'https://chat.microstacks.local', issuer = 'https://stackhub.example.test';
  const alice = 'a'.repeat(43), bob = 'b'.repeat(43);
  const file = token => join(directory, createHash('sha256').update(token).digest('hex') + '.json');
  for (const [token, name] of [[alice, 'alice'], [bob, 'bob']]) {
    await writeFile(file(token), JSON.stringify({ issuer, generation: 'one', subject: 'user_' + name, expires: Date.now() + 30_000 }));
  }
  await writeFile(join(directory, 'generation'), 'one');
  const owner = createLocalOwner({ sessions: directory, ownerFile: join(directory, 'owner'), issuer });
  const preferenceFile = join(directory, 'default-model');
  const preferences = modelPreferences(preferenceFile);
  let connected = false;
  const chatgpt = { localStatus: async () => ({ connected, status: 'idle' }),
    catalog: async () => connected ? [{ id: 'chatgpt/fixture' }] : [],
    complete: async (body, model, res) => res.end(JSON.stringify({ model, request: body.model })) };
  const browser = createLocalConnect({ origin, chatgpt, owner, preferences }).listen(0, '127.0.0.1');
  const models = createModelsService({ chatgpt, authorize: owner, preferences }).listen(0, '127.0.0.1');
  t.after(async () => {
    for (const server of [browser, models]) { server.close(); server.closeAllConnections(); }
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([once(browser, 'listening'), once(models, 'listening')]);
  const cookie = token => token && `__Host-stackhub_session=${token}`;
  const req = (path, token, server = browser, extra = {}) => new Promise((resolve, reject) => {
    const client = request({ hostname: '127.0.0.1', port: server.address().port, path, method: extra.method,
      headers: { Host: 'chat.microstacks.local', Cookie: cookie(token) || '', ...extra.headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks),
        { status: res.statusCode, headers: res.headers })));
    });
    client.on('error', reject);
    client.end(extra.body);
  });
  assert.equal((await req('/models/connect', '')).headers.get('location'), '/login');
  assert.equal((await req('/_models/local-ready', alice)).status, 409);
  assert.equal((await req('/models/connect?handoff=1', alice)).status, 200);
  assert.equal((await req('/_models/local-ready', alice)).status, 409);
  assert.equal((await req('/models/connect', bob)).status, 403);
  connected = true;
  const picker = await req('/models/connect?handoff=1', alice);
  assert.match(await picker.text(), /Default model/);
  assert.equal((await req('/_models/local-ready', alice)).status, 409);
  const browserCookie = picker.headers.get('set-cookie').split(';')[0];
  const choose = (token, model) => req('/models/connect/default', token, browser, { method: 'POST',
    headers: { Origin: origin, Cookie: `${cookie(token)}; ${browserCookie}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ model }).toString() });
  assert.equal((await choose(bob, 'chatgpt/fixture')).status, 403);
  assert.equal((await choose(alice, 'chatgpt/unavailable')).status, 400);
  assert.equal((await choose(alice, 'chatgpt/fixture')).headers.get('location'), '/login/complete');
  assert.equal(await modelPreferences(preferenceFile).read(), 'chatgpt/fixture');
  assert.equal((await req('/models/connect?handoff=1', alice)).headers.get('location'), '/login/complete');
  assert.equal((await req('/_models/local-ready', alice)).status, 204);
  assert.equal((await req('/v1/models', '', models, { headers: { 'X-StackHub-Subject': 'user_alice' } })).status, 401);
  assert.equal((await req('/v1/models', bob, models)).status, 403);
  assert.deepEqual((await (await req('/v1/models', alice, models)).json()).data.map(item => item.id), ['models/default', 'chatgpt/fixture']);
  const chat = await req('/v1/chat/completions', alice, models, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'models/default', messages: [{ role: 'user', content: 'Hi' }] }) });
  assert.deepEqual(await chat.json(), { model: 'fixture', request: 'chatgpt/fixture' });
  await rm(file(alice));
  assert.equal((await req('/v1/models', alice, models)).status, 401);
  await writeFile(join(directory, 'generation'), 'two');
  assert.equal((await req('/models/connect', bob)).headers.get('location'), '/login');
});
