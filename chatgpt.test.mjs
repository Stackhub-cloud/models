import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatGPT } from './chatgpt.mjs';
import { createModelsService } from './server.mjs';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const browserOrigin = 'http://127.0.0.1:14555';
const clientId = 'oaiapp_test';
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(payload) {
  const input = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode(payload);
  return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
}
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}
const sse = (...events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''),
  { headers: { 'Content-Type': 'text/event-stream' } });

test('register, list only entitled models, chat, refresh once, and disconnect', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-chatgpt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let time = Date.now();
  let authorization;
  let scope = scopes;
  let identity = 'test-user';
  let exchange = 0;
  let refresh = 0;
  let revoke = 0;
  let requests = 0;
  let failStream = false;
  let denyRefresh = false;
  let invalidNonce = false;
  const fetcher = async (endpoint, init) => {
    assert.equal(init.redirect, 'error');
    const { body } = init;
    if (endpoint === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    if (endpoint === issuer + '/.well-known/openid-configuration') return Response.json({ revocation_endpoint: issuer + '/oauth/revoke' });
    if (endpoint === issuer + '/oauth/revoke') {
      assert.equal(body.get('client_id'), clientId);
      assert.equal(body.get('token'), 'refresh-' + refresh);
      revoke++;
      return new Response('');
    }
    if (endpoint === issuer + '/api/accounts/oauth/token') {
      assert.equal(body.get('client_id'), clientId);
      assert.equal(body.get('resource'), resource);
      assert.equal(body.has('client_secret'), false);
      if (body.get('grant_type') === 'refresh_token') {
        assert.equal(body.get('refresh_token'), 'refresh-' + refresh);
        assert.equal(body.has('scope'), false);
        if (denyRefresh) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        refresh++;
        return Response.json({ access_token: 'access-' + refresh, refresh_token: 'refresh-' + refresh, expires_in: 3600,
          token_type: 'Bearer' });
      }
      exchange++;
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('code'), 'test-code');
      assert.equal(body.get('redirect_uri'), authorization.get('redirect_uri'));
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), authorization.get('code_challenge'));
      const iat = Math.floor(time / 1000);
      return Response.json({ access_token: 'access-' + refresh, refresh_token: 'refresh-' + refresh, expires_in: 3600,
        token_type: 'Bearer', scope, id_token: jwt({ aud: clientId, sub: identity, iss: issuer, exp: iat + 60, iat,
          nonce: invalidNonce ? 'invalid' : authorization.get('nonce'), email: 'alice@example.test', email_verified: true }) });
    }
    assert.equal(init.headers.Authorization, 'Bearer access-' + refresh);
    if (endpoint === resource + '/models') return Response.json({ models: [
      { slug: 'test-sol', display_name: 'Test Sol', visibility: 'list' },
      { slug: 'hidden', visibility: 'hide' },
    ] });
    assert.equal(endpoint, resource + '/responses');
    requests++;
    assert.deepEqual(JSON.parse(body), { model: 'test-sol', store: false, stream: true, input: [
      { role: 'developer', content: 'Be brief' }, { role: 'user', content: 'Hello' },
    ] });
    return sse({ type: 'response.output_text.delta', delta: 'Hello there' }, failStream ? { type: 'response.failed' } :
      { type: 'response.completed', response: { usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } } });
  };
  const options = { origin: browserOrigin, directory, fetcher, now: () => time };
  const plan = await createChatGPT(options);
  const page = await listen(t, plan.browser);
  const api = await listen(t, createModelsService({ chatgpt: plan }));
  const connect = '/models/connect';
  const browser = (path, opts) => new Promise((resolve, reject) => {
    const req = request(page + path, { ...opts, headers: { Host: '127.0.0.1:14555', ...opts?.headers } }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers }));
      } catch (error) { reject(error); }
    });
    req.on('error', reject).end();
  });
  const begin = () => browser(connect, { method: 'POST', headers: { Origin: browserOrigin } });
  async function start(expected) {
    const res = await begin();
    assert.equal(res.status, 303);
    const url = new URL(res.headers.get('location'));
    assert.equal(url.origin + url.pathname, issuer + '/api/accounts/authorize');
    authorization = url.searchParams;
    assert.equal(authorization.get('client_id'), expected);
    assert.equal(authorization.get('redirect_uri'), browserOrigin + '/auth/callback');
    assert.equal(authorization.get('resource'), resource);
    assert.equal(authorization.get('scope'), scopes);
    assert.equal(authorization.get('code_challenge_method'), 'S256');
    assert.ok(authorization.get('ext_agent_host_id').startsWith('urn:uuid:'));
    assert.equal(authorization.has('agent_name_hint'), expected === 'dynamic_agent_client');
    return { cookie: res.headers.get('set-cookie').split(';')[0],
      path: '/auth/callback?' + new URLSearchParams({ code: 'test-code', state: authorization.get('state'),
        ...(expected === 'dynamic_agent_client' && { client_id: clientId }) }) };
  }
  const list = () => fetch(api + '/v1/models').then(async res => ({ status: res.status, body: await res.json() }));
  const chat = (extra = {}) => fetch(api + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'chatgpt/test-sol', messages: [{ role: 'system', content: 'Be brief' },
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] }], ...extra }) });

  assert.equal((await fetch(page + connect)).status, 403);
  assert.equal((await browser(connect, { method: 'POST', headers: { Origin: 'http://example.test' } })).status, 403);
  assert.deepEqual((await list()).body.data, []);
  assert.equal((await chat()).status, 401);
  const first = await start('dynamic_agent_client');
  const hostId = authorization.get('ext_agent_host_id');
  assert.equal((await browser(first.path)).status, 400);
  assert.equal(exchange, 0);
  assert.equal((await browser(first.path, { headers: { Cookie: first.cookie } })).status, 303);
  assert.equal((await browser(first.path, { headers: { Cookie: first.cookie } })).status, 400);
  assert.equal(exchange, 1);
  assert.match(await (await browser(connect)).text(), /Connected as alice@example.test/);
  const credentialPath = join(directory, 'chatgpt.json');
  assert.equal((await stat(credentialPath)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(credentialPath, 'utf8')).hostId, hostId);
  assert.deepEqual((await list()).body.data, [{ id: 'chatgpt/test-sol', name: 'Test Sol', object: 'model', created: 0, owned_by: 'chatgpt' }]);
  const reply = await (await chat({ max_tokens: 128, temperature: 0.2 })).json();
  assert.equal(reply.choices[0].message.content, 'Hello there');
  assert.equal(reply.usage.total_tokens, 5);
  const stream = await (await chat({ stream: true, stream_options: { include_usage: true } })).text();
  assert.match(stream, /"content":"Hello there"/);
  assert.match(stream, /"total_tokens":5/);
  assert.match(stream, /data: \[DONE\]/);
  assert.equal(requests, 2);
  assert.equal((await chat({ tools: [{ type: 'function' }] })).status, 400);
  failStream = true;
  assert.equal((await chat()).status, 502);
  const failed = await (await chat({ stream: true })).text();
  assert.match(failed, /"error":/);
  assert.doesNotMatch(failed, /\[DONE\]/);
  failStream = false;

  time += 3_590_000;
  assert.deepEqual((await Promise.all([list(), list(), list()])).map(result => result.status), [200, 200, 200]);
  assert.equal(refresh, 1);
  const reloaded = await createChatGPT(options);
  assert.deepEqual(await reloaded.catalog(new AbortController().signal), (await list()).body.data);
  assert.equal(JSON.parse(await readFile(credentialPath, 'utf8')).account.refresh, 'refresh-1');
  const resume = await start(clientId);
  assert.equal(authorization.get('ext_agent_host_id'), hostId);
  identity = 'different-user';
  assert.equal((await browser(resume.path, { headers: { Cookie: resume.cookie } })).status, 502);
  identity = 'test-user';
  invalidNonce = true;
  const tampered = await start(clientId);
  assert.equal((await browser(tampered.path, { headers: { Cookie: tampered.cookie } })).status, 502);
  invalidNonce = false;
  scope = 'openid profile email offline_access';
  const noGrant = await start(clientId);
  assert.equal((await browser(noGrant.path, { headers: { Cookie: noGrant.cookie } })).status, 403);
  assert.equal((await list()).body.data.length, 1);
  const disconnected = await browser('/models/disconnect', { method: 'POST', headers: { Origin: browserOrigin } });
  assert.equal(disconnected.status, 303);
  assert.equal(revoke, 1);
  assert.deepEqual((await list()).body.data, []);
  assert.equal(JSON.parse(await readFile(credentialPath, 'utf8')).account.access, undefined);
  scope = scopes;
  const again = await start(clientId);
  assert.equal((await browser(again.path, { headers: { Cookie: again.cookie } })).status, 303);
  time += 3_700_000;
  denyRefresh = true;
  assert.equal((await chat()).status, 401);
  assert.deepEqual((await list()).body.data, []);
});
