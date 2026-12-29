import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexDevice } from './codex-device.mjs';
import { createModelsService } from './server.mjs';

test('trusted app receives Codex tool calls over HTTP and returns tool results without giving Models mailbox access', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'models-mail-tools-'));
  await mkdir(join(directory, 'account'));
  await writeFile(join(directory, 'account', 'auth.json'), '{}');
  const chatgpt = createCodexDevice({ directory, local: true, binary: process.execPath,
    binaryArgs: [fileURLToPath(new URL('./codex-tools.fixture.mjs', import.meta.url))] });
  const app = createModelsService({ chatgpt, toolClient: req => req.headers.authorization }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => { app.closeAllConnections(); app.close(); chatgpt.shutdown(); await rm(directory, { force: true, recursive: true }); });
  const url = `http://127.0.0.1:${app.address().port}/v1/chat/completions`;
  const messages = [{ role: 'user', content: 'Search my emails for Fixture invoice' }];
  const tools = ['search_emails', 'get_thread'].map(name => ({ type: 'function', function: { name,
    parameters: { type: 'object', properties: {} } } }));
  const send = (client, model = 'chatgpt/chat-test', stream = true, tool_choice) => fetch(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + client },
    body: JSON.stringify({ model, messages, stream, tools, tool_choice }), signal: AbortSignal.timeout(5000) });
  const namedTool = async (response, name) => {
    assert.equal(response.status, 200);
    const output = (await response.text()).split('\n').filter(l => /^data: \{/.test(l)).map(l => JSON.parse(l.slice(6)).choices[0]);
    const call = output.flatMap(c => c.delta.tool_calls ?? [])[0];
    assert.equal(call.function.name, name);
    assert.equal(output.at(-1).finish_reason, 'tool_calls');
    return { id: call.id, type: call.type, function: call.function };
  };
  const first = await namedTool(await send('mail'), 'search_emails');
  messages.push({ role: 'assistant', content: null, tool_calls: [first] },
    { role: 'tool', tool_call_id: 'wrong-id', content: '{"threadId":"fixture-mail"}' });
  assert.equal((await send('mail')).status, 409);
  messages.at(-1).tool_call_id = first.id;
  assert.equal((await send('another-client')).status, 409);
  assert.equal((await send('mail', 'chatgpt/different-model')).status, 409);
  const second = await namedTool(await send('mail'), 'get_thread');
  assert.notEqual(second.id, first.id);
  assert.equal((await send('mail')).status, 409, 'the first result cannot be replayed');
  messages.push({ role: 'assistant', content: null, tool_calls: [second] },
    { role: 'tool', tool_call_id: second.id, content: '{"threadId":"fixture-mail","subject":"Fixture invoice"}' });
  const final = await send('mail', 'chatgpt/chat-test', false);
  assert.equal(final.status, 200);
  assert.equal((await final.json()).choices[0].message.content, 'The fixture invoice was found.');
  assert.equal((await send('mail')).status, 409, 'the completed turn cannot be resumed');

  messages.splice(1);
  const summarySearch = await namedTool(await send('mail'), 'search_emails');
  messages.push({ role: 'assistant', content: null, tool_calls: [summarySearch] },
    { role: 'tool', tool_call_id: summarySearch.id, content: '{"threadId":"fixture-mail"}' });
  assert.equal((await send('another-client', 'chatgpt/chat-test', false, 'none')).status, 409);
  const summary = await send('mail', 'chatgpt/chat-test', false, 'none');
  assert.equal(summary.status, 200);
  assert.equal((await summary.json()).choices[0].message.content, 'Answered from search results only.');
});
