// ccgw gateway: exposes the Anthropic Messages API on localhost and serves it
// through the locally logged-in Claude Code CLI (via the Claude Agent SDK).
//
// Design:
//  - One CLI session per Desktop conversation, kept alive between turns so a
//    follow-up message costs one prompt write, not a fresh process + replay.
//  - Desktop's client tools are exposed to the CLI as an in-process MCP server
//    ("desktop"). When the model calls one, the CLI blocks inside our MCP
//    handler; we end the HTTP response with a tool_use stop, and the next
//    request's tool_result unblocks the CLI, whose output streams into it.
//  - A pre-warmed CLI process is kept per recent system prompt, so a new
//    conversation skips the ~1-3s spawn/handshake.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startup } from '@anthropic-ai/claude-agent-sdk';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { HOME_DIR, readConfig } from './config.mjs';
import { findClaude } from './platform.mjs';
import { isAnthropicRoute, proxyAnthropic, upstreamBody } from './anthropic.mjs';
import { closeCodex, codexModels, codexSessions, codexWaitsFor, handleCodex, warmCodex } from './codex.mjs';
import { blocks, classifyError, fingerprint, normalizeMessages, sha, splitTools, systemText, toolResultText } from './conversation.mjs';
import { deepSeekModels, proxyDeepSeek } from './deepseek.mjs';
import { can1m, ClaudeModels, toApi } from './models.mjs';
import { handleOpenAI, openAIModels } from './openai.mjs';
import { attempt, faultOf, messageOf, Router } from './route.mjs';
import { meter, recordPassed } from './usage.mjs';
import { provider, claudeToken, loginRunning, openLogin, timeLeft } from './credential.mjs';

const cfg = readConfig();
const useOpenAI = cfg.inferenceProvider === 'openai';
const useAnthropic = cfg.inferenceProvider === 'anthropic';
const useDeepSeek = cfg.inferenceProvider === 'deepseek';
const useCodex = cfg.inferenceProvider === 'codex';
const useClaudeCode = !useOpenAI && !useAnthropic && !useDeepSeek && !useCodex;
const PORT = Number(process.env.CCGW_PORT || cfg.port);
const HOST = process.env.CCGW_HOST || cfg.host;
const API_KEY = cfg.apiKey;
const WORK_DIR = path.join(HOME_DIR, 'work');
const MAX_SESSIONS = cfg.maxSessions;
const SESSION_TTL_MS = cfg.sessionTtlMinutes * 60_000;
const TOOL_TIMEOUT_MS = 30 * 60_000;
const TOOL_PREFIX = 'mcp__desktop__';
const DEBUG = !!process.env.CCGW_DEBUG;
fs.mkdirSync(WORK_DIR, { recursive: true });

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// Resolved through the stable launcher path, so CLI self-updates are picked
// up on the next spawn.
let foundClaude;
const claudePath = () => (foundClaude ??= findClaude(cfg.claudePath));
const router = new Router(cfg.inferenceProvider);

// Desktop runs its CLI with the picked id and no model catalog, so the CLI sizes
// its context (and when to compact) from the id alone. With expose1m the 1M-capable
// models are listed once, as "<id>[1m]"; supports_1m stays false because Desktop
// would otherwise add a duplicate "1M context window" entry per model.
const claudeModels = new ClaudeModels({ options: () => ({ claudePath: claudePath(), cwd: WORK_DIR }), log: (...a) => log(...a) });
const slotModels = useOpenAI ? openAIModels(cfg) : useDeepSeek ? deepSeekModels(cfg) : useCodex ? codexModels(cfg) : null;
const listModels = async () => slotModels || (await claudeModels.list()).map((m) => toApi(m, cfg.expose1m));

