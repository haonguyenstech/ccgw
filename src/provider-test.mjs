// Checks that an API key really works. OpenAI and Anthropic only reveal an empty
// balance or a spend limit when asked for a reply, so those get one tiny message;
// DeepSeek says for free whether the balance is enough.
const post = (headers, body) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const messages = [{ role: 'user', content: 'hi' }];

const REQUESTS = {
  anthropic: (key) => ['https://api.anthropic.com/v1/messages',
    post({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }, { model: 'claude-haiku-4-5-20251001', max_tokens: 1, messages })],
  openai: (key) => ['https://api.openai.com/v1/chat/completions',
    post({ authorization: `Bearer ${key}` }, { model: 'gpt-5.4-mini', max_completion_tokens: 32, messages })],
  deepseek: (key) => ['https://api.deepseek.com/user/balance', { headers: { authorization: `Bearer ${key}` } }],
};

export async function testApiKey(id, key) {
  const [url, options] = REQUESTS[id](key);
  let response, body;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    body = await response.json().catch(() => null);
  } catch { return { ok: false, code: 'network', message: 'could not reach the server' }; }
  if (!response.ok) {
    const { code, type, message } = body?.error || {};
    return { ok: false, status: response.status, code: code || type || '', message: message || `HTTP ${response.status}` };
  }
  if (id !== 'deepseek') return { ok: true };
  return body?.is_available ? { ok: true } : { ok: false, status: 402, code: 'insufficient_balance', message: 'insufficient balance' };
}
