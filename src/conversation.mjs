// Reading a Messages-API conversation; shared by the Claude Code and Codex sources.
import crypto from 'node:crypto';

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

// Claude Code clients put a per-client billing/version header in the first
// system block. Our CLI adds its own; forwarding theirs makes the API judge
// the request by the client's (possibly older) version.
const BILLING_HEADER = /^x-anthropic-billing-header:.*$/gm;
export const systemText = (system) =>
  (!system ? '' : typeof system === 'string' ? system : system.map((b) => b.text || '').join('\n\n'))
    .replace(BILLING_HEADER, '').trim();

export const blocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content || []);

// Claude Code (e.g. Cowork's agent) sends role:"system" messages in the middle
// of `messages`. Fold each into the adjacent user message as a reminder block,
// flagged so it doesn't affect the fingerprint (its text changes every call).
export function normalizeMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content : blocks(m.content).map((b) => b.text || '').join('\n');
      const block = { type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>`, _sys: true };
      const prev = out[out.length - 1];
      if (prev?.role === 'user') prev.content = [...blocks(prev.content), block];
      else out.push({ role: 'user', content: [block] });
    } else out.push({ ...m, content: blocks(m.content) });
  }
  return out;
}

// A stable fingerprint of a conversation that survives the cosmetic changes a
// client makes when echoing history back (thinking stripped, whitespace, etc).
export function fingerprint(messages) {
  const norm = messages.map((m) => {
    const parts = blocks(m.content).map((b) => {
      if (b._sys) return '';
      if (b.type === 'text') return 't:' + b.text.trim();
      if (b.type === 'tool_use') return 'u:' + b.id;
      if (b.type === 'tool_result') return 'r:' + b.tool_use_id;
      if (b.type === 'image' || b.type === 'document') return b.type;
      return '';
    }).filter(Boolean);
    return m.role + '|' + parts.join('\u0001');
  });
  return sha(norm.join('\u0002'));
}

export function toolResultText(content) {
  if (typeof content === 'string') return content;
  return (content || []).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
}

// Only client-defined tools can be bridged; server tools (web_search, etc) are
// provided by the CLI itself.
export function splitTools(tools = []) {
  const client = [];
  const server = [];
  for (const t of tools) {
    if (t.input_schema && (!t.type || t.type === 'custom')) client.push(t);
    else server.push(t.type || t.name);
  }
  return { client, server };
}

// Map CLI failures onto Messages-API error types so clients back off and retry
// the ones that are transient.
export function classifyError(msg) {
  if (/rate.?limit|usage limit|\b429\b/i.test(msg)) return [429, 'rate_limit_error'];
  if (/overloaded|\b529\b/i.test(msg)) return [529, 'overloaded_error'];
  if (/invalid_request|\b400\b/i.test(msg)) return [400, 'invalid_request_error'];
  return [502, 'api_error'];
}
