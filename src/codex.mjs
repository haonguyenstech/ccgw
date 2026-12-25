// Serves the Messages API through the locally signed-in Codex CLI (a ChatGPT plan).
//
// One `codex app-server` process holds every conversation as a thread:
//  - the system prompt is the thread's base instructions, and earlier turns are put
//    into its history, so any chat can be picked up from any other source;
//  - the client's tools are the thread's dynamic tools. When the model calls one,
//    Codex asks us for the result; we end the response with tool_use and answer once
//    the next request brings the tool_result.
// Codex's own shell, MCP servers, plugins and hooks stay out of these threads. Its
// global ~/.codex/AGENTS.md still applies: Codex has no switch for that.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './config.mjs';
import { blocks, fingerprint, normalizeMessages, sha, splitTools, systemText } from './conversation.mjs';
import { InputError, errorBody, fillMessage, messageFor, sendJSON, streamCompletion } from './openai.mjs';
import { findCodex } from './platform.mjs';

export const CODEX_ALIASES = Object.freeze({
  'claude-opus-5-5': { tier: 'opus', name: 'Opus 5.5', model: 'gpt-6.3-astra' },
  'claude-sonnet-5': { tier: 'sonnet', name: 'Sonnet 5', model: 'gpt-6.1-terra' },
  'claude-haiku-4-5-20251001': { tier: 'haiku', name: 'Haiku 4.5', model: 'gpt-5.6-luna' },
});

export const codexSlots = (cfg) => Object.entries(CODEX_ALIASES).map(([id, { name, tier, model }]) => ({
  id, name, tier, default: model, model: cfg.codexModelMap?.[id] || model,
}));

// An empty model restores the slot's default.
export function mapCodexModel(cfg, id, model) {
  const map = { ...cfg.codexModelMap };
  if (model && model !== CODEX_ALIASES[id].model) map[id] = model;
  else delete map[id];
  if (Object.keys(map).length) cfg.codexModelMap = map;
  else delete cfg.codexModelMap;
}

export const codexModels = (cfg) => codexSlots(cfg).map(({ id, name, tier, model }) => ({
  id, display_name: `${name} · Codex ${model}`, anthropic_family_tier: tier, is_family_default: true,
  supports_1m: false, max_input_tokens: 200_000,
}));

// ---------------------------------------------------------------- app-server

const WORK_DIR = path.join(HOME_DIR, 'work');
const OFF = ['plugins', 'hooks', 'apps', 'multi_agent', 'memories', 'goals', 'shell_tool', 'image_generation', 'browser_use', 'computer_use', 'skill_mcp_dependency_install', 'model_catalog_in_context', 'model_catalog_lookup'];

/** Starts `codex app-server` and speaks its JSON-RPC over stdio. */
async function connect(cfg, { onEvent = () => {}, onExit = () => {} } = {}) {
  const command = findCodex(cfg.codexPath);
  if (!command) throw failure(503, 'Codex CLI not found. Install it (npm i -g @openai/codex), then run: codex login');
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const child = spawn(command[0], [...command.slice(1), 'app-server', ...OFF.flatMap((f) => ['--disable', f])], { cwd: WORK_DIR, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const waiting = new Map();
  let id = 0, ended = false;
  const write = (message) => { if (!ended) child.stdin.write(JSON.stringify(message) + '\n'); };
  const end = () => {
    if (ended) return;
    ended = true;
    for (const { reject } of waiting.values()) reject(failure(502, 'Codex stopped unexpectedly'));
    onExit();
  };
  child.on('error', end);
  child.on('exit', end);
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method) return onEvent(m);
    const call = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) call?.reject(failure(502, `Codex: ${m.error.message}`));
    else call?.resolve(m.result);
  });
  const server = {
    request: (method, params) => new Promise((resolve, reject) => {
      if (ended) return reject(failure(502, 'Codex stopped unexpectedly'));
      waiting.set(++id, { resolve, reject });
      write({ id, method, params });
    }),
    reply: (requestId, result) => write({ id: requestId, result }),
    refuse: (requestId) => write({ id: requestId, error: { code: -32601, message: 'not available through ccgw' } }),
    close: () => child.kill(),
  };
  await server.request('initialize', { clientInfo: { name: 'ccgw', title: 'ccgw', version: '1.0' }, capabilities: { experimentalApi: true } });
  write({ method: 'initialized' });
  return server;
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(failure(504, 'Codex did not answer in time')), ms).unref())]);