// The 1M variant arrives as a context-1m beta header or a "[1m]" model suffix;
// the CLI takes it as the "[1m]" suffix.
function cliModel(req, headers) {
  const base = String(req.model || '').replace(/\[1m\]$/i, '');
  if (!base) return base;
  const wants1m = /\[1m\]$/i.test(req.model) || /context-1m/i.test(String(headers['anthropic-beta'] || ''))
    || (!slotModels && can1m(base)); // conversations started before the [1m] ids
  return wants1m && cfg.expose1m ? `${base}[1m]` : base;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- helpers

// Push-based async iterable used as the CLI's streaming prompt input.
function inputChannel() {
  const buf = [];
  let wake = null;
  let closed = false;
  return {
    push(msg) { buf.push(msg); wake?.(); },
    close() { closed = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (buf.length) yield buf.shift();
        if (closed) return;
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
  };
}

// Images and documents a replayed history keeps as real blocks, newest first.
const KEEP_MEDIA = 8;
const KEEP_MEDIA_BYTES = 16 * 1024 * 1024;
// Quoted content (a web page, a tool result) must not be able to close a turn
// and open one that reads as the user's.
const defang = (s) => String(s).replace(/<(\/?)(user|assistant|conversation_history)(?=[\s>])/gi, '‹$1$2');

// Flatten earlier turns into prompt blocks, for starting a CLI session
// mid-conversation: text, plus the most recent images and documents (older
// ones become placeholders).
function transcript(messages) {
  const media = [];
  const turns = messages.map((m) => {
    const parts = [];
    for (const b of blocks(m.content)) {
      if (b.type === 'text') parts.push(defang(b.text));
      else if (b.type === 'tool_use') parts.push(`[called tool ${b.name} with ${defang(JSON.stringify(b.input))}]`);
      else if (b.type === 'tool_result') {
        parts.push(`[tool result: ${defang(toolResultText(b.content).slice(0, 20_000))}]`);
        for (const c of Array.isArray(b.content) ? b.content : []) if (c.type === 'image') parts.push(c), media.push(c);
      } else if (b.type === 'image' || b.type === 'document') parts.push(b), media.push(b);
    }
    return { role: m.role, parts };
  });
  const keep = new Set();
  let bytes = 0;
  for (const b of media.reverse()) {
    const size = b.source?.data?.length || 0;
    if (keep.size >= KEEP_MEDIA || bytes + size > KEEP_MEDIA_BYTES) break;
    keep.add(b);
    bytes += size;
  }
  const out = [];
  const text = (t) => (out.at(-1)?.type === 'text' ? (out.at(-1).text += t) : out.push({ type: 'text', text: t }));
  for (const { role, parts } of turns) {
    if (!parts.length) continue;
    text(`<${role}>\n`);
    for (const p of parts) {
      if (typeof p === 'string') text(p + '\n');
      else if (keep.has(p)) out.push({ type: p.type, source: p.source });
      else text(`[${p.type}]\n`);
    }
    text(`</${role}>\n\n`);
  }
  return out;
}

const withHistory = (messages, note, content) =>
  [{ type: 'text', text: '<conversation_history>\n' }, ...transcript(messages), { type: 'text', text: `</conversation_history>\n\n${note}` }, ...content];

// Messages-API tool_result content -> MCP CallToolResult.
function toMcpResult(block) {
  const content = [];
  for (const b of typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : block.content || []) {
    if (b.type === 'text') content.push({ type: 'text', text: b.text });
    else if (b.type === 'image' && b.source?.type === 'base64')
      content.push({ type: 'image', data: b.source.data, mimeType: b.source.media_type });
    else content.push({ type: 'text', text: JSON.stringify(b) });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return { content, isError: !!block.is_error };
}

function builtinToolsFor(serverTools) {
  const out = [];
  if (serverTools.some((t) => /web_search/.test(t))) out.push('WebSearch');
  if (serverTools.some((t) => /web_fetch/.test(t))) out.push('WebFetch');
  return out;
}

function thinkingBudget(req) {
  const t = req.thinking;
  if (!t || t.type === 'disabled') return 0;
  if (t.type === 'enabled') return t.budget_tokens || 8000;
  return null; // adaptive -> CLI default
}

// ---------------------------------------------------------------- sessions

let seq = 0;

class Session {
  constructor(sysHash, warm, mcp, state) {
    this.id = `s${++seq}`;
    this.sysHash = sysHash;
    this.warm = warm;
    this.mcp = mcp;
    this.state = state; // shared with MCP handlers: { tools, onCall }
    this.input = inputChannel();
    this.q = null;
    this.fp = null; // fingerprint of the history this session has seen
    this.fpLen = 0; // ... and how many messages that history is
    this.pending = new Map(); // toolUseId -> resolve, CLI blocked in our MCP handler
    this.handed = new Set(); // tool_use ids handed to Desktop, not yet answered
    this.results = new Map(); // toolUseId -> MCP result that arrived before the CLI asked
    this.sink = null; // current Desktop response
    this.busy = false;
    this.dead = false;
    this.lastUsed = Date.now();
    this.model = null;
    this.thinking = undefined;
    // The CLI runs MCP tools one at a time, so for parallel tool calls the
    // later results usually arrive from Desktop before the CLI asks for them.
    state.onCall = (id) => new Promise((resolve) => {
      if (this.results.has(id)) {
        resolve(this.results.get(id));
        this.results.delete(id);
      } else this.pending.set(id, resolve);
    });
  }

  start() {
    this.q = this.warm.query(this.input);
    this.pump();
  }

  async pump() {
    try {
      for await (const m of this.q) {
        this.lastUsed = Date.now();
        if (DEBUG) log(this.id, 'cli>', m.type, m.subtype || m.event?.type || '', m.event?.delta?.stop_reason || '', m.type === 'user' ? JSON.stringify(m.message.content).slice(0, 300) : '');
        if (m.type === 'stream_event') this.sink?.onEvent(m.event);
        else if (m.type === 'result') {
          this.awaitingResult = false;
          if (this.settle) { this.settle(); continue; }
          if (this.sink?.staleResult) { this.sink.staleResult = false; continue; }
          if (m.is_error || m.subtype !== 'success') this.sink?.onError(m.errors?.join('; ') || m.result || m.subtype);
          this.sink?.onResult();
        } else if (m.type === 'assistant' && m.error) {
          const text = (m.message?.content || []).map((b) => b.text || '').join(' ').trim();
          this.sink?.onError(text ? `${m.error}: ${text}` : `${m.error}`);
        }
      }
    } catch (e) {
      log(this.id, 'pump error', e.message);
      this.sink?.onError(e.message);
    }
    this.dead = true;
    this.sink?.onError('Claude Code session ended');
    sessions.delete(this.id);
  }

  async configure(req) {
    // Control requests are written to the CLI's stdin ahead of the prompt and
    // applied in order, but a fresh CLI only acknowledges them after its first
    // prompt arrives — so fire them without awaiting.
    const warn = (what) => (e) => log(this.id, what, 'failed:', e.message);
    const model = req._cliModel;
    if (model && model !== this.model) {
      this.q.setModel(model).catch(warn('setModel'));
      this.model = model;
    }
    const budget = thinkingBudget(req);
    if (budget !== this.thinking) {
      this.q.setMaxThinkingTokens(budget, budget ? 'summarized' : null).catch(warn('setMaxThinkingTokens'));
      this.thinking = budget;
    }
    const { client } = splitTools(req.tools);
    const toolsJson = JSON.stringify(client);
    if (toolsJson !== this.state.toolsJson) {
      this.state.toolsJson = toolsJson;
      // MCP-exposed names get a 14-char prefix; keep them within the API's 64.
      this.state.alias = new Map();
      this.state.tools = client.map((t) => {
        const name = t.name.length + TOOL_PREFIX.length <= 64 ? t.name : t.name.slice(0, 40) + '_' + sha(t.name).slice(0, 8);
        this.state.alias.set(name, t.name);
        return { name, description: t.description || '', inputSchema: t.input_schema };
      });
      await this.mcp.sendToolListChanged();
      await new Promise((r) => setTimeout(r, 50)); // let the CLI re-list
    }
  }

  deliver(toolUseId, result) {
    this.handed.delete(toolUseId);
    const resolve = this.pending.get(toolUseId);
    if (resolve) {
      this.pending.delete(toolUseId);
      resolve(result);
    } else this.results.set(toolUseId, result);
  }

  close() {
    this.dead = true;
    this.onSettled?.();
    for (const resolve of this.pending.values()) resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true });
    this.pending.clear();
    this.input.close();
    try { this.q ? this.q.close() : this.warm.close(); } catch {}
    sessions.delete(this.id);
  }
}

const sessions = new Map();
const spares = new Map(); // sysHash -> Promise<{ warm, mcp, state }>

async function spawnWarm(system, builtins) {
  const state = { tools: [], toolsJson: '[]', alias: new Map(), onCall: null };
  const mcp = new Server({ name: 'desktop', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: state.tools }));
  mcp.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    if (DEBUG) log('mcp call', JSON.stringify(req.params).slice(0, 300));
    const id = req.params._meta?.['claudecode/toolUseId'] || extra?._meta?.['claudecode/toolUseId'] || crypto.randomUUID();
    return state.onCall(id, req.params.name, req.params.arguments);
  });
  const t0 = Date.now();
  const warm = await startup({
    options: {
      pathToClaudeCodeExecutable: claudePath(),
      systemPrompt: system || 'You are Claude, a helpful AI assistant made by Anthropic.',
      tools: builtins,
      allowedTools: ['mcp__desktop', ...builtins],
      mcpServers: { desktop: { type: 'sdk', name: 'desktop', instance: mcp, timeout: TOOL_TIMEOUT_MS } },
      strictMcpConfig: true,
      settingSources: [],
      includePartialMessages: true,
      persistSession: false,
      permissionMode: 'bypassPermissions',
      cwd: WORK_DIR,
      env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'ccgw/1.0', MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS),
        // With stand-ins waiting, the CLI's own long series of retries only costs time.
        ...(router.on && { CLAUDE_CODE_MAX_RETRIES: '2' }) },
    },
  });
  log('warm process ready in', Date.now() - t0, 'ms');
  return { warm, mcp, state };
}

