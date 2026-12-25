import { proxyAnthropic } from './anthropic.mjs';
import { readApiKey } from './api-key.mjs';

// DeepSeek speaks the Anthropic Messages API and maps Claude model names itself:
// claude-opus* to V4 Pro, every other claude* to Flash. A mapped slot overrides that.
// https://api-docs.deepseek.com/guides/anthropic_api
const PRO = 'deepseek-v4-pro', FLASH = 'deepseek-flash';
const NAMES = { [PRO]: 'V4 Pro', [FLASH]: 'V4.1 Flash' };
export const DEEPSEEK_ALIASES = Object.freeze({
  'claude-opus-5-5': { tier: 'opus', name: 'Opus 5.5', model: PRO },
  'claude-sonnet-5': { tier: 'sonnet', name: 'Sonnet 5', model: FLASH },
  'claude-haiku-4-5-20251001': { tier: 'haiku', name: 'Haiku 4.5', model: FLASH },
});

export const deepSeekSlots = (cfg) => Object.entries(DEEPSEEK_ALIASES).map(([id, { name, tier, model }]) => ({
  id, name, tier, default: model, model: cfg.deepseekModelMap?.[id] || model,
}));

// An empty model restores the slot's default.
export function mapDeepSeekModel(cfg, id, model) {
  const map = { ...cfg.deepseekModelMap };
  if (model && model !== DEEPSEEK_ALIASES[id].model) map[id] = model;
  else delete map[id];
  if (Object.keys(map).length) cfg.deepseekModelMap = map;
  else delete cfg.deepseekModelMap;
}

export const deepSeekModels = (cfg) => deepSeekSlots(cfg).map(({ id, name, tier, model }) => ({
  id, display_name: `${name} · DeepSeek ${NAMES[model] || model}`, anthropic_family_tier: tier, is_family_default: true,
  supports_1m: false, max_input_tokens: 200_000,
}));

// Existing Desktop chats can carry older or dated ids of the same tier.
function upstreamModel(cfg, requested = '') {
  const slot = deepSeekSlots(cfg).find(({ id, tier }) => requested === id || requested.startsWith(`claude-${tier}-`));
  return slot && slot.model !== slot.default ? slot.model : requested;
}

export async function listDeepSeekModels(cfg) {
  let key;
  try { key = readDeepSeekKey(cfg); } catch {}
  if (!key) throw new Error('No DeepSeek API key is configured');
  let response;
  try {
    response = await fetch('https://api.deepseek.com/models', {
      redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${key}` },
    });
  } catch { throw new Error('Could not reach DeepSeek'); }
  if (!response.ok) throw new Error(`DeepSeek returned HTTP ${response.status}`);
  return (await response.json()).data.map((model) => model.id);
}

export const readDeepSeekKey = (cfg) =>
  readApiKey('deepseek', 'DEEPSEEK_API_KEY', cfg.deepseekKeySource, cfg.deepseekEnvFile);

const UPSTREAM = {
  name: 'DeepSeek', origin: 'https://api.deepseek.com/anthropic', envName: 'DEEPSEEK_API_KEY', readKey: readDeepSeekKey,
};

export function proxyDeepSeek(req, res, cfg, body) {
  // DeepSeek answers 422 to a client tool that spells out the default type.
  const tools = body.tools?.map(({ type, ...tool }) => (type && type !== 'custom' ? { type, ...tool } : tool));
  return proxyAnthropic(req, res, cfg, '/v1/messages', '', UPSTREAM, JSON.stringify({ ...body, model: upstreamModel(cfg, body.model), ...(tools && { tools }) }));
}