async function modelCatalog(server) {
  const { data } = await server.request('model/list', { limit: 100 });
  return data.filter((m) => !m.hidden);
}

export async function listCodexModels(cfg) {
  const server = await withTimeout(connect(cfg), 15_000);
  try { return (await withTimeout(modelCatalog(server), 15_000)).map((m) => m.model); } finally { server.close(); }
}

// ---------------------------------------------------------------- shared process

let shared = null; // promise of { server, off, models }
const sessions = new Map(); // thread id → Session

function codex(cfg) {
  if (shared) return shared;
  const mine = (async () => {
    const server = await connect(cfg, {
      onEvent: (m) => {
        const session = sessions.get(m.params?.threadId);
        if (session && (m.id === undefined || m.method === 'item/tool/call')) session.push(m);
        else if (m.id !== undefined) shared?.then((c) => c.server.refuse(m.id), () => {}); // approvals and the like
      },
      onExit: () => {
        if (shared === mine) shared = null;
        for (const s of sessions.values()) s.end(failure(502, 'Codex stopped unexpectedly'));
        sessions.clear();
      },
    });
    const [config, models] = await Promise.all([server.request('config/read', { includeLayers: false }), modelCatalog(server)]);
    // Switched off one by one: an empty table would leave the configured ones in place.
    const off = Object.fromEntries(Object.keys(config.config?.mcp_servers || {}).map((name) => [name, { enabled: false }]));
    return { server, off, models };
  })();
  shared = mine;
  mine.catch(() => { if (shared === mine) shared = null; });
  return mine;
}

export const codexSessions = () => sessions.size;
/** Whether a thread waits for one of these tool results. */
export const codexWaitsFor = (ids) => [...sessions.values()].some((s) => ids.some((id) => s.calls.has(id)));
export function warmCodex(cfg, log) {
  const t0 = Date.now();
  codex(cfg).then(() => log(`Codex ready in ${Date.now() - t0} ms`), (e) => log('Codex did not start:', e.message));
  setInterval(() => evict(cfg), 60_000).unref();
}
export function closeCodex() { shared?.then(({ server }) => server.close(), () => {}); }

function evict(cfg) {
  const idle = [...sessions.values()].filter((s) => !s.busy).sort((a, b) => a.lastUsed - b.lastUsed);
  for (const s of idle) if (sessions.size > cfg.maxSessions || Date.now() - s.lastUsed > cfg.sessionTtlMinutes * 60_000) s.close();
}

// ---------------------------------------------------------------- errors

/** An error whose text is meant for the user. */
function failure(status, message) {
  return Object.assign(new Error(message), { status, public: true });
}

function turnFailure({ message = 'the turn failed', codexErrorInfo: info } = {}) {
  const kind = typeof info === 'string' ? info : Object.keys(info || {})[0] || '';
  // Clients compact the conversation when they read this wording.
  if (kind === 'contextWindowExceeded') return failure(400, `prompt is too long: ${message}`);
  // Not 401: Desktop turns that into a generic "run /login" and drops the message.
  if (kind === 'unauthorized') return failure(400, 'Codex is not signed in. Run: codex login');
  if (/usageLimit|rateLimit|SpendLimit/.test(kind)) return failure(429, `Codex: ${message}`);
  if (kind === 'serverOverloaded') return failure(529, `Codex: ${message}`);
  return failure(/modelNotFound|badRequest|Policy/.test(kind) ? 400 : 502, `Codex: ${message}`);
}
const errorType = (status) => ({ 400: 'invalid_request_error', 409: 'invalid_request_error', 429: 'rate_limit_error', 529: 'overloaded_error' }[status] || 'api_error');

// ---------------------------------------------------------------- conversation → Codex

const imageUrl = ({ source = {} }) => (source.type === 'url' ? source.url : source.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : null);

function userInput(content) {
  return blocks(content).flatMap((b) => {
    if (b.type === 'text') return b.text ? [{ type: 'text', text: b.text, text_elements: [] }] : [];
    if (b.type === 'image' && imageUrl(b)) return [{ type: 'image', url: imageUrl(b) }];
    if (b.type === 'document' && b.source?.type === 'text') return [{ type: 'text', text: b.source.data, text_elements: [] }];
    if (b.type === 'tool_result') return [];
    throw new InputError(`Codex does not support this ${b.type || 'unknown'} input block`);
  });
}