const spareKey = (sysHash, builtins) => sysHash + ':' + builtins.join(',');

function refillSpare(key, system, builtins) {
  if (spares.has(key)) return;
  const p = spawnWarm(system, builtins).catch((e) => { log('spare spawn failed', e.message); spares.delete(key); return null; });
  spares.set(key, p);
  // keep only the most recent few system prompts warm
  while (spares.size > cfg.warmPool) {
    const [oldKey, oldP] = spares.entries().next().value;
    spares.delete(oldKey);
    oldP.then((s) => s?.warm.close());
  }
}

// How often each system prompt started a conversation. A spare is only kept
// for one seen before: most prompts (titles, per-chat context) come once, and
// a spare for them just pushes a useful one out of the pool.
const seen = new Map();

async function newSession(system, builtins, oneShot) {
  const sysHash = sha(system);
  const key = spareKey(sysHash, builtins);
  // Claim the spare before awaiting it: concurrent requests must never share
  // one warm process (each can only be queried once).
  const spare = spares.get(key);
  spares.delete(key);
  let w = spare ? await spare : null;
  if (!w) w = await spawnWarm(system, builtins);
  const count = (seen.get(key) || 0) + 1;
  seen.delete(key);
  seen.set(key, count);
  if (seen.size > 100) seen.delete(seen.keys().next().value);
  if (!oneShot && count > 1) refillSpare(key, system, builtins); // replace the one we just took
  const s = new Session(key, w.warm, w.mcp, w.state);
  s.busy = true; // its request is about to start; evict() must not take it
  s.start();
  sessions.set(s.id, s);
  evict();
  return s;
}

