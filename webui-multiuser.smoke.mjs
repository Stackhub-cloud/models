import assert from 'node:assert/strict';

const endpoint = new URL(process.argv[2]);
const origin = 'https://chat-multi.microstacks.local';

function browser(letter) {
  const cookies = new Map([['__Host-stackhub_session', letter.repeat(43)]]);
  return async (path, body, type = 'json', overrides = {}, stackSession = letter) => {
    const form = type === 'form';
    const scopedCookies = new Map(cookies);
    scopedCookies.set('__Host-stackhub_session', stackSession.repeat(43));
    const response = await fetch(new URL(path, endpoint), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
      headers: { cookie: Array.from(scopedCookies, ([k, v]) => `${k}=${v}`).join('; '), origin,
        ...(body !== undefined && { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' }), ...overrides },
      ...(body !== undefined && { body: form ? new URLSearchParams(body) : JSON.stringify(body) }),
    });
    for (const header of response.headers.getSetCookie()) {
      const [key, value] = header.split(';', 1)[0].split('=', 2);
      cookies.set(key, value);
    }
    return response;
  };
}

const alice = browser('A'), bob = browser('B'), carol = browser('C');
for (const [visit, account] of [[alice, 'A'], [bob, 'B'], [carol, 'C']]) {
  assert.equal((await visit('/models/connect')).status, 200);
  if (account !== 'C') {
    const connected = await visit('/models/connect/provider/gemini', { key: `fixture-${account}` }, 'form');
    assert.equal(connected.status, 303);
    const model = `gemini/gemini-${account === 'A' ? 'alice' : 'bob'}`;
    assert.ok((await (await visit('/models/connect')).text()).includes(`value="${model}" checked required`));
    const selected = await visit('/models/connect/default', { model }, 'form');
    assert.equal(selected.status, 303);
  } else assert.equal((await visit('/models/connect/skip', {}, 'form')).status, 303);
  const login = await visit('/api/v1/auths/signin', { email: 'fixture@example.test', password: 'fixture-only' });
  assert.equal(login.status, 200, `Open WebUI sign-in for ${account}`);
  assert.equal((await login.json()).role, account === 'A' ? 'admin' : 'user');
}

for (const path of ['/api/models', '/openai/models']) {
  for (let i = 0; i < 2; i++) {
    const catalogs = await Promise.all([alice, bob, carol].map(async visit => {
      const response = await visit(path);
      assert.equal(response.status, 200);
      const { data } = await response.json();
      return data.map(item => item.id).sort();
    }));
    assert.deepEqual(catalogs, [['gemini/gemini-alice', 'models/default'], ['gemini/gemini-bob', 'models/default'], []], path);
  }
}

const chat = (visit, model, stream = false) => visit('/api/chat/completions', { model, stream, messages: [{ role: 'user', content: 'Fixture prompt' }] });
for (const [visit, label, other] of [[alice, 'alice', 'bob'], [bob, 'bob', 'alice']]) {
  const direct = await chat(visit, `gemini/gemini-${label}`);
  assert.equal(direct.status, 200, `${label}: ${direct.status !== 200 ? await direct.text() : ''}`);
  assert.match(await direct.text(), new RegExp(`answer from ${label}`));
  const streamed = await chat(visit, 'models/default', true);
  assert.equal(streamed.status, 200);
  assert.match(await streamed.text(), new RegExp(`answer from ${label}`));
  const blocked = await chat(visit, `gemini/gemini-${other}`);
  assert.ok([400, 403, 404].includes(blocked.status), `${label} could not call the other user's model`);
}
assert.ok([400, 403, 404].includes((await chat(carol, 'gemini/gemini-alice')).status));
const changed = await alice('/api/models', undefined, 'json', { 'x-stackhub-models-subject': 'user_B', 'x-stackhub-subject': 'user_B' });
assert.equal(changed.status, 200);
assert.deepEqual((await changed.json()).data.map(item => item.id).sort(), ['gemini/gemini-alice', 'models/default']);
const switched = await alice('/api/models', undefined, 'json', {}, 'B');
assert.equal(switched.status, 401, 'a mismatched Open WebUI and StackHub session must be refused');
console.log('One Open WebUI: Alice and Bob saw and called only their own models, used separate defaults, and Carol saw no models.');

assert.equal((await alice('/models/connect/start', {}, 'form')).status, 303);
let connected = false;
for (let i = 0; i < 40; i++) {
  const state = await (await alice('/models/connect/status')).json();
  if (state.connected) { connected = true; break; }
  await new Promise(resolve => setTimeout(resolve, 50));
}
assert.ok(connected, 'fixture ChatGPT device login completed');
const model = 'chatgpt/chat-test';
const recover = () => alice('/api/chat/completions', { model, stream: true, messages: [
  { role: 'user', content: 'Hello chat' },
  { role: 'assistant', content: null },
  { role: 'user', content: 'Recover from a failed reply' },
] });
for (const reply of await Promise.all([recover(), recover()])) {
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /Hello from Codex/);
}
console.log('Overlapping ChatGPT requests and a follow-up after a failed reply both succeeded.');