/** A tool_result's parts, or a note when it holds none. */
function resultParts(block) {
  const parts = blocks(block.content).map((b) => (
    b.type === 'image' && imageUrl(b) ? { image: imageUrl(b) } : { text: b.type === 'text' ? b.text : b.type === 'tool_reference' ? `Tool reference: ${b.tool_name}` : JSON.stringify(b) }
  ));
  return parts.length ? parts : [{ text: '(no output)' }];
}

// Codex keeps the "mcp__" prefix, which most of Desktop's tools carry, for itself.
function toolAlias(name) {
  const alias = name.replace(/^mcp__/, 'app__').replace(/[^\w-]/g, '_');
  return alias === name && name.length <= 64 ? name : alias.length <= 64 ? alias : `${alias.slice(0, 55)}_${sha(name).slice(0, 8)}`;
}

/** Drops web-search citation marks (\uE200…\uE201), which only ChatGPT can render. */
function citationFilter() {
  let held = '';
  return (text) => {
    held += text;
    const clean = held.replace(/\uE200[^\uE201]*\uE201/g, '');
    const open = clean.indexOf('\uE200');
    held = open < 0 ? '' : clean.slice(open);
    return open < 0 ? clean : clean.slice(0, open);
  };
}

/** Earlier turns as the items Codex keeps in a thread's history. */
function historyItems(messages) {
  const items = [];
  for (const { role, content } of messages) {
    const say = (b) => {
      const last = items.at(-1);
      const part = b.type === 'image' ? { type: 'input_image', image_url: imageUrl(b) } : { type: role === 'assistant' ? 'output_text' : 'input_text', text: b.text };
      if (last?.type === 'message' && last.role === role) last.content.push(part);
      else items.push({ type: 'message', role, content: [part] });
    };
    for (const b of blocks(content)) {
      if (b.type === 'text' ? b.text : b.type === 'image' && imageUrl(b)) say(b);
      else if (b.type === 'document' && b.source?.type === 'text') say({ type: 'text', text: b.source.data });
      else if (b.type === 'tool_use') items.push({ type: 'function_call', call_id: b.id, name: toolAlias(b.name), arguments: JSON.stringify(b.input ?? {}) });
      else if (b.type === 'tool_result') {
        items.push({
          type: 'function_call_output', call_id: b.tool_use_id,
          output: resultParts(b).map((p) => (p.image ? { type: 'input_image', image_url: p.image } : { type: 'input_text', text: (b.is_error ? 'Tool error: ' : '') + p.text })),
        });
      }
    }
  }
  return items;
}

// ---------------------------------------------------------------- sessions

class Session {
  constructor(server, key, threadId, names) {
    Object.assign(this, { server, key, threadId, names, turnId: null, busy: true, lastUsed: Date.now(), fp: null, fpLen: 0, context: 0 });
    this.events = [];
    this.wake = null;
    this.error = null;
    this.calls = new Map(); // tool_use id handed to the client → Codex's request id
    sessions.set(threadId, this);
  }

  push(event) { this.events.push(event); this.wake?.(); }
  end(error) { this.error ??= error; this.wake?.(); }

  /** The next event, or null when none came within `ms`. */
  async next(ms) {
    if (!this.events.length && !this.error) {
      let timer;
      await new Promise((resolve) => { this.wake = resolve; if (ms) timer = setTimeout(resolve, ms); });
      clearTimeout(timer);
      this.wake = null;
    }
    if (this.events.length) return this.events.shift();
    if (this.error) throw this.error;
    return null;
  }

  async startTurn(input, options) {
    this.events.length = 0;
    this.turnId = (await this.server.request('turn/start', { threadId: this.threadId, input, ...options })).turn.id;
  }

  answer(results, extra) {
    results.forEach((block, i) => {
      const request = this.calls.get(block.tool_use_id);
      this.calls.delete(block.tool_use_id);
      const contentItems = resultParts(block).map((p) => (p.image ? { type: 'inputImage', imageUrl: p.image } : { type: 'inputText', text: p.text }));
      // What the user typed next to the results has no other way into a running turn.
      if (extra && i === results.length - 1) contentItems.push({ type: 'inputText', text: `\n\nThe user adds:\n${extra}` });
      this.server.reply(request, { contentItems, success: !block.is_error });
    });
    for (const request of this.calls.values()) this.server.reply(request, { contentItems: [{ type: 'inputText', text: 'cancelled' }], success: false });
    this.calls.clear();
  }

