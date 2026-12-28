import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMultiUserModels } from './multi-user.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('checks app credentials and the live StackHub identity before opening a private user runtime', async t => {
  const root = await mkdtemp(join(tmpdir(), 'models-private-users-'));
  const sessions = join(root, 'sessions');
  await mkdir(sessions);
  await writeFile(join(sessions, 'generation'), 'test-current');
  const issuer = 'https://stackhub.example';
  const appKey = 'K'.repeat(43);
  const files = {};
  const dirs = [];
  const upstream = [];
  for (const key of ['A', 'B']) {
    const cookie = key.repeat(43);
    files[key] = join(sessions, hash(cookie) + '.json');
    await writeFile(files[key], JSON.stringify({ generation: 'test-current', issuer, subject: `user_${key}`, expires: Date.now() + 60_000 }));
  }
  const { api, shutdown } = createMultiUserModels({ origin: 'https://models.example', issuer, sessions,
    fetcher: async (url, options) => {
      const key = options.headers.Authorization.slice(-1);
      const model = 'gemini-' + key;
      if (new URL(url).pathname.endsWith('/models')) return Response.json({ data: [{ id: model }] });
      upstream.push(key);
      assert.equal(JSON.parse(options.body).model, model);
      return Response.json({ choices: [{ message: { content: key } }] });
    },
    directory: join(root, 'accounts'), appKey, makeChatGPT(directory) {
      dirs.push(directory);
      const key = ['A', 'B'].find(key => directory.endsWith(hash(JSON.stringify([issuer, `user_${key}`])) + '/codex'));
      return { catalog: async () => [{ id: 'chatgpt/' + key }], shutdown() {} };
    } });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(async () => { api.closeAllConnections(); api.close(); await shutdown(); await rm(root, { recursive: true, force: true }); });
  const call = (key, extra, model) => fetch(`http://127.0.0.1:${api.address().port}/v1/${model ? 'chat/completions' : 'models'}`, { headers: {
    authorization: 'Bearer ' + appKey, cookie: `__Host-stackhub_session=${key.repeat(43)}`,
    'x-stackhub-models-issuer': issuer, 'x-stackhub-models-subject': `user_${key}`, 'content-type': 'application/json', ...extra,
  }, ...(model && { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture' }] }) }) });
  const list = (key, extra) => call(key, extra);
  assert.equal((await list('A', { authorization: '' })).status, 401);
  assert.equal((await list('A', { 'x-stackhub-models-subject': 'user_B' })).status, 403);
  assert.deepEqual(dirs, []);
  for (const key of ['A', 'B', 'A']) {
    const response = await list(key);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map(item => item.id), ['chatgpt/' + key]);
  }
  assert.equal(new Set(dirs).size, 2);
  for (const key of ['A', 'B']) {
    const account = hash(JSON.stringify([issuer, `user_${key}`]));
    await writeFile(join(root, 'accounts', account, 'providers.json'), JSON.stringify({ gemini: { key: `fixture-${key}` } }));
  }
  assert.equal((await call('B', {}, 'gemini/gemini-A')).status, 404);
  assert.equal((await call('A', {}, 'gemini/gemini-B')).status, 404);
  assert.equal((await call('A', {}, 'edge/local')).status, 404);
  assert.deepEqual(upstream, []);
  assert.equal((await call('B', {}, 'gemini/gemini-B')).status, 200);
  assert.equal((await call('A', {}, 'gemini/gemini-A')).status, 200);
  assert.deepEqual(upstream, ['B', 'A']);
  await rm(files.A);
  assert.equal((await list('A')).status, 401);
  assert.equal((await list('B')).status, 200);
});