// A session that handed tool calls to Desktop is waiting, not idle: a parent
// sits like that for as long as its subagents run, and closing it loses the
// turn. Those go only past a much higher ceiling (calls Desktop gave up on).
function evict() {
  const now = Date.now();
  for (const s of sessions.values()) if (!s.busy && now - s.lastUsed > SESSION_TTL_MS) s.close();
  const oldest = (waiting) => [...sessions.values()].filter((s) => !s.busy && s.handed.size > 0 === waiting).sort((a, b) => a.lastUsed - b.lastUsed);
  const idle = oldest(false);
  while (sessions.size > MAX_SESSIONS && idle.length) idle.shift().close();
  const waiting = oldest(true);
  while (sessions.size > MAX_SESSIONS * 4 && waiting.length) waiting.shift().close();
}
setInterval(evict, 60_000).unref();

// ---------------------------------------------------------------- response sink

// Turns the CLI's raw stream events into one Messages-API response for
// Desktop: several internal CLI API calls (e.g. around built-in web search) are
// merged into one message, internal tool blocks are hidden, and the response
// ends at end_turn or at the first bridged tool call.
class Sink {
  constructor(res, req, session) {
    this.res = res;
    this.stream = !!req.stream;
    this.model = req.model;
    this.session = session;
    this.started = false;
    this.done = false;
    this.indexMap = new Map(); // cli index -> out index, for the current CLI message
    this.outIndex = 0;
    this.content = []; // for non-stream responses
    this.usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    this.bridged = new Set(); // tool_use ids in this CLI message that Desktop must run
    this.stopEvent = null;
    this.msgId = null;
    // SSE headers go out with the first event, so a failure before any output
    // can still be a real HTTP status (429/529) that clients know to retry.
    if (this.stream) this.ping = setInterval(() => this.res.headersSent && this.send('ping', { type: 'ping' }), 10_000);
    res.on('close', () => { if (!this.done) this.abort(); });
  }

