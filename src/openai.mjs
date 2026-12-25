import { randomUUID } from 'node:crypto';
import { readApiKey } from './api-key.mjs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const DEFAULT_ALIAS = 'claude-sonnet-5';
export const OPENAI_ALIASES = Object.freeze({
  'claude-opus-5-5': { tier: 'opus', name: 'Opus 5.5', model: 'gpt-6.2-sol' },
  'claude-sonnet-5': { tier: 'sonnet', name: 'Sonnet 5', model: 'gpt-6.1-terra' },
  'claude-haiku-4-5-20251001': { tier: 'haiku', name: 'Haiku 4.5', model: 'gpt-5.4-mini' },
});

function configuredAlias(cfg) {
  return Object.hasOwn(OPENAI_ALIASES, cfg.openAIModelAlias) ? cfg.openAIModelAlias : DEFAULT_ALIAS;
}

function modelForAlias(cfg, id) {
  return cfg.openAIModelMap?.[id]
    || (id === configuredAlias(cfg) && cfg.openAIModel)
    || OPENAI_ALIASES[id].model;
}

// Sets the OpenAI model behind one Claude slot; an empty model restores the default.
// The older single --model/--alias override becomes a map entry on the way.
export function mapOpenAIModel(cfg, id, model) {
  const map = { ...cfg.openAIModelMap };
  if (cfg.openAIModel) map[configuredAlias(cfg)] ??= cfg.openAIModel;
  delete cfg.openAIModel;
  delete cfg.openAIModelAlias;
  if (model && model !== OPENAI_ALIASES[id].model) map[id] = model;
  else delete map[id];
  if (Object.keys(map).length) cfg.openAIModelMap = map;
  else delete cfg.openAIModelMap;
}

export const openAISlots = (cfg) => Object.entries(OPENAI_ALIASES).map(([id, { name, tier, model }]) => ({
  id, name, tier, default: model, model: modelForAlias(cfg, id),
}));

// The account's models that can stand in for a Claude model, newest first: text
// chat only (pro and codex models do not take the requests ccgw sends), and no
// dated snapshot when the model it belongs to is listed too.
export function chatModels(ids) {
  const usable = ids.filter((id) => /^(?:gpt-\d|o\d|chat-|ft:gpt)/.test(id)
    && !/audio|realtime|transcribe|tts|image|search|instruct|codex|-pro(?:-|$)/.test(id));
  return usable
    .filter((id) => !usable.includes(id.replace(/-\d{4}-\d{2}-\d{2}$/, '')) || !/-\d{4}-\d{2}-\d{2}$/.test(id))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

export async function listOpenAIModels(cfg) {
  let key;
  try { key = readOpenAIKey(cfg); } catch {}
  if (!key) throw new Error('No OpenAI API key is configured');
  let response;
  try {
    response = await fetch('https://api.openai.com/v1/models', {
      redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${key}` },
    });
  } catch { throw new Error('Could not reach OpenAI'); }
  if (!response.ok) throw new Error(`OpenAI returned HTTP ${response.status}`);
  return chatModels((await response.json()).data.map((model) => model.id));
}

function requestedAlias(cfg, model) {
  if (!model) return configuredAlias(cfg);
  if (Object.hasOwn(OPENAI_ALIASES, model)) return model;
  // Existing Desktop chats can carry older or dated model IDs.
  return Object.keys(OPENAI_ALIASES).find((id) => {
    const { tier } = OPENAI_ALIASES[id];
    return model === tier || model.startsWith(`claude-${tier}-`);
  }) || DEFAULT_ALIAS;
}

export function openAIModels(cfg) {
  return Object.entries(OPENAI_ALIASES).map(([id, { tier, name }]) => ({
    id,
    display_name: `${name} · OpenAI ${modelForAlias(cfg, id)}`,
    anthropic_family_tier: tier,
    is_family_default: true,
    supports_1m: false,
    max_input_tokens: 200_000,
  }));
}

export const readOpenAIKey = (cfg) =>
  readApiKey('openai', 'OPENAI_API_KEY', cfg.openAIKeySource, cfg.openAIEnvFile);

export class InputError extends Error {}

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
  return { prompt_tokens: usage?.input_tokens, completion_tokens: usage?.output_tokens, prompt_tokens_details: usage?.input_tokens_details };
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

// OpenAI counts cached tokens inside the prompt, Anthropic next to it.
function usageOf(usage) {
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: (usage?.prompt_tokens ?? 0) - cached,
    output_tokens: usage?.completion_tokens ?? 0,
    ...(cached && { cache_read_input_tokens: cached }),
  };
}
const stopReason = (reason) => ({
  stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal',
}[reason] ?? 'end_turn');
export const messageFor = (body, cfg) => ({
  id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant',
  model: body.model || configuredAlias(cfg), content: [], stop_reason: null, stop_sequence: null,
});
const toolBlock = (call) => ({
  type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}'),
});

export const sendJSON = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
export const errorBody = (type, message) => ({ type: 'error', error: { type, message } });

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

// `keepAlive` sends pings while a slow source thinks, so the client does not give up.
export async function streamCompletion(chunks, res, message, { name = 'OpenAI', keepAlive = false } = {}) {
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

  const ping = keepAlive && setInterval(() => { start(); emit('ping', {}); }, 10_000);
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
      emit('error', { error: { type: 'api_error', message: error.public ? error.message : `${name} stream ended unexpectedly` } });
      res.end();
    }
  } finally {
    clearInterval(ping);
  }
}

/** The same reply as one message, for a request that does not stream. */
export function fillMessage(message, completion) {
  const choice = completion.choices[0];
  const text = choice.message.content || choice.message.refusal;
  if (text) message.content.push({ type: 'text', text });
  message.content.push(...(choice.message.tool_calls || []).map(toolBlock));
  message.stop_reason = stopReason(choice.finish_reason);
  return { ...message, usage: usageOf(completion.usage) };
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
    const payload = completionRequest(body, modelForAlias(cfg, requestedAlias(cfg, body.model)));
    // GPT-6 models (Sol, Terra, Astra…) use Responses for function calling. Keep text-only
    // requests on Chat Completions, including Desktop's connection probe.
    res.usageModel = payload.model;
    const hasTools = payload.tools || payload.messages.some((message) => message.tool_calls || message.role === 'tool');
    const useResponses = hasTools && /^gpt-6(?:[.-]|$)/.test(payload.model);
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
    return sendJSON(res, 200, fillMessage(message, completion));
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof InputError) return sendJSON(res, 400, errorBody('invalid_request_error', error.message));
    return sendJSON(res, 502, errorBody('api_error', 'Could not complete the request to OpenAI'));
  } finally {
    clearTimeout(timeout);
    res.off('close', abort);
  }
}
