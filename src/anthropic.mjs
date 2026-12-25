import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { readApiKey } from './api-key.mjs';

export const readAnthropicKey = (cfg) =>
  readApiKey('anthropic', 'ANTHROPIC_API_KEY', cfg.anthropicKeySource, cfg.anthropicEnvFile);

const ANTHROPIC = {
  name: 'Anthropic', origin: 'https://api.anthropic.com', envName: 'ANTHROPIC_API_KEY', readKey: readAnthropicKey,
};

// "[1m]" is how Claude Code and ccgw name the 1M-context variant; the API does not
// know it. Its 1M models take long contexts under their plain name.
export function upstreamBody(text) {
  let body;
  try { body = JSON.parse(text); } catch { return { text }; } // the API explains what is wrong
  const model = typeof body?.model === 'string' ? body.model.replace(/\[1m\]$/i, '') : undefined;
  return { model, body, text: model === body?.model ? text : JSON.stringify({ ...body, model }) };
}

// Thinking blocks are signed by the service that wrote them, so a chat carried over
// from another source is refused. The same request without them, or null.
function withoutThinking(text) {
  const body = JSON.parse(text);
  let dropped = false;
  const messages = body.messages.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    const content = message.content.filter((block) => !/thinking$/.test(block.type));
    dropped ||= content.length < message.content.length;
    return { ...message, content };
  }).filter((message) => message.content.length);
  return dropped ? JSON.stringify({ ...body, messages }) : null;
}

export function isAnthropicRoute(method, pathname) {
  if (method === 'GET') return /^\/v1\/models(?:\/[a-zA-Z0-9._-]+)?$/.test(pathname);
  return method === 'POST' && (pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens');
}

function upstreamError(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
}

// `body` replaces the request's own when the caller has already read it.
export async function proxyAnthropic(req, res, cfg, pathname, search, upstreamApi = ANTHROPIC, body) {
  const { name: apiName, origin, envName, readKey } = upstreamApi;
  let key;
  try { key = readKey(cfg); } catch {
    return upstreamError(res, 503, `Could not read the configured ${apiName} API key.`);
  }
  if (!key) return upstreamError(res, 503, `Configure ${envName} for ccgw.`);

  const headers = {
    'x-api-key': key,
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
  };
  for (const name of ['anthropic-beta', 'anthropic-workspace-id', 'accept']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  const options = { method: req.method, headers, redirect: 'error' };
  if (req.method === 'POST') {
    headers['content-type'] = req.headers['content-type'] || 'application/json';
    options.body = body ?? req;
    if (body === undefined) options.duplex = 'half';
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  try {
    const send = () => fetch(origin + pathname + search, { ...options, signal: controller.signal });
    let upstream = await send(), refusal;
    if (upstream.status >= 400 && body !== undefined) {
      refusal = await upstream.text();
      const retry = upstream.status === 400 && /signature.*thinking|thinking.*signature/i.test(refusal) && withoutThinking(body);
      if (retry) {
        options.body = retry;
        upstream = await send();
        refusal = undefined;
      }
    }
    const forwarded = {};
    for (const [name, value] of upstream.headers) {
      if (['content-type', 'cache-control', 'retry-after', 'request-id'].includes(name) || name.startsWith('anthropic-ratelimit-')) {
        forwarded[name] = value;
      }
    }
    res.writeHead(upstream.status, forwarded);
    if (refusal !== undefined) res.end(refusal);
    else if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  } catch {
    if (!res.destroyed && !res.headersSent) upstreamError(res, 502, `Could not reach the ${apiName} API.`);
    else if (!res.destroyed) res.destroy();
  } finally {
    res.off('close', abort);
  }
}
