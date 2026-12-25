// The Claude models offered to Desktop in Claude Code mode. The CLI knows which
// ones the account can use, so a new release shows up without a new ccgw.
import { query } from '@anthropic-ai/claude-agent-sdk';

const REFRESH_MS = 6 * 60 * 60_000; // the CLI updates itself while the gateway runs
const RETRY_MS = 60_000;
const ASK_TIMEOUT_MS = 20_000;
const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

// Used until the CLI has answered, and when it cannot.
const FALLBACK = [
  ['claude-opus-5-6', 'Opus 5.6', true], ['claude-sonnet-5-6', 'Sonnet 5.6', true],
  ['claude-haiku-5-5', 'Haiku 5.5', true], ['claude-fable-5-2', 'Fable 5.2', true], ['claude-opus-5-5', 'Opus 5.5', false],
].map(([id, name, current]) => ({ id, name, current }));

const familyOf = (id) => FAMILIES.find((f) => id.startsWith(`claude-${f}-`));
export const can1m = (id) => !!familyOf(id) && !/^claude-haiku-4/.test(id);

// The CLI's answer as {id, name, current}: the version each family name stands for
// first, then older ones ("overflow"), both in the CLI's order.
export function parseModels(infos) {
  const all = new Map();
  for (const m of infos || []) {
    const id = String(m.resolvedModel || m.value || '').replace(/\[1m\]$/i, '');
    if (m.value === 'default' || !familyOf(id) || all.has(id)) continue;
    all.set(id, { id, name: String(m.displayName || id).replace(/^Claude /, ''), current: !m.overflow });
  }
  return [...all.values()];
}

// Current version of every family, then the one before it.
export function offered(all) {
  const pick = (current) => FAMILIES.map((f) => all.find((m) => m.current === current && familyOf(m.id) === f)).filter(Boolean);
  return [...pick(true), ...pick(false)];
}

export function toApi({ id, name, current }, expose1m) {
  const family = familyOf(id);
  const big = expose1m && can1m(id);
  return {
    id: big ? `${id}[1m]` : id, display_name: `Claude ${name}`,
    ...(family !== 'fable' && { anthropic_family_tier: family, ...(current && { is_family_default: true }) }),
    supports_1m: false, max_input_tokens: big ? 1_000_000 : 200_000,
  };
}

async function askCli({ claudePath, cwd }) {
  let done, timer;
  const idle = new Promise((r) => (done = r));
  const q = query({
    prompt: (async function* () { await idle; })(), // no message: this costs no usage
    options: { pathToClaudeCodeExecutable: claudePath, settingSources: [], strictMcpConfig: true, tools: [], persistSession: false, cwd },
  });
  try {
    return await Promise.race([
      q.supportedModels(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ASK_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    done();
    try { q.close(); } catch {}
  }
}

export class ClaudeModels {
  constructor({ options, log, ask = askCli }) {
    Object.assign(this, { options, log, ask, all: FALLBACK, loaded: false, next: 0, asking: null });
  }

  refresh() {
    if (this.asking || Date.now() < this.next) return this.asking;
    return (this.asking = (async () => {
      try {
        const all = parseModels(await this.ask(this.options()));
        if (!all.some((m) => m.current)) throw new Error('no models in the answer');
        this.all = all;
        this.loaded = true;
        this.next = Date.now() + REFRESH_MS;
        this.log('models:', offered(all).map((m) => m.id).join(', '));
      } catch (e) {
        this.next = Date.now() + RETRY_MS;
        this.log('model list from Claude Code failed:', e.message);
      } finally { this.asking = null; }
    })());
  }

  // Desktop asks right after a start: give the first answer a moment to arrive.
  async list(waitMs = 6000) {
    const asking = this.refresh();
    if (asking && !this.loaded) {
      let timer;
      await Promise.race([asking, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
      clearTimeout(timer);
    }
    return offered(this.all);
  }
}