  send(event, data) {
    if (!this.stream || this.res.writableEnded) return;
    if (!this.res.headersSent) this.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // Desktop sizes the context (and decides when to compact) from these
  // numbers, so they must describe one API call, not a sum. message_delta
  // usage is cumulative for its message, so it overwrites message_start's; when
  // the CLI loops over its own tools, the input side is the last call's and
  // only output accumulates.
  addUsage(u, fresh) {
    if (!u) return;
    if (fresh) this.priorOutput = (this.priorOutput || 0) + this.usage.output_tokens;
    for (const k of Object.keys(this.usage)) if (typeof u[k] === 'number') this.usage[k] = u[k];
    else if (fresh) this.usage[k] = 0;
  }

  get totalUsage() {
    return { ...this.usage, output_tokens: (this.priorOutput || 0) + this.usage.output_tokens };
  }

  onEvent(e) {
    if (this.done) return;
    switch (e.type) {
      case 'message_start': {
        this.indexMap.clear();
        this.bridged.clear();
        this.addUsage(e.message.usage, true);
        if (!this.started) {
          this.started = true;
          this.msgId = e.message.id;
          this.send('message_start', { type: 'message_start', message: { ...e.message, model: this.model || e.message.model, content: [], usage: { ...e.message.usage } } });
        }
        break;
      }
      case 'content_block_start': {
        const b = e.content_block;
        let out;
        if (b.type === 'text' || b.type === 'thinking' || b.type === 'redacted_thinking') out = { ...b };
        else if (b.type === 'tool_use' && b.name.startsWith(TOOL_PREFIX)) {
          const exposed = b.name.slice(TOOL_PREFIX.length);
          out = { type: 'tool_use', id: b.id, name: this.session.state.alias.get(exposed) || exposed, input: {} };
          this.bridged.add(b.id);
        }
        if (!out) return; // internal tool / server tool block: hidden
        const idx = this.outIndex++;
        this.indexMap.set(e.index, idx);
        this.content[idx] = { ...out, _json: '' };
        this.send('content_block_start', { type: 'content_block_start', index: idx, content_block: out });
        break;
      }
      case 'content_block_delta': {
        const idx = this.indexMap.get(e.index);
        if (idx === undefined) return;
        const c = this.content[idx];
        const d = e.delta;
        if (d.type === 'text_delta') c.text += d.text;
        else if (d.type === 'thinking_delta') c.thinking += d.thinking;
        else if (d.type === 'signature_delta') c.signature = d.signature;
        else if (d.type === 'input_json_delta') c._json += d.partial_json;
        else if (d.type === 'citations_delta') return;
        this.send('content_block_delta', { type: 'content_block_delta', index: idx, delta: d });
        break;
      }
      case 'content_block_stop': {
        const idx = this.indexMap.get(e.index);
        if (idx === undefined) return;
        this.send('content_block_stop', { type: 'content_block_stop', index: idx });
        break;
      }
      case 'message_delta': {
        this.addUsage(e.usage);
        const stop = e.delta?.stop_reason;
        if (stop === 'tool_use' && this.bridged.size === 0) return; // CLI runs its own tool and continues
        this.stopEvent = e;
        if (stop === 'tool_use') {
          for (const id of this.bridged) this.session.handed.add(id);
          this.finish();
        }
        break;
      }
      case 'message_stop': {
        if (this.stopEvent && this.stopEvent.delta.stop_reason !== 'tool_use') this.finish();
        break;
      }
    }
  }

  onResult() {
    this.gotResult = true;
    if (!this.done && this.started) this.finish();
  }

  onError(msg) {
    if (this.done) return;
    log(this.session.id, 'error:', msg);
    this.done = true;
    clearInterval(this.ping);
    this.session.busy = false;
    this.session.sink = null;
    const [status, type] = classifyError(String(msg));
    const body = { type: 'error', error: { type, message: String(msg) } };
    if (this.res.headersSent) {
      this.send('error', body);
      this.res.end();
    } else json(this.res, status, body);
    this.onDone?.(false);
  }

  finish() {
    if (this.done) return;
    this.done = true;
    clearInterval(this.ping);
    const e = this.stopEvent || { delta: { stop_reason: 'end_turn', stop_sequence: null } };
    const usage = this.totalUsage;
    this.send('message_delta', { type: 'message_delta', delta: { stop_reason: e.delta.stop_reason, stop_sequence: e.delta.stop_sequence ?? null }, usage });
    this.send('message_stop', { type: 'message_stop' });
    const content = this.content.filter(Boolean).map(({ _json, ...c }) => {
      if (c.type === 'tool_use') { try { c.input = _json ? JSON.parse(_json) : {}; } catch { c.input = {}; } }
      return c;
    });
    if (this.stream) this.res.end();
    else json(this.res, 200, { id: this.msgId || 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: this.model, content, stop_reason: e.delta.stop_reason, stop_sequence: e.delta.stop_sequence ?? null, usage });
    this.session.busy = false;
    this.session.sink = null;
    this.session.lastUsed = Date.now();
    // Ended before the CLI's result came: that result is still on its way.
    if (e.delta.stop_reason !== 'tool_use' && !this.gotResult) this.session.awaitingResult = true;
    this.onDone?.(true, content);
  }

  abort() {
    // Client went away mid-turn (user pressed stop). Interrupt the CLI turn but
    // keep the session: the next message picks up here instead of replaying
    // the whole conversation. It stays busy until the interrupted turn's
    // result arrives, so that result can't be taken for the next turn's.
    this.done = true;
    clearInterval(this.ping);
    const s = this.session;
    log(s.id, 'client disconnected, interrupting');
    s.sink = null;
    for (const resolve of s.pending.values()) resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true });
    s.pending.clear();
    s.handed.clear();
    s.results.clear();
    if (this.onAbort?.() === false) return;
    let owed = s.awaitingResult ? 2 : 1; // an earlier turn's result may still be on its way too
    const timer = setTimeout(() => { log(s.id, 'no result after interrupt, closing'); s.close(); }, 15_000);
    s.settled = new Promise((r) => (s.onSettled = r));
    s.settle = () => {
      if (--owed > 0) return;
      clearTimeout(timer);
      s.settle = null;
      s.onSettled();
      s.busy = false;
      s.awaitingResult = false;
      s.lastUsed = Date.now();
    };
    s.q?.interrupt().catch((e) => { log(s.id, 'interrupt failed:', e.message); clearTimeout(timer); s.close(); });
  }
}

// ---------------------------------------------------------------- /v1/messages

function toCliUserContent(content) {
  // Pass text/image/document blocks straight through; drop anything the CLI
  // prompt channel can't take.
  return blocks(content).filter((b) => ['text', 'image', 'document'].includes(b.type)).map((b) => {
    const { cache_control, citations, _sys, ...rest } = b;
    return rest;
  });
}

