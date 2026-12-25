// Auto route: when the chosen source fails for a reason of its own (used up, out of
// credit, signed out, down), the same request goes to the next source, and the failing
// one rests for a while. The chosen source is tried again once its rest is over.
//
// config.json: "autoRoute": true, "autoRouteOrder": ["codex", "anthropic"]. The order
// lists the stand-ins; without it every source that is set up takes part.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readAnthropicKey } from './anthropic.mjs';
import { CONFIG_FILE, readConfig } from './config.mjs';
import { readDeepSeekKey } from './deepseek.mjs';
import { readOpenAIKey } from './openai.mjs';
import { findClaude, findCodex } from './platform.mjs';

export const SOURCES = Object.freeze(['claude', 'codex', 'anthropic', 'openai', 'deepseek']);

/** The stand-ins for `chosen`, in the order they are tried. */
export function standIns(cfg, chosen = cfg.inferenceProvider) {
  const order = Array.isArray(cfg.autoRouteOrder) ? cfg.autoRouteOrder : SOURCES;
  return [...new Set(order)].filter((id) => SOURCES.includes(id) && id !== chosen);
}

const KEYS = { anthropic: readAnthropicKey, openai: readOpenAIKey, deepseek: readDeepSeekKey };
const found = new Map(); // looking for a CLI starts a shell: do it once
const installed = (id, find) => { if (!found.has(id)) found.set(id, !!find()); return found.get(id); };

/** Whether a source is set up at all. Whether it works shows when it is used. */
export function isReady(cfg, id) {
  if (KEYS[id]) { try { return !!KEYS[id](cfg); } catch { return false; } }
  if (id === 'claude') return installed(id, () => findClaude(cfg.claudePath));
  if (cfg.codexPath) return true;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const signedIn = fs.existsSync(path.join(home, 'auth.json'))
    || (() => { try { return fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes('cli_auth_credentials_store'); } catch { return false; } })();
  return signedIn && installed(id, () => findCodex());
}

/**
 * Why a failure is the source's own fault, so another one may do better: 'limit',
 * 'credit', 'auth' or 'down'. Null when the request itself is at fault.
 */
export function faultOf(status, message = '') {
  const says = (re) => re.test(message);
  if (status === 402 || says(/credit balance|billing|spend.?limit|insufficient.{0,12}(?:balance|quota|credit)|out of credit/i)) return 'credit';
  if (status === 429 || says(/usage.?limit|rate.?limit|quota|hit your limit|limit reached/i)) return 'limit';
  if (status === 401 || status === 403 || says(/login expired|not (?:signed|logged) in|sign in again|authentication|invalid (?:x-)?api.?key|^Configure \w+ for ccgw|could not read the configured/i)) return 'auth';
  if (status === 408 || status >= 500) return 'down';
  if (status === 404 || says(/model.{0,60}(?:not (?:supported|found|available)|does not exist)/i)) return 'model';
  return null;
}

const REST_MS = { limit: 10 * 60_000, credit: 10 * 60_000, auth: 2 * 60_000, down: 60_000, model: 60_000 };
const MAX_REST_MS = 6 * 3_600_000;

export class Router {
  constructor(chosen) { this.chosen = chosen; this.resting = new Map(); this.stamp = 0; }

  /** The settings as they are now, so a switch or a new key needs no restart. */
  config() {
    let stamp = 0;
    try { stamp = fs.statSync(CONFIG_FILE).mtimeMs; } catch {}
    if (!this.cfg || stamp !== this.stamp) {
      this.cfg = readConfig();
      this.stamp = stamp;
      this.resting.clear(); // whatever was wrong may have just been put right
    }
    return this.cfg;
  }
  get on() { return !!this.config().autoRoute; }

  /** Sources to try for one request. `holder` already has this turn in hand. */
  order(holder) {
    const cfg = this.config();
    const all = [this.chosen, ...standIns(cfg, this.chosen).filter((id) => isReady(cfg, id))];
    const awake = all.filter((id) => !this.restOf(id));
    const list = awake.length ? awake : all; // all resting: better to try than to give up
    return holder && all.includes(holder) ? [holder, ...list.filter((id) => id !== holder)] : list;
  }

  restOf(id) {
    const rest = this.resting.get(id);
    if (rest && rest.until <= Date.now()) { this.resting.delete(id); return null; }
    return rest || null;
  }
  rest(id, why, retryAfter) {
    const asked = Number(retryAfter) * 1000;
    const ms = asked > 0 ? Math.min(Math.max(asked, 5000), MAX_REST_MS) : REST_MS[why];
    this.resting.set(id, { why, until: Date.now() + ms });
  }
  worked(id) { this.resting.delete(id); }

  state() {
    const cfg = this.config();
    if (!cfg.autoRoute) return { on: false };
    const resting = Object.fromEntries([...this.resting.keys()].map((id) => [id, this.restOf(id)]).filter(([, r]) => r));
    return { on: true, serving: this.order()[0], resting };
  }
}

/**
 * Runs one source against the response, holding back a failure: resolves with
 * { status, headers, body } when it failed before saying anything, or null once the
 * reply is really under way (or the client left).
 */
export function attempt(res, run) {
  return new Promise((resolve) => {
    const write = res.write, end = res.end;
    let failed = null, body = '', settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      delete res.writeHead;
      res.write = write;
      res.end = end;
      res.off('close', gone);
      resolve(outcome);
    };
    const gone = () => settle(null);
    const text = (chunk) => (chunk && typeof chunk !== 'function' ? Buffer.from(chunk).toString('utf8') : '');
    res.once('close', gone);
    res.writeHead = (status, ...rest) => {
      if (status < 400) { settle(null); return res.writeHead(status, ...rest); }
      failed = { status, headers: rest.at(-1) || {} };
      return res;
    };
    res.write = (chunk, ...rest) => {
      if (!failed) { settle(null); return res.write(chunk, ...rest); }
      body += text(chunk);
      return true;
    };
    res.end = (chunk, ...rest) => {
      if (!failed) { settle(null); return res.end(chunk, ...rest); }
      body += text(chunk);
      settle({ ...failed, body });
      return res;
    };
    Promise.resolve().then(run).catch((e) => settle({ status: 500, headers: {}, body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } }) }));
  });
}

export function messageOf(body) {
  try { return String(JSON.parse(body).error?.message || ''); } catch { return String(body).slice(0, 300); }
}
