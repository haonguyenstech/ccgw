// Counts what each /v1/messages reply used: one line per request in
// ~/.ccgw/usage.jsonl (time, source, model, tokens, duration, status). Never any
// text from the conversation.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { HOME_DIR } from './config.mjs';

export const USAGE_FILE = path.join(HOME_DIR, 'usage.jsonl');
const FIELDS = { input_tokens: 'input', output_tokens: 'output', cache_read_input_tokens: 'cacheRead', cache_creation_input_tokens: 'cacheWrite' };

function addRow(row, log) {
  fs.appendFile(USAGE_FILE, JSON.stringify(row) + '\n', { mode: 0o600 }, (e) => { if (e) log('usage not recorded:', e.message); });
}

const plain = (model) => String(model || '?').replace(/\[1m\]$/i, '');
const briefly = (error) => String(error).replace(/\s+/g, ' ').slice(0, 300);

/** A try that failed and was passed on to another source (`next`). */
export function recordPassed({ at, provider, model, status, error, next }, log) {
  const ms = Date.now() - at;
  log(`${provider} ${plain(model)} ${status} error: ${briefly(error)} ${ms}ms, passed on to ${next}`);
  addRow({ at, provider, model: plain(model), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ms, status, error: briefly(error), next }, log);
}

/**
 * Watches a response on its way out, whichever source writes it. A source that knows
 * better than its reply says so: res.usageModel (the real model), res.usageSpent; a
 * request that moved between sources sets res.usageProvider and res.usageSince.
 * `done` gets the row at the end.
 */
export function meter(res, { provider: chosen, model, log, done }) {
  const came = Date.now();
  const row = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const decoder = new StringDecoder('utf8');
  let text = '', sse = null, answered, error;

  const read = (event) => {
    const message = event.type === 'message_start' ? event.message : event;
    if (message?.model) answered = message.model;
    for (const [from, to] of Object.entries(FIELDS)) if (typeof message?.usage?.[from] === 'number') row[to] = message.usage[from];
    if (event.type === 'error') error = event.error?.message || event.error?.type;
  };
  const tryRead = (json) => { try { read(JSON.parse(json)); } catch {} };
  const see = (chunk) => {
    if (!chunk || typeof chunk === 'function') return;
    text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    sse ??= text.trimStart() ? !text.trimStart().startsWith('{') : null;
    if (!sse) return;
    const lines = text.split('\n');
    text = lines.pop();
    for (const line of lines) if (line.startsWith('data:') && /"(?:usage|error)"/.test(line)) tryRead(line.slice(5));
  };
  for (const name of ['write', 'end']) {
    const original = res[name];
    res[name] = function (chunk, ...rest) { see(chunk); return original.call(this, chunk, ...rest); };
  }
  res.once('close', () => {
    if (!sse && text) tryRead(text);
    const status = !res.writableFinished ? 499 : res.statusCode;
    Object.assign(row, res.usageSpent);
    const used = plain(res.usageModel || answered || model);
    const provider = res.usageProvider || chosen, t0 = res.usageSince || came;
    const ms = Date.now() - t0;
    const brief = error && briefly(error);
    log(`${provider} ${used} ${status}${brief ? ` error: ${brief}` : status === 499 ? ' cancelled' : ''} in=${row.input + row.cacheRead + row.cacheWrite} out=${row.output} ${ms}ms`);
    const full = { at: t0, provider, model: used, ...row, ms, status, ...(brief && { error: brief }) };
    addRow(full, log);
    done?.(full);
  });
}

export function readUsage(since = 0) {
  let text;
  try { text = fs.readFileSync(USAGE_FILE, 'utf8'); } catch { return []; }
  return text.split('\n').flatMap((line) => {
    try { const row = JSON.parse(line); return row.at >= since ? [row] : []; } catch { return []; }
  });
}

/** Adds rows up by one of their fields, the largest first. */
export function sumBy(rows, field) {
  const sums = new Map();
  for (const row of rows) {
    if (row.next) continue; // the source that took over has its own row
    const sum = sums.get(row[field]) || sums.set(row[field], { name: row[field], requests: 0, failed: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }).get(row[field]);
    sum.requests++;
    if (row.status >= 400 && row.status !== 499) sum.failed++; // 499: stopped by the user
    for (const k of Object.values(FIELDS)) sum[k] += row[k] || 0;
  }
  const total = (s) => s.input + s.output + s.cacheRead + s.cacheWrite;
  return [...sums.values()].map((s) => ({ ...s, total: total(s) })).sort((a, b) => b.total - a.total);
}
