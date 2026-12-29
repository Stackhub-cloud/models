import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const write = message => process.stdout.write(JSON.stringify(message) + '\n');
const damail = process.argv.includes('fixture-damail');
const exhaust = process.argv.includes('fixture-exhaust');
let thread, serial = 0, call;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  const reply = value => write({ id, result: value });
  switch (method) {
    case 'initialize': reply({}); break;
    case 'initialized': break;
    case 'account/read': reply({ account: { type: 'chatgpt' } }); break;
    case 'model/list': reply({ data: [{ model: 'chat-test', displayName: 'Chat test' }] }); break;
    case 'thread/start':
      assert.ok(process.argv.includes('shell_tool'));
      assert.equal(params.sandbox, 'read-only');
      if (damail) assert.ok(params.dynamicTools.some(item => item.name === 'search_emails'));
      else assert.deepEqual(params.dynamicTools.map(item => item.name), ['search_emails', 'get_thread']);
      thread = 'fixture-thread-' + ++serial;
      reply({ thread: { id: thread } });
      break;
    case 'turn/start':
      assert.match(params.input[0].text, /Fixture invoice/);
      reply({ turn: { id: 'turn' } });
      write({ id: 'denied', method: 'item/tool/call', params: { threadId: thread, callId: 'denied', tool: 'shell', arguments: {} } });
      write({ id: 'search', method: 'item/tool/call', params: { threadId: thread, callId: 'search', tool: 'search_emails',
        arguments: damail ? { query: 'subject:work-mail' } : { q: 'Fixture invoice' } } });
      if (!damail) write({ id: 'get', method: 'item/tool/call', params: { threadId: thread, callId: 'get', tool: 'get_thread', arguments: { threadId: 'fixture-mail' } } });
      call = 0;
      break;
    case 'thread/unsubscribe':
    case 'turn/interrupt': reply({}); break;
    default:
      if (id === 'denied') { assert.equal(error.code, -32601); break; }
      if (id === 'get' && !result.success) {
        assert.match(result.contentItems[0].text, /ended tool use/);
        write({ method: 'item/agentMessage/delta', params: { threadId: thread, delta: 'Answered from search results only.' } });
        write({ method: 'turn/completed', params: { threadId: thread, turn: { status: 'completed' } } });
        break;
      }
      if (id === 'budget-extra') {
        assert.equal(result.success, false);
        assert.match(result.contentItems[0].text, /ended tool use/);
        write({ method: 'item/agentMessage/delta', params: { threadId: thread, delta: 'Answered from verified results.' } });
        write({ method: 'turn/completed', params: { threadId: thread, turn: { status: 'completed' } } });
        break;
      }
      assert.equal(result.success, true);
      assert.equal(result.contentItems[0].type, 'inputText');
      assert.match(result.contentItems[0].text, damail ? /work-mail/ : /fixture-mail/);
      if (damail && id === 'search') {
        const messages = JSON.parse(result.contentItems[0].text);
        write({ id: 'batch', method: 'item/tool/call', params: { threadId: thread, callId: 'batch', tool: 'get_emails',
          arguments: { ids: [messages[0].id, messages[0].id, 999_999] } } });
        break;
      }
      if (damail && id === 'batch') {
        const messages = JSON.parse(result.contentItems[0].text);
        assert.equal(messages.length, 1);
      }
      if (damail && exhaust && call < 7) {
        const key = ++call < 7 ? `search-${call}` : 'budget-extra';
        write({ id: key, method: 'item/tool/call', params: { threadId: thread, callId: key, tool: 'search_emails',
          arguments: { query: 'subject:work-mail' } } });
        break;
      }
      if (++call === (damail ? 1 : 2)) {
        write({ method: 'item/agentMessage/delta', params: { threadId: thread, delta: damail ? 'Found: work-mail.' : 'The fixture invoice was found.' } });
        write({ method: 'turn/completed', params: { threadId: thread, turn: { status: 'completed' } } });
      }
  }
}
