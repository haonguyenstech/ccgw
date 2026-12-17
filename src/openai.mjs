import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HOME_DIR } from './config.mjs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

export const OPENAI_DEFAULT_MODEL = 'gpt-5.4-mini';
const KEY_FILE = path.join(HOME_DIR, 'openai.key');
export const OPENAI_ALIASES = Object.freeze({
  'claude-sonnet-5': { tier: 'sonnet', name: 'Sonnet 5' },
  'claude-opus-5-5': { tier: 'opus', name: 'Opus 5.5' },
});

export function saveOpenAIKey(key) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const tempFile = path.join(HOME_DIR, `openai-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempFile, key + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tempFile, KEY_FILE);
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

// Desktop and the Claude Code client use the Claude-family ID to size context
// and select the default model. The configured GPT model handles every request.
export function openAIModel(cfg) {
  const id = Object.hasOwn(OPENAI_ALIASES, cfg.openAIModelAlias) ? cfg.openAIModelAlias : 'claude-sonnet-5';
  const alias = OPENAI_ALIASES[id];
  const model = cfg.openAIModel || OPENAI_DEFAULT_MODEL;
  return {
    id,
    display_name: id === 'claude-sonnet-5' ? `OpenAI · ${model}` : `${alias.name} · OpenAI ${model}`,
    anthropic_family_tier: alias.tier,
    is_family_default: true,
    supports_1m: false,
    max_input_tokens: 200_000,
  };
}

export function readOpenAIKey(cfg) {
  if (cfg.openAIKeySource === 'saved') return fs.readFileSync(KEY_FILE, 'utf8').trim();
  if (cfg.openAIEnvFile) {
    const env = fs.readFileSync(cfg.openAIEnvFile, 'utf8');
    const entry = env.match(/^[ \t]*(?:export[ \t]+)?OPENAI_API_KEY[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#]*))/m);
    return (entry?.[1] ?? entry?.[2] ?? entry?.[3] ?? '').trim();
  }
  return process.env.OPENAI_API_KEY?.trim() || '';
}

class InputError extends Error {}

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  if (content == null) return [];
  throw new InputError('content must be text or a list of content blocks');
}

function textContent(content) {
  return blocks(content).filter((block) => block.type === 'text')
    .map((block) => block.text).join('\n');
}

function userPart(block) {
  if (block.type === 'text') return { type: 'text', text: block.text };
  if (block.type === 'tool_reference' && typeof block.tool_name === 'string' && block.tool_name) {
    // Tool definitions are already forwarded in the request's tools array.
    // Preserve the discovery result as text that OpenAI can associate with them.
    return { type: 'text', text: `Tool reference: ${block.tool_name}` };
  }
  if (block.type === 'image') {
    const { type, media_type, data, url } = block.source || {};
    if (type === 'url' && url) return { type: 'image_url', image_url: { url } };
    if (type === 'base64' && media_type && data) {
      return { type: 'image_url', image_url: { url: `data:${media_type};base64,${data}` } };
    }
  }
  throw new InputError(`OpenAI mode does not support this ${block.type || 'unknown'} input block`);
}

function messagesFor(body) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new InputError('messages must be a non-empty list');
  const messages = [];
  const system = textContent(body.system).replace(/^x-anthropic-billing-header:.*$/gm, '').trim();
  if (system) messages.push({ role: 'developer', content: system });

  for (const message of body.messages) {
    const content = blocks(message.content);
    if (message.role === 'system') {
      messages.push({ role: 'developer', content: textContent(content) });
    } else if (message.role === 'assistant') {
      const text = textContent(content);
      const calls = content.filter((block) => block.type === 'tool_use').map((block) => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      }));
      if (calls.length) messages.push({ role: 'assistant', content: text || null, tool_calls: calls });
      else if (text) messages.push({ role: 'assistant', content: text });
    } else if (message.role === 'user') {
      const parts = [];
      for (const block of content) {
        if (block.type === 'tool_result') {
          // OpenAI tool messages take text. Keep images from tool results in the
          // following user message, after all tool calls have been answered.
          const result = blocks(block.content).map(userPart);
          const text = textContent(result);
          messages.push({
            role: 'tool', tool_call_id: block.tool_use_id,
            content: (block.is_error ? 'Tool error: ' : '') + (text || '(tool returned no text)'),
          });
          parts.push(...result.filter((part) => part.type !== 'text'));
        } else {
          parts.push(userPart(block));
        }
      }
      if (parts.length) messages.push({ role: 'user', content: parts });
    } else {
      throw new InputError(`Unsupported message role: ${message.role}`);
    }
  }
  return messages;
}

function completionRequest(body, model) {
  const messages = messagesFor(body);
  // Claude Desktop tests the gateway by asking for one token in response to
  // ".". OpenAI's completion budget also counts reasoning and can reject that
  // probe before returning any text.
  const isConnectionProbe = body.max_tokens === 1 && !body.stream && !body.tools?.length
    && messages.length === 1 && messages[0].role === 'user'
    && messages[0].content?.length === 1 && messages[0].content[0].text === '.';
  const payload = {
    model,
    messages,
    max_completion_tokens: isConnectionProbe ? 32 : body.max_tokens,
    stream: !!body.stream,
  };
  if (payload.stream) payload.stream_options = { include_usage: true };
  const tools = (body.tools || []).filter((tool) => tool.name && tool.input_schema).map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
  }));
  const choice = body.tool_choice;
  if (tools.length) {
    payload.tools = tools;
    if (choice?.type === 'tool') {
      if (!tools.some((tool) => tool.function.name === choice.name)) throw new InputError('This tool is unavailable in OpenAI mode');
      payload.tool_choice = { type: 'function', function: { name: choice.name } };
    } else {
      payload.tool_choice = { auto: 'auto', any: 'required', none: 'none' }[choice?.type] ?? 'auto';
    }
    if (choice?.disable_parallel_tool_use) payload.parallel_tool_calls = false;
  } else if (choice?.type === 'tool' || choice?.type === 'any') {
    throw new InputError('OpenAI mode requires a client tool with an input schema');
  }
  return payload;
}

function responsesRequest(payload) {
  const input = [];
  for (const message of payload.messages) {
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
      continue;
    }
    if (message.content) {
      const content = Array.isArray(message.content) ? message.content.map((part) => (
        part.type === 'image_url'
          ? { type: 'input_image', image_url: part.image_url.url, detail: 'auto' }
          : { type: 'input_text', text: part.text }
      )) : message.content;
      input.push({ role: message.role, content });
    }
    for (const call of message.tool_calls || []) {
      input.push({ type: 'function_call', call_id: call.id, ...call.function });
    }
  }
  const request = {
    model: payload.model,
    input,
    stream: payload.stream,
    store: false,
    max_output_tokens: payload.max_completion_tokens,
  };
  if (payload.tools) {
    request.tools = payload.tools.map((tool) => ({ type: 'function', ...tool.function, strict: false }));
    const choice = payload.tool_choice;
    request.tool_choice = typeof choice === 'object' ? { type: 'function', name: choice.function.name } : choice;
    request.parallel_tool_calls = payload.parallel_tool_calls;
  }
  return request;
}

function responseUsage(usage) {
  return { prompt_tokens: usage?.input_tokens, completion_tokens: usage?.output_tokens };
}

function responseResult(response) {
  const toolCalls = [];
  const text = [];
  for (const item of response.output || []) {
    if (item.type === 'function_call') {
      toolCalls.push({ id: item.call_id, function: { name: item.name, arguments: item.arguments } });
    }
    if (item.type === 'message') {
      text.push(...item.content.map((part) => part.text || part.refusal || ''));
    }
  }
  const incomplete = response.incomplete_details?.reason;
  const reason = toolCalls.length ? 'tool_calls'
    : incomplete === 'max_output_tokens' ? 'length'
      : incomplete === 'content_filter' ? 'content_filter' : 'stop';
  return {
    usage: responseUsage(response.usage),
    choices: [{ finish_reason: reason, message: { content: text.join(''), tool_calls: toolCalls } }],
  };
}

const usageOf = (usage) => ({
  input_tokens: usage?.prompt_tokens ?? 0,
  output_tokens: usage?.completion_tokens ?? 0,
});
const stopReason = (reason) => ({
  stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal',
}[reason] ?? 'end_turn');
const messageFor = (body, cfg) => ({
  id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant',
  model: body.model || openAIModel(cfg).id, content: [], stop_reason: null, stop_sequence: null,
});
const toolBlock = (call) => ({
  type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}'),
});

const sendJSON = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
const errorBody = (type, message) => ({ type: 'error', error: { type, message } });

async function* dataEvents(stream) {
  const lines = createInterface({ input: Readable.fromWeb(stream), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data) yield data;
  }
}

async function* completionChunks(stream) {
  for await (const data of dataEvents(stream)) {
    if (data === '[DONE]') return;
    yield JSON.parse(data);
  }
  throw new Error('OpenAI stream disconnected before completion');
}

async function* responseChunks(stream) {
  for await (const data of dataEvents(stream)) {
    if (data === '[DONE]') break;
    const event = JSON.parse(data);
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      yield { choices: [{ delta: { content: event.delta } }] };
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      const result = responseResult(event.response);
      const choice = result.choices[0];
      yield {
        usage: result.usage,
        choices: [{
          finish_reason: choice.finish_reason,
          delta: { tool_calls: choice.message.tool_calls.map((call, index) => ({ ...call, index })) },
        }],
      };
      return;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      throw new Error('OpenAI reported a stream error');
    }
  }
  throw new Error('OpenAI stream disconnected before completion');
}

async function streamCompletion(chunks, res, message) {
  const emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  const tools = new Map();
  let usage = usageOf();
  let reason;
  let started = false;
  let textOpen = false;
  let index = 0;
  const start = () => {
    if (started) return;
    started = true;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    emit('message_start', { message: { ...message, usage: usageOf() } });
  };

  try {
    for await (const chunk of chunks) {
      if (chunk.error) throw new Error('OpenAI reported a stream error');
      if (chunk.usage) usage = usageOf(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) reason = choice.finish_reason;
      const delta = choice.delta;
      const text = delta?.content || delta?.refusal;
      if (text) {
        start();
        if (!textOpen) {
          textOpen = true;
          emit('content_block_start', { index, content_block: { type: 'text', text: '' } });
        }
        emit('content_block_delta', { index, delta: { type: 'text_delta', text } });
      }
      for (const update of delta?.tool_calls || []) {
        const call = tools.get(update.index) || { function: { arguments: '' } };
        if (update.id) call.id = update.id;
        if (update.function?.name) call.function.name = update.function.name;
        call.function.arguments += update.function?.arguments || '';
        tools.set(update.index, call);
      }
    }

    start();
    if (textOpen) emit('content_block_stop', { index: index++ });
    for (const [, call] of [...tools].sort(([a], [b]) => a - b)) {
      const block = toolBlock(call);
      emit('content_block_start', { index, content_block: { ...block, input: {} } });
      emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.function.arguments || '{}' } });
      emit('content_block_stop', { index: index++ });
    }
    emit('message_delta', { delta: { stop_reason: stopReason(reason), stop_sequence: null }, usage });
    emit('message_stop', {});
    res.end();
  } catch (error) {
    if (!started) throw error;
    if (!res.destroyed) {
      emit('error', { error: { type: 'api_error', message: 'OpenAI stream ended unexpectedly' } });
      res.end();
    }
  }
}

export async function handleOpenAI(body, res, cfg) {
  let key;
  try { key = readOpenAIKey(cfg); } catch {
    return sendJSON(res, 503, errorBody('api_error', 'Could not read the configured OpenAI key'));
  }
  if (!key) return sendJSON(res, 503, errorBody('api_error', 'Configure OPENAI_API_KEY for ccgw'));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 300_000);
  const abort = () => controller.abort();
  res.once('close', abort);
  try {
    const payload = completionRequest(body, cfg.openAIModel || OPENAI_DEFAULT_MODEL);
    // GPT-6.2 Sol requires Responses for function calling. Keep text-only
    // requests on Chat Completions, including Desktop's connection probe.
    const hasTools = payload.tools || payload.messages.some((message) => message.tool_calls || message.role === 'tool');
    const useResponses = hasTools && /^gpt-6\.2-sol(?:$|-)/.test(payload.model);
    const endpoint = useResponses ? 'responses' : 'chat/completions';
    const upstream = await fetch(`https://api.openai.com/v1/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(useResponses ? responsesRequest(payload) : payload),
    });
    if (!upstream.ok) {
      const error = await upstream.json().catch(() => null);
      const code = error?.error?.code;
      const hint = typeof code === 'string' && /^[a-z0-9_]+$/i.test(code) ? ` (${code})` : '';
      const status = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status;
      const type = status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : 'api_error';
      return sendJSON(res, status, errorBody(type, `OpenAI returned HTTP ${upstream.status}${hint}`));
    }

    const message = messageFor(body, cfg);
    if (payload.stream) {
      const chunks = useResponses ? responseChunks(upstream.body) : completionChunks(upstream.body);
      return await streamCompletion(chunks, res, message);
    }
    const result = await upstream.json();
    const completion = useResponses ? responseResult(result) : result;
    const choice = completion.choices[0];
    const text = choice.message.content || choice.message.refusal;
    if (text) message.content.push({ type: 'text', text });
    message.content.push(...(choice.message.tool_calls || []).map(toolBlock));
    message.stop_reason = stopReason(choice.finish_reason);
    return sendJSON(res, 200, { ...message, usage: usageOf(completion.usage) });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof InputError) return sendJSON(res, 400, errorBody('invalid_request_error', error.message));
    return sendJSON(res, 502, errorBody('api_error', 'Could not complete the request to OpenAI'));
  } finally {
    clearTimeout(timeout);
    res.off('close', abort);
  }
}
