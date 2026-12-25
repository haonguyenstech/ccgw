// Stands in for `codex app-server` (and `codex login status`) in the smoke test.
// Replies "echo: <text>"; "weather …" calls the first tool twice at once; "fail …" fails.
import { createInterface } from 'node:readline';
import fs from 'node:fs';

if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); process.exit(0); }
const note = (m) => process.env.FAKE_CODEX_LOG && fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(m) + '\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const tools = {}, results = [];
let threads = 0, turns = 0, calls = 100, turn;
const event = (method, params) => send({ method, params: { threadId: turn.threadId, turnId: turn.id, ...params } });
const usage = () => event('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 50, cachedInputTokens: 20, outputTokens: 7 } } });
const finish = (status, text, error = null) => {
  if (text) for (const delta of text.match(/[^]{1,9}/g)) event('item/agentMessage/delta', { itemId: 'm1', delta });
  if (status === 'completed') usage();
  event('turn/completed', { turn: { id: turn.id, status, error } });
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line), p = m.params;
  note(m);
  if (!m.method) { // a tool result
    results.push(m.result.contentItems.map((c) => c.text).join(''));
    if (results.length < 2) return;
    usage();
    return finish('completed', `tools said ${results.splice(0).join(' + ')}`);
  }
  if (m.id === undefined) return;
  const result = {
    'config/read': { config: { mcp_servers: { mine: {} } } },
    'model/list': { data: [{ model: 'gpt-6.3-astra', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, { model: 'gpt-6.1-terra', supportedReasoningEfforts: [] }] },
    'thread/start': { thread: { id: `t${threads + 1}` } },
    'turn/start': { turn: { id: `u${turns + 1}` } },
  }[m.method] || {};
  if (m.method === 'thread/start') tools[`t${++threads}`] = p.dynamicTools;
  send({ id: m.id, result });
  if (m.method !== 'turn/start') return;
  turn = { threadId: p.threadId, id: `u${++turns}` };
  const text = p.input.map((i) => i.text || i.type).join(' ');
  if (text.startsWith('fail')) return finish('failed', '', { message: 'over the limit', codexErrorInfo: 'usageLimitExceeded' });
  if (text.startsWith('weather')) {
    for (const city of ['Hue', 'Hanoi']) send({ id: ++calls, method: 'item/tool/call', params: { threadId: turn.threadId, turnId: turn.id, tool: tools[turn.threadId][0].name, arguments: { city } } });
    return;
  }
  finish('completed', `echo: ${text} \uE200cite\uE202x\uE201.`);
});
