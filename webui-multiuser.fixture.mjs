import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createCodexDevice } from './codex-device.mjs';
import { createMultiUserModels } from './multi-user.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const issuer = 'https://stackhub-oauth.onrender.com';
const host = 'chat-multi.microstacks.local';
const origin = 'https://' + host;
const sessions = '/tmp/stackhub-fixture-sessions';
const directory = '/tmp/stackhub-fixture-accounts';
const appKey = 'K'.repeat(43);
const cookieName = '__Host-stackhub_session';
const owners = Object.fromEntries(['A', 'B', 'C'].map(key => [key.repeat(43), 'user_' + key]));
await mkdir(sessions, { recursive: true });
await writeFile(sessions + '/generation', 'fixture');
for (const [token, subject] of Object.entries(owners)) {
  await writeFile(`${sessions}/${hash(token)}.json`, JSON.stringify({ issuer, subject, generation: 'fixture', expires: Date.now() + 2_400_000 }));
}

const models = createMultiUserModels({ origin, issuer, sessions, directory, appKey,
  makeChatGPT: directory => createCodexDevice({ directory, local: true, binary: process.execPath,
    binaryArgs: [fileURLToPath(new URL('./codex-device.fixture.mjs', import.meta.url)), 'fixture-local'] }),
  fetcher: async (url, options) => {
    url = new URL(url);
    assert.equal(url.origin, 'https://generativelanguage.googleapis.com');
    const tag = { 'Bearer fixture-A': 'alice', 'Bearer fixture-B': 'bob' }[options.headers.Authorization];
    assert.ok(tag, 'provider request uses the matching fixture credential');
    const model = `gemini-${tag}`;
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    assert.equal(JSON.parse(options.body).model, model);
    const reply = { id: 'fixture', object: 'chat.completion', model, created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content: `answer from ${tag}` }, finish_reason: 'stop' }] };
    if (JSON.parse(options.body).stream) return new Response('data: ' + JSON.stringify({ ...reply, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: `answer from ${tag}` }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json(reply);
  },
});
models.page.listen(18191, '127.0.0.1');
models.api.listen(18193, '127.0.0.1');

// Fixture equivalent of the Stack router: only authenticated session cookies create trusted headers.
createServer((req, res) => {
  const token = (req.headers.cookie ?? '').split(/;\s*/).find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const subject = owners[token];
  if (!subject) return res.writeHead(401).end();
  const headers = { ...req.headers, host, 'x-forwarded-proto': 'https',
    'x-stackhub-subject': subject, 'x-stackhub-issuer': issuer,
    'x-stackhub-webui-user': hash(JSON.stringify([issuer, subject])) + '@stackhub.local' };
  delete headers['x-stackhub-models-subject'];
  delete headers['x-stackhub-models-issuer'];
  const port = req.url.startsWith('/models/connect') ? 18191 : 8080;
  const upstream = request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
}).listen(15585, '0.0.0.0');
