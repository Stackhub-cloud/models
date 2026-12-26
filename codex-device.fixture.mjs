import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.OPENAI_API_KEY, undefined);
assert.equal(process.env.DATABASE_URL, undefined);
assert.ok(process.argv.includes('shell_tool'));
let connected = false, timer;
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, error } = JSON.parse(line);
  const reply = result => write({ id, result });
  switch (method) {
    case 'initialize': reply({}); break;
    case 'initialized': break;
    case 'account/read': reply({ account: connected ? { type: 'chatgpt' } : null }); break;
    case 'account/login/start':
      assert.equal(params.type, 'chatgptDeviceCode');
      reply({ type: 'chatgptDeviceCode', loginId: 'fixture-login', verificationUrl: 'https://auth.openai.com/codex/device',
        userCode: 'TEST-CODE' });
      timer = setTimeout(() => {
        connected = true;
        write({ method: 'account/login/completed', params: { loginId: 'fixture-login', success: true } });
      }, 4000);
      break;
    case 'account/login/cancel': clearTimeout(timer); reply({}); break;
    case 'account/logout': connected = false; reply({}); break;
    case 'model/list':
      assert.ok(connected);
      reply({ data: [{ model: 'chat-test', displayName: 'Demo model', hidden: false }, { model: 'internal', hidden: true }] });
      break;
    case 'thread/start':
      assert.equal(params.ephemeral, true);
      assert.equal(params.sandbox, 'read-only');
      assert.equal(params.approvalPolicy, 'never');
      reply({ thread: { id: 'thread' } });
      break;
    case 'turn/start':
      assert.match(params.input[0].text, /Hello chat/);
      reply({ turn: { id: 'turn' } });
      write({ id: 'denied', method: 'item/tool/call', params: {} });
      break;
    case 'thread/unsubscribe': reply({}); break;
    default:
      assert.equal(id, 'denied');
      assert.equal(error.code, -32601);
      write({ method: 'item/agentMessage/delta', params: { threadId: 'thread', delta: 'Hello from Codex' } });
      await delay(5);
      write({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } });
  }
}