  /** One response's worth of the turn, in the shape of OpenAI completion chunks. */
  async *chunks(spent) {
    const tools = [];
    // Codex counts a call that uses tools only once their results are in. Until then the
    // client gets the size of the prompt before it, and `spent` catches up in the next reply.
    const usage = { prompt_tokens: this.context, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } };
    const readable = citationFilter();
    let item = null, counted = false;
    while (true) {
      // Calls made together arrive together; then Codex waits for us.
      const m = await this.next(tools.length ? (counted ? 60 : 400) : 0);
      if (!m) break;
      const p = m.params;
      if (m.method === 'item/agentMessage/delta') {
        if (item && item !== p.itemId) yield { choices: [{ delta: { content: '\n\n' } }] };
        item = p.itemId;
        const content = readable(p.delta);
        if (content) yield { choices: [{ delta: { content } }] };
      } else if (m.method === 'item/tool/call') {
        const id = `toolu_${randomUUID().replaceAll('-', '')}`;
        this.calls.set(id, m.id);
        tools.push({ id, index: tools.length, function: { name: this.names.get(p.tool) || p.tool, arguments: JSON.stringify(p.arguments ?? {}) } });
      } else if (m.method === 'thread/tokenUsage/updated') {
        // The prompt as of the last call, so clients see how full the context is; output adds up.
        const { inputTokens, cachedInputTokens, outputTokens } = p.tokenUsage.last;
        spent.input += inputTokens - cachedInputTokens;
        spent.cacheRead += cachedInputTokens;
        spent.output += outputTokens;
        this.context = usage.prompt_tokens = inputTokens;
        usage.prompt_tokens_details.cached_tokens = cachedInputTokens;
        usage.completion_tokens += outputTokens;
        counted = true;
      } else if (m.method === 'turn/completed' && (!this.turnId || p.turn.id === this.turnId)) {
        this.turnId = null;
        if (p.turn.status !== 'completed') throw turnFailure(p.turn.error || undefined);
        break;
      }
    }
    yield { usage, choices: [{ finish_reason: tools.length ? 'tool_calls' : 'stop', delta: { tool_calls: tools } }] };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    sessions.delete(this.threadId);
    this.answer([]);
    if (this.turnId) this.server.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
    this.server.request('thread/unsubscribe', { threadId: this.threadId }).catch(() => {});
    this.end(failure(499, 'cancelled'));
  }
}

function pickModel(cfg, models, requested = '') {
  const slots = codexSlots(cfg), base = String(requested).replace(/\[1m\]$/i, '');
  // Existing Desktop chats can carry older or dated ids of the same tier.
  const slot = slots.find(({ id, tier }) => base === id || base === tier || base.startsWith(`claude-${tier}-`)) || slots[1];
  const has = (id) => models.find((m) => m.model === id);
  // A default this plan does not offer gives way to the plan's own default.
  return has(slot.model) || (slot.model === slot.default && models.find((m) => m.isDefault)) || { model: slot.model };
}

function effortFor(body, model, oneShot) {
  const want = body.output_config?.effort || (oneShot || body.thinking?.type === 'disabled' ? 'low' : null);
  const known = (model.supportedReasoningEfforts || []).map((e) => e.reasoningEffort ?? e.effort ?? e);
  return want && known.includes(want) ? { effort: want } : {};
}

async function openSession({ server, off }, key, model, body, client, webSearch) {
  const { thread } = await server.request('thread/start', {
    model: model.model, cwd: WORK_DIR, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', environments: [],
    baseInstructions: systemText(body.system) || 'You are a helpful AI assistant.',
    config: { mcp_servers: off, web_search: webSearch ? 'live' : 'disabled', project_doc_max_bytes: 0, include_permissions_instructions: false, include_environment_context: false, include_apps_instructions: false, skills: { include_instructions: false } },
    dynamicTools: client.map((t) => ({ type: 'function', name: toolAlias(t.name), description: t.description || '', inputSchema: t.input_schema })),
  });
  return new Session(server, key, thread.id, new Map(client.map((t) => [toolAlias(t.name), t.name])));
}

