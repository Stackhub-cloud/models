import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createModelsService } from './server.mjs';
import { createWebUISessions } from './webui-session.mjs';

const publicOrigin = 'https://models-webui.microstacks.local';
const issuer = 'https://stackhub.example.test';
const subject = letter => 'user_' + letter.repeat(64);
const modelGrant = letter => 'stack_models_' + letter.repeat(43);

test('stock WebUI forwards a verified Models session without a provider API key', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-webui-test-'));
  const ownerFile = join(directory, 'subject');
  t.after(() => rm(directory, { recursive: true, force: true }));
  let who = 'a';
  let revoked = [];
  const app = createWebUISessions({ publicOrigin, ownerFile, issuer, async fetcher(url, init) {
    const body = JSON.parse(init.body);
    switch (new URL(url).pathname) {
      case '/api/auth/stack/local/attempts':
        assert.match(body.challenge, /^[a-zA-Z0-9_-]{43}$/);
        assert.match(body.state, /^[a-zA-Z0-9_-]{43}$/);
        return Response.json({ attempt: body.state });
      case '/api/auth/stack/local/redeem':
        assert.equal(body.models, true);
        assert.equal(body.state, body.ticket);
        assert.match(body.verifier, /^[a-zA-Z0-9_-]{43}$/);
        return Response.json({ identity: { issuer, subject: subject(who) }, localOrigin: publicOrigin,
          modelSession: modelGrant(who) });
      case '/api/auth/stack/local/models-revoke':
        revoked.push(body.modelSession);
        return Response.json({ ok: true });
      default: throw new Error('Unexpected StackHub request');
    }
  } });
  const auth = app.auth.listen(0, '127.0.0.1');
  await once(auth, 'listening');
  const models = createModelsService({ stackHubOrigin: issuer, stackHubGateway: true, browserGrant: app.browserGrant, ollama: true,
    async fetcher(url, init) {
      if (url === 'http://127.0.0.1:11434/v1/models') return Response.json({ data: [{ id: 'local' }] });
      assert.equal(init.headers.Authorization, 'Bearer ' + modelGrant('a'));
      assert.equal(init.headers.Cookie, undefined);
      if (new URL(url).pathname === '/api/my-models/app/catalog') {
        return Response.json({ hostedChatGPT: true, connections: [
          { provider: 'anthropic', models: ['claude-test'] }, { provider: 'chatgpt', models: ['gpt-plan'] },
        ] });
      }
      assert.equal(new URL(url).pathname, '/api/my-models/app/chat/completions');
      assert.deepEqual(JSON.parse(init.body), { model: 'chatgpt/gpt-plan', messages: [{ role: 'user', content: 'Hello' }], stream: true });
      return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    } }).listen(0, '127.0.0.1');
  await once(models, 'listening');
  t.after(() => { for (const server of [auth, models]) { server.closeAllConnections(); server.close(); } });
  const root = `http://127.0.0.1:${auth.address().port}`;
  const ask = (path, cookie, extra = {}) => fetch(root + path, { redirect: 'manual', ...extra, headers: { cookie, ...extra.headers } });
  const openai = (cookie, authorization = '') => fetch(`http://127.0.0.1:${models.address().port}/v1/models`,
    { headers: { cookie, authorization } }).then(res => res.json());
  const start = async () => {
    const request = await ask('/login', '');
    assert.equal(request.status, 200);
    const html = await request.text();
    const attempt = request.headers.getSetCookie()[0].split(';')[0];
    const state = html.match(/name="attempt" value="([^"]+)"/)[1];
    return { attempt, state };
  };
  const complete = ({ attempt, state }, cookie = attempt) => ask('/login?ticket=' + state + '&state=' + state, cookie);
  assert.equal((await ask('/_models/check', '')).status, 303);
  const a = await start();
  assert.equal((await complete(a, '')).status, 401);
  const loggedIn = await complete(a);
  assert.equal(loggedIn.status, 303);
  assert.equal((await complete(a)).status, 401, 'the one-time ticket cannot be replayed');
  const session = loggedIn.headers.getSetCookie()[0].split(';')[0];
  const checked = await ask('/_models/check', session);
  assert.equal(checked.headers.get('x-stackhub-webui-user'), subject('a') + '@stackhub.local');
  assert.equal(await readFile(ownerFile, 'utf8'), subject('a'));
  const list = await openai(session);
  assert.deepEqual(list.data.map(item => item.id), ['ollama/local', 'anthropic/claude-test', 'chatgpt/gpt-plan']);
  assert.deepEqual((await openai('', 'Bearer ' + modelGrant('a'))).data.map(item => item.id), ['ollama/local']);
  assert.ok(!JSON.stringify(list).includes(modelGrant('a')));
  const speak = cookie => fetch(`http://127.0.0.1:${models.address().port}/v1/chat/completions`, {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/gpt-plan', messages: [{ role: 'user', content: 'Hello' }], stream: true }),
  });
  assert.equal((await speak('')).status, 401);
  assert.match(await (await speak(session)).text(), /data: \[DONE\]/);
  who = 'b';
  const b = await start();
  assert.equal((await complete(b)).status, 403);
  assert.deepEqual(revoked, [modelGrant('b')]);
  assert.equal((await ask('/api/v1/auths/signout', session, { method: 'POST', headers: { Origin: 'https://other.test' } })).status, 403);
  assert.equal((await ask('/api/v1/auths/signout', session, { method: 'POST', headers: { Origin: publicOrigin } })).status, 200);
  assert.deepEqual(revoked, [modelGrant('b'), modelGrant('a')]);
  assert.deepEqual((await openai(session)).data.map(item => item.id), ['ollama/local']);
});