async function handleMessages(req, res) {
  if (DEBUG) {
    const dir = path.join(HOME_DIR, 'debug');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${Date.now()}.json`), JSON.stringify(req, null, 1));
  }
  const messages = normalizeMessages(req.messages || []);
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return json(res, 400, errBody('invalid_request_error', 'last message must be a user message'));

  const system = systemText(req.system);
  const { server: serverTools, client: clientTools } = splitTools(req.tools);
  const builtins = builtinToolsFor(serverTools);
  const key = spareKey(sha(system), builtins);
  const lastBlocks = blocks(last.content);
  const toolResults = lastBlocks.filter((b) => b.type === 'tool_result');

  let session = null;
  let resume = false;

  // 1) tool results for a session blocked in our MCP handler
  if (toolResults.length) {
    session = [...sessions.values()].find((s) => !s.dead && toolResults.some((b) => s.handed.has(b.tool_use_id)));
    if (session) resume = true;
  }
  // 2) a follow-up in a conversation we already hold. After a stop, the history
  // also carries turns the session hasn't seen (the cut-off reply, the
  // interruption note): those are the delta, sent ahead of the new message.
  let delta = [];
  if (!session) {
    const fps = new Map();
    const fpOf = (n) => (fps.has(n) ? fps.get(n) : fps.set(n, fingerprint(messages.slice(0, n))).get(n));
    session = [...sessions.values()]
      .filter((s) => !s.dead && (!s.busy || s.settle) && s.sysHash === key && s.handed.size === 0 && s.fpLen < messages.length && s.fp === fpOf(s.fpLen))
      .sort((a, b) => b.fpLen - a.fpLen)[0] || null;
    if (session) delta = messages.slice(session.fpLen, -1);
    // just stopped: wait for the interrupted turn to wind down
    if (session?.settle) {
      await Promise.race([session.settled, new Promise((r) => setTimeout(r, 5000))]);
      if (session.busy || session.dead) [session, delta] = [null, []];
    }
  }
  if (session?.busy) return json(res, 409, errBody('invalid_request_error', 'conversation is busy'));

  // Desktop's side requests (chat titles and the like) are one non-streamed
  // turn with no tools; their CLI process is closed as soon as they answer.
  const sideRequest = !req.stream && !(req.tools || []).length && !resume;
  // So is each web search: Desktop sends it as its own conversation, and
  // subagents searching in parallel would otherwise fill every session slot.
  const webRequest = !resume && messages.length === 1 && builtins.length > 0 && !clientTools.length;
  const oneShot = sideRequest || webRequest;
  let fresh = false;
  if (!session) {
    session = await newSession(system, builtins, sideRequest);
    fresh = true;
  }
  session.busy = true;
  session.lastUsed = Date.now();

  try {
    await session.configure(req);
  } catch (e) {
    session.busy = false;
    session.close();
    return json(res, 502, errBody('api_error', 'failed to configure Claude Code session: ' + e.message));
  }

  const sink = new Sink(res, req, session);
  // The previous turn's result can arrive after its response ended (and after
  // this request came in); it must not be taken for this turn's.
  if (!resume) sink.staleResult = session.awaitingResult;
  session.sink = sink;
  sink.onDone = (ok, content) => {
    if (oneShot && fresh) return setImmediate(() => session.close());
    if (!ok) return;
    session.fp = fingerprint([...messages, { role: 'assistant', content }]);
    session.fpLen = messages.length + 1;
  };
  // Stopped mid-reply: the session has seen everything up to this request.
  sink.onAbort = () => {
    if (oneShot && fresh) return session.close(), false;
    session.fp = fingerprint(messages);
    session.fpLen = messages.length;
  };

  const kind = resume ? 'tool-result' : fresh ? (messages.length > 1 ? 'new+history' : 'new') : delta.length ? `follow-up+${delta.length}` : 'follow-up';
  log(session.id, kind, `model=${req._cliModel} msgs=${messages.length} tools=${(req.tools || []).length} stream=${!!req.stream} sys=${session.sysHash.slice(0, 8)}${oneShot && fresh ? ' one-shot' : ''}`);

  if (resume) {
    for (const b of toolResults) if (session.handed.has(b.tool_use_id)) session.deliver(b.tool_use_id, toMcpResult(b));
    // Any user text sent alongside tool results goes in as the next prompt.
    // (Folded system reminders are dropped here: pushing them would read as an
    // empty extra user turn.)
    const extra = toCliUserContent(lastBlocks.filter((b) => !b._sys && !(b.type === 'text' && !b.text.trim())));
    if (extra.length) session.input.push({ type: 'user', message: { role: 'user', content: extra }, parent_tool_use_id: null, priority: 'next' });
    return;
  }

  // Tool results for a session that is gone can't be delivered as such, so they
  // go in as the end of the history (the prompt channel takes no tool_result).
  let content = toCliUserContent(last.content);
  const past = fresh ? messages.slice(0, -1) : delta;
  if (toolResults.length)
    content = withHistory([...past, { role: 'user', content: toolResults }], 'The tool results at the end of the conversation above have just come in. Carry on from them; do not repeat those calls.', content);
  else if (fresh && past.length)
    content = withHistory(past, "Continue the conversation above. The user's new message follows.", content);
  else if (past.length)
    content = withHistory(past, "These turns came after your last reply (it was cut off, so they include what the user saw of it). The user's new message follows.", content);
  if (!content.length) content = [{ type: 'text', text: '(empty)' }];
  session.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
}

// ---------------------------------------------------------------- credential provider

// With a credential provider configured, an expired Claude Code login gets a
// clear error in Desktop, and (autoLogin) the provider's sign-in opens in a
// terminal window shortly before it runs out — once per token.
const CRED = provider(cfg);
let tokenCache = { at: 0, token: null };
let openedFor = null;
let openedAt = 0;

function currentToken() {
  if (Date.now() - tokenCache.at > 30_000) tokenCache = { at: Date.now(), token: claudeToken() };
  return tokenCache.token;
}

function maybeOpenLogin(token, why) {
  if (!useClaudeCode || !CRED.autoLogin || openedFor === token.expiresAt || Date.now() - openedAt < 10 * 60_000) return false;
  if (loginRunning(CRED)) return false;
  openedFor = token.expiresAt;
  openedAt = Date.now();
  const ok = openLogin(CRED);
  log('credential:', why, ok ? `— opened "${CRED.login}" in a terminal` : '— could not open a terminal');
  return ok;
}

// Returns an error message when the login has run out, else null.
function credentialProblem() {
  if (!CRED) return null;
  // A cached valid token is only checked against the clock; an expired one is
  // re-read on every request so a fresh sign-in is seen at once. (Reading the
  // macOS Keychain blocks every stream for ~20ms.)
  if (!tokenCache.token || tokenCache.token.expiresAt <= Date.now()) tokenCache.at = 0;
  const token = currentToken();
  if (!token || token.expiresAt > Date.now()) return null;
  const opened = maybeOpenLogin(token, 'login expired');
  const running = !opened && loginRunning(CRED);
  return `The Claude Code login expired. ${opened || running
    ? `Finish signing in with ${CRED.name} in the Terminal window, then send the message again.`
    : `Sign in again with ${CRED.name}: run \`ccgw credential login\` (or \`${CRED.login}\` in a terminal), then send the message again.`}`;
}

if (CRED && useClaudeCode) {
  const t = claudeToken();
  log(`credential provider: ${CRED.name}${!t ? ' · no Claude Code login found' : t.expiresAt > Date.now() ? ` · login ${timeLeft(t.expiresAt)} left` : ' · login expired'}${CRED.autoLogin ? ' · auto sign-in on' : ''}`);
  setInterval(() => {
    const token = currentToken();
    if (token && token.expiresAt - Date.now() < CRED.renewMinutes * 60_000) maybeOpenLogin(token, token.expiresAt > Date.now() ? `login ${timeLeft(token.expiresAt)} left` : 'login expired');
  }, 60_000).unref();
}

// ---------------------------------------------------------------- http

function json(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const errBody = (type, message) => ({ type: 'error', error: { type, message } });

function authorized(req) {
  const h = req.headers;
  const bearer = (h.authorization || '').replace(/^Bearer\s+/i, '');
  const key = h['x-api-key'] || bearer;
  const a = Buffer.from(String(key));
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readRaw(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}
const readBody = async (req) => JSON.parse((await readRaw(req)) || '{}');

// How each source answers one /v1/messages request, with the settings of the moment.
const ANSWER = {
  claude(body, req, res) {
    const expired = credentialProblem();
    // Not 401: Desktop's CLI turns that into a generic "run /login" and drops the message.
    if (expired) return json(res, 400, errBody('invalid_request_error', expired));
    return handleMessages({ ...body, _cliModel: cliModel(body, req.headers) }, res);
  },
  codex: (body, _req, res, live) => handleCodex(body, res, live, log),
  openai: (body, _req, res, live) => handleOpenAI(body, res, live),
  deepseek: (body, req, res, live) => proxyDeepSeek(req, res, live, body),
  anthropic: (body, req, res, live, { url, text }) => proxyAnthropic(req, res, live, '/v1/messages', url.search, undefined, text ?? upstreamBody(JSON.stringify(body)).text),
};

const countTokens = (res, { system = '', messages = [], tools = [] }) =>
  json(res, 200, { input_tokens: Math.ceil(JSON.stringify([system, messages, tools]).length / 3.5) });

function replay(res, { status, headers, body }, more = '') {
  let text = body;
  if (more) { try { const e = JSON.parse(body); e.error.message += more; text = JSON.stringify(e); } catch {} }
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(text);
}

/** Answers with the chosen source or, with auto route on, the first one able to. */
async function answer(req, res, body, how) {
  const live = router.config();
  const learn = (row) => {
    // A reply that broke off says it too, though too late for this request.
    const why = row.error && row.status !== 499 && faultOf(row.status === 200 ? 0 : row.status, row.error);
    if (why) router.rest(row.provider, why);
    else if (row.status === 200 && !row.error) router.worked(row.provider);
  };
  meter(res, { provider: router.chosen, model: body?.model, log, done: learn });
  // A body that cannot be read is for the API to explain.
  if (!live.autoRoute || !body) return ANSWER[router.chosen](body, req, res, live, how);

  const results = (body.messages?.at?.(-1)?.content || []).filter?.((b) => b.type === 'tool_result').map((b) => b.tool_use_id) || [];
  const holder = !results.length ? null : codexWaitsFor(results) ? 'codex'
    : [...sessions.values()].some((s) => !s.dead && results.some((id) => s.handed.has(id))) ? 'claude' : null;
  const order = router.order(holder);
  const tried = [];
  for (const [i, id] of order.entries()) {
    const at = Date.now();
    Object.assign(res, { usageProvider: id, usageSince: at, usageModel: undefined, usageSpent: undefined });
    const failed = await attempt(res, () => ANSWER[id](body, req, res, live, how));
    if (!failed || res.destroyed) return;
    const message = messageOf(failed.body), why = faultOf(failed.status, message);
    // What the first source calls a bad request is one. A stand-in may just not take it.
    if (!why && !tried.length) return replay(res, failed);
    if (why) router.rest(id, why, failed.headers['retry-after']);
    tried.push({ id, failed, message });
    const next = order[i + 1];
    if (next) recordPassed({ at, provider: id, model: res.usageModel || body.model, status: failed.status, error: message || `HTTP ${failed.status}`, next }, log);
  }
  // Nobody could: the first answer is about the source the user chose.
  const [first, ...others] = tried;
  res.usageProvider = first.id;
  replay(res, first.failed, others.length ? ` (ccgw also tried ${others.map((t) => `${t.id}: ${t.message.slice(0, 120)}`).join('; ')})` : '');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p === '/' || p === '/health') return json(res, 200, { ok: true, name: 'ccgw', version: VERSION, provider: cfg.inferenceProvider, sessions: sessions.size + codexSessions(), warm: spares.size, counts: true, auto: router.state() });
    if (!authorized(req)) return json(res, 401, errBody('authentication_error', 'invalid api key'));

    if (req.method === 'POST' && p === '/admin/shutdown') {
      json(res, 200, { ok: true });
      return shutdown();
    }

    if (useAnthropic) {
      if (!isAnthropicRoute(req.method, p)) return json(res, 404, errBody('not_found_error', 'This endpoint is unavailable in Anthropic API mode.'));
      const sent = req.method === 'POST' ? upstreamBody(await readRaw(req)) : undefined;
      if (p === '/v1/messages') return await answer(req, res, sent.body, { url, text: sent.text });
      const live = router.config();
      if (!live.autoRoute) return await proxyAnthropic(req, res, live, p, url.search, undefined, sent?.text);
      // The chat can go on elsewhere; Desktop must not lose its model list meanwhile.
      const failed = await attempt(res, () => proxyAnthropic(req, res, live, p, url.search, undefined, sent?.text));
      if (!failed) return;
      if (!faultOf(failed.status, messageOf(failed.body))) return replay(res, failed);
      if (sent) return countTokens(res, sent.body || {});
    }
    if (req.method === 'GET' && p === '/v1/models') {
      const models = await listModels();
      return json(res, 200, { data: models.map((m) => ({ type: 'model', created_at: '2026-01-01T00:00:00Z', ...m })), has_more: false, first_id: models[0].id, last_id: models.at(-1).id });
    }
    if (req.method === 'GET' && p.startsWith('/v1/models/')) {
      const id = decodeURIComponent(p.slice('/v1/models/'.length));
      // Older chats can still name a model that is no longer listed.
      const m = [...await listModels(), ...(slotModels ? [] : claudeModels.all.map((x) => toApi(x, cfg.expose1m)))].find((x) => x.id === id || x.id === `${id}[1m]`);
      return m ? json(res, 200, { type: 'model', ...m }) : json(res, 404, errBody('not_found_error', 'model not found'));
    }
    if (req.method === 'POST' && p === '/v1/messages/count_tokens') {
      return countTokens(res, await readBody(req));
    }
    if (req.method === 'POST' && p === '/v1/messages') {
      return await answer(req, res, await readBody(req), { url });
    }

    log('unhandled', req.method, req.url);
    return json(res, 404, errBody('not_found_error', `${req.method} ${p} is not supported by ccgw`));
  } catch (e) {
    log('request error', e.stack || e.message);
    if (!res.headersSent) json(res, 500, errBody('api_error', e.message));
    else res.end();
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60_000;

server.listen(PORT, HOST, () => {
  const backend = useAnthropic ? 'Anthropic API' : useOpenAI ? 'OpenAI' : useDeepSeek ? 'DeepSeek' : useCodex ? 'Codex CLI' : `claude: ${claudePath() || 'bundled'}`;
  log(`ccgw v${VERSION} listening on http://${HOST}:${PORT} (${backend})${router.on ? ' · auto route on' : ''}`);
  if (useCodex) warmCodex(cfg, log);
  if (!useClaudeCode) return;
  claudeModels.refresh();
  // warm one generic process up front, and keep one warm after it is used
  seen.set(spareKey(sha(''), []), 1);
  refillSpare(spareKey(sha(''), []), '', []);
});

server.on('error', (e) => {
  log('server error:', e.code === 'EADDRINUSE' ? `port ${PORT} is already in use (set another with: ccgw start --port N)` : e.message);
  process.exit(1);
});

// One bad request or CLI hiccup must not take the whole gateway down.
process.on('uncaughtException', (e) => log('uncaught exception:', e.stack || e.message));
process.on('unhandledRejection', (e) => log('unhandled rejection:', e?.stack || e));

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log('shutting down');
  closeCodex();
  for (const s of sessions.values()) s.close();
  for (const p of spares.values()) p.then((s) => s?.warm.close());
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