export async function handleCodex(body, res, cfg, log) {
  let session;
  let finished = false;
  const aborted = () => { if (!finished) session?.close(); };
  res.once('close', aborted);
  try {
    const messages = normalizeMessages(body.messages || []);
    const last = messages.at(-1);
    if (last?.role !== 'user') throw new InputError('last message must be a user message');
    const shared = await withTimeout(codex(cfg), 30_000);
    const model = pickModel(cfg, shared.models, body.model);
    res.usageModel = model.model;
    const { client, server: serverTools } = splitTools(body.tools);
    const webSearch = serverTools.some((t) => /web_search/.test(t));
    // A thread keeps its instructions and tools for life.
    const key = sha(JSON.stringify([systemText(body.system), client, webSearch]));
    const oneShot = !body.stream && !client.length && !webSearch;
    const results = last.content.filter((b) => b.type === 'tool_result');

    const waiting = results.length && [...sessions.values()].find((s) => results.some((b) => s.calls.has(b.tool_use_id)));
    let kind;
    if (waiting) {
      if (waiting.busy) throw failure(409, 'conversation is busy');
      session = waiting;
      session.busy = true;
      kind = 'tool-result';
      session.answer(results.filter((b) => session.calls.has(b.tool_use_id)),
        last.content.filter((b) => b.type === 'text' && !b._sys && b.text.trim()).map((b) => b.text).join('\n\n'));
    } else {
      session = [...sessions.values()]
        .filter((s) => !s.busy && !s.calls.size && s.key === key && s.fpLen === messages.length - 1 && s.fp === fingerprint(messages.slice(0, -1)))[0];
      kind = session ? 'follow-up' : messages.length > 1 ? 'new+history' : 'new';
      const input = userInput(last.content);
      if (session) session.busy = true;
      else {
        session = await openSession(shared, key, model, body, client, webSearch);
        const earlier = historyItems(results.length ? [...messages.slice(0, -1), { role: 'user', content: results }] : messages.slice(0, -1));
        if (earlier.length) await session.server.request('thread/inject_items', { threadId: session.threadId, items: earlier });
      }
      if (!input.length) input.push({ type: 'text', text: results.length ? 'The tool results are in. Continue.' : '(empty)', text_elements: [] });
      if (res.destroyed) return session.close();
      await session.startTurn(input, { model: model.model, ...effortFor(body, model, oneShot) });
    }
    session.context ||= Math.ceil(JSON.stringify([body.system || '', body.messages, client]).length / 3.5); // a rough start
    log(`codex ${kind} model=${model.model} msgs=${messages.length} tools=${client.length} stream=${!!body.stream}${oneShot ? ' one-shot' : ''}`);

    // What the client will send back as this turn, to recognise the conversation by.
    const said = { text: '', calls: [], usage: null, reason: null };
    res.usageSpent = { input: 0, output: 0, cacheRead: 0 };
    const chunks = (async function* () {
      for await (const chunk of session.chunks(res.usageSpent)) {
        const { delta, finish_reason: reason } = chunk.choices[0];
        said.text += delta.content || '';
        if (delta.tool_calls) said.calls = delta.tool_calls;
        if (chunk.usage) Object.assign(said, { usage: chunk.usage, reason });
        if (reason) remember();
        yield chunk;
      }
    })();
    // Before the reply ends: the next request can arrive right behind it.
    const remember = () => {
      finished = true;
      const content = [...(said.text ? [{ type: 'text', text: said.text }] : []), ...said.calls.map((c) => ({ type: 'tool_use', id: c.id }))];
      session.fp = fingerprint([...messages, { role: 'assistant', content }]);
      session.fpLen = messages.length + 1;
      session.lastUsed = Date.now();
      session.busy = false;
      if (oneShot) session.close();
      else evict(cfg);
    };

    const message = messageFor(body, cfg);
    if (body.stream) {
      await streamCompletion(chunks, res, message, { name: 'Codex', keepAlive: true });
    } else {
      for await (const _ of chunks);
      sendJSON(res, 200, fillMessage(message, { usage: said.usage, choices: [{ finish_reason: said.reason, message: { content: said.text, tool_calls: said.calls } }] }));
    }
    if (!finished) session.close(); // the turn failed after the reply had started
  } catch (error) {
    if (session && !finished) session.close();
    finished = true;
    if (res.destroyed || res.headersSent) return;
    const status = error instanceof InputError ? 400 : error.public ? error.status : 502;
    if (!error.public && status !== 400) log('codex error', error.stack || error.message);
    sendJSON(res, status, errorBody(errorType(status), error.public || status === 400 ? error.message : 'Could not complete the request to Codex'));
  }
}
