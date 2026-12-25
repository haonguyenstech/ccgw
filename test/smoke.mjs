// Cross-platform smoke test that needs no Claude login: CLI lifecycle, HTTP
// surface, and survival when the Claude Code CLI can't be spawned.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { EventEmitter } from 'node:events';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccgw-smoke-'));
const port = 18000 + Math.floor(Math.random() * 1000);
const desktopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccgw-desktop-'));
// Stand-in for github.com/…/releases: /latest redirects to the newest tag.
let releaseHits = 0;
const releases = http.createServer((req, res) => {
  if (req.url === '/latest') releaseHits++;
  res.writeHead(req.url === '/latest' ? 302 : 404, { location: `http://127.0.0.1:${releases.address().port}/tag/v99.0.0` }).end();
});
await new Promise((r) => releases.listen(0, '127.0.0.1', r));
const releasesUrl = `http://127.0.0.1:${releases.address().port}`;
// A stand-in Claude Code login (valid for now) and a log of sign-in windows ccgw would open.
const credFile = path.join(home, 'claude-credentials.json');
const loginLog = path.join(home, 'logins.log');
const writeToken = (expiresAt) => fs.writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { expiresAt } }));
writeToken(Date.now() + 5 * 3_600_000);
const env = { ...process.env, CCGW_CLAUDE_CREDENTIALS: credFile, CCGW_LOGIN_LOG: loginLog, CCGW_UPDATE_URL: releasesUrl, CCGW_HOME: home, CCGW_DESKTOP_DIR: desktopDir, CCGW_SKIP_AUTH_CHECK: '1', CCGW_NO_CLIPBOARD: '1', NO_COLOR: '1' };
process.env.CCGW_HOME = home; // modules imported below must not touch the real ~/.ccgw
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, apiKey: 'sk-ccgw-smoke' }));

const ccgw = (...args) => execFileSync(process.execPath, [path.join(root, 'bin/ccgw.mjs'), ...args], { env, encoding: 'utf8', timeout: 60_000 });
// Async variant for commands that talk to the in-process release stand-in.
const ccgwAsync = (...args) => promisify(execFile)(process.execPath, [path.join(root, 'bin/ccgw.mjs'), ...args], { env, encoding: 'utf8', timeout: 60_000 });
const base = `http://127.0.0.1:${port}`;
const auth = { authorization: 'Bearer sk-ccgw-smoke' };
// Node 20's fetch reuses a pooled keep-alive socket to the gateway that a restart
// just closed and fails once; a retry goes out on a fresh connection.
const fetchAfterRestart = (url, opts) => fetch(url, opts).catch(() => fetch(url, opts));
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failed++; };

try {
  check('--version', /^\d+\.\d+\.\d+/.test(ccgw('--version').trim()));
  check('no args without a TTY prints help', ccgw().includes('ccgw start'));
  const out = ccgw('start');
  check('start prints base URL', out.includes(base), out.split('\n')[0]);
  check('start prints key', out.includes('sk-ccgw-smoke'));

  const h = await (await fetch(base + '/health')).json();
  check('/health', h.name === 'ccgw', JSON.stringify(h));
  check('/v1/models no key -> 401', (await fetch(base + '/v1/models')).status === 401);
  const models = await (await fetch(base + '/v1/models', { headers: auth })).json();
  check('/v1/models', models.data?.length >= 3, models.data?.map((m) => m.id).join(','));
  {
    const { ClaudeModels, offered, parseModels, toApi } = await import('../src/models.mjs');
    const info = (value, displayName, rest) => ({ value, resolvedModel: value, displayName, ...rest });
    const answer = [info('default', 'Default', { resolvedModel: 'claude-opus-9-1' }), info('opus', 'Opus 9.1', { resolvedModel: 'claude-opus-9-1' }),
      info('haiku', 'Haiku 9', { resolvedModel: 'claude-haiku-9' }), info('claude-opus-9', 'Opus 9', { overflow: true }), info('claude-opus-8', 'Opus 8', { overflow: true })];
    const api = offered(parseModels(answer)).map((m) => toApi(m, true));
    check('models come from Claude Code: current first, then the previous version', api.map((m) => m.id).join() === 'claude-opus-9-1[1m],claude-haiku-9[1m],claude-opus-9[1m]'
      && api[0].display_name === 'Claude Opus 9.1' && api[0].is_family_default && !api[2].is_family_default, api.map((m) => m.id).join());
    const broken = new ClaudeModels({ options: () => ({}), log() {}, ask: async () => { throw new Error('old CLI'); } });
    check('without an answer the built-in models are listed', (await broken.list()).some((m) => m.id === 'claude-opus-5-6'));
  }
  const xkey = await fetch(base + '/v1/models', { headers: { 'x-api-key': 'sk-ccgw-smoke' } });
  check('x-api-key auth', xkey.status === 200);
  const bad = await fetch(base + '/v1/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"messages":[]}' });
  check('empty messages -> 400', bad.status === 400);

  check('status running', ccgw('status').includes('running'));
  check('info', ccgw('info').includes(base));
  const again = ccgw('start');
  check('second start is idempotent', again.includes('already running'));

  if (process.platform === 'darwin' || process.platform === 'win32') {
    check('desktop status', ccgw('desktop', 'status').includes('Claude Desktop:'));
    check('desktop open switches to gateway when needed', ccgw('desktop', 'open').includes('switched to gateway mode'));
    check('desktop open without a restart once on the profile', ccgw('desktop', 'open').includes('gateway Claude Desktop open'));
    {
      // Desktop encrypts the key in its profile after reading it.
      const lib = path.join(desktopDir, 'configLibrary');
      const file = path.join(lib, `${JSON.parse(fs.readFileSync(path.join(lib, '_meta.json'), 'utf8')).appliedId}.json`);
      const seal = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), inferenceGatewayApiKey: 'AAAA:djEwc2VhbGVk' }));
      const note = path.join(home, 'desktop-applied.json'), noted = fs.readFileSync(note, 'utf8');
      seal();
      check('desktop open without a restart after Desktop encrypted the key', ccgw('desktop', 'open').includes('gateway Claude Desktop open'));
      check('only the end of the key is noted', !noted.includes('sk-ccgw') && JSON.parse(noted).keyMark.length === 6);
      fs.writeFileSync(note, '{"keyMark":"older1"}');
      check('desktop open applies the profile again after a key change', ccgw('desktop', 'open').includes('switched to gateway mode') && fs.readFileSync(note, 'utf8') === noted);
    }
    if (process.platform === 'darwin') {
      // The official instance keeps its session: only deploymentMode is set.
      const off = path.join(desktopDir, 'official', 'Claude-Official');
      fs.mkdirSync(off, { recursive: true });
      fs.mkdirSync(`${off}-3p`, { recursive: true });
      const session = JSON.stringify({ lastKnownAccountUuid: 'acct', 'oauth:tokenCacheV2': 'tok' });
      fs.writeFileSync(path.join(off, 'config.json'), session);
      fs.writeFileSync(path.join(`${off}-3p`, 'claude_desktop_config.json'), JSON.stringify({ deploymentMode: '3p', keep: 1 }));
      check('desktop official open', ccgw('desktop', 'official').includes('official Claude Desktop open'));
      const offConf = JSON.parse(fs.readFileSync(path.join(`${off}-3p`, 'claude_desktop_config.json'), 'utf8'));
      check('desktop official sets 1p, keeps the rest', offConf.deploymentMode === '1p' && offConf.keep === 1);
      check('desktop official leaves the session alone', fs.readFileSync(path.join(off, 'config.json'), 'utf8') === session);
      check('desktop official status', ccgw('desktop', 'official', 'status').includes('signed in'));
    }
    {
      // Already signed in: --sign-in does not wait for a new session (holding
      // Windows in claude.ai mode all along); without a TTY it only opens.
      const off = path.join(desktopDir, 'official', 'Claude-Official');
      fs.mkdirSync(off, { recursive: true });
      fs.writeFileSync(path.join(off, 'config.json'), JSON.stringify({ lastKnownAccountUuid: 'acct', 'oauth:tokenCacheV2': 'tok' }));
      const t0 = Date.now();
      const signIn = ccgw('desktop', 'official', '--sign-in');
      check('desktop official --sign-in when signed in only opens', signIn.includes('Already signed in') && signIn.includes('official Claude Desktop open') && Date.now() - t0 < 20_000);
      const both = ccgw('desktop', 'both');
      check('desktop both opens the gateway and the official Desktop', both.includes('gateway Claude Desktop open') && both.includes('official Claude Desktop open'), both.split('\n').filter(Boolean).join(' | '));
      check('desktop quit-both with neither running', ccgw('desktop', 'quit-both').includes('neither Claude Desktop is running'));
      check('sync --to-official points at handoff', (() => { try { ccgw('sync', '--to-official'); return false; } catch (e) { return String(e.stderr).includes('ccgw handoff'); } })());
    }
    {
      // The session ran out: Desktop still remembers the account. ccgw must see that,
      // and wait for a real sign-in, or the browser's answer goes to the gateway Desktop.
      const off = path.join(desktopDir, 'official', 'Claude-Official');
      const conf = (c) => fs.writeFileSync(path.join(off, 'config.json'), JSON.stringify({ lastKnownAccountUuid: 'acct', 'oauth:tokenCacheV2': 'tok', ...c }));
      const says = (t) => ccgw('desktop', 'official', 'status').includes(t);
      conf({ windowSizeWasSignedIn: true });
      check('official: signed in as Desktop says', says('(signed in)'));
      const sqlite = process.getBuiltinModule?.('node:sqlite');
      if (sqlite) {
        const jar = (days) => {
          fs.rmSync(path.join(off, 'Cookies'), { force: true });
          const db = new sqlite.DatabaseSync(path.join(off, 'Cookies'));
          db.exec('create table cookies (host_key text, name text, expires_utc integer)');
          db.prepare('insert into cookies values (?, ?, ?)').run('.claude.ai', 'sessionKey', BigInt(Date.now() + days * 86_400_000 + 11_644_473_600_000) * 1000n);
          db.close();
        };
        jar(1);
        check('official: a live session cookie counts', says('(signed in)'));
        jar(-3);
        check('official: an expired session does not', says('not signed in'));
        fs.rmSync(path.join(off, 'Cookies'));
      }
      conf({ windowSizeWasSignedIn: false });
      check('official: signed out as Desktop says', says('not signed in'));
      let ended = false;
      const waiting = ccgwAsync('desktop', 'official').then((r) => { ended = true; return r.stdout; });
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      await pause(2500);
      conf({ windowSizeWasSignedIn: false, 'oauth:tokenCacheV2': 'changed at startup' });
      await pause(1500);
      const early = ended;
      conf({ windowSizeWasSignedIn: true });
      check('opening while signed out waits for a real sign-in', (await waiting).includes('signed in') && !early);
    }
    if (process.platform === 'win32') {
      // A Windows sign-in cut off while it held the mode at "1p" (its process
      // gone) is put back to gateway mode by the next ccgw command; one whose
      // process is still alive is left alone.
      const conf = path.join(desktopDir, 'claude_desktop_config.json');
      const hold = path.join(home, 'mode-hold.json');
      const setMode = (m) => fs.writeFileSync(conf, JSON.stringify({ ...JSON.parse(fs.readFileSync(conf, 'utf8')), deploymentMode: m }));
      const mode = () => JSON.parse(fs.readFileSync(conf, 'utf8')).deploymentMode;
      setMode('1p');
      fs.writeFileSync(hold, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
      ccgw('desktop', 'status');
      check('a live sign-in keeps the mode it holds', mode() === '1p' && fs.existsSync(hold));
      fs.writeFileSync(hold, JSON.stringify({ pid: 999999, since: new Date().toISOString() }));
      const st = ccgw('desktop', 'status');
      check('a cut-off sign-in gets gateway mode back', mode() === '3p' && !fs.existsSync(hold) && st.includes('gateway mode'), st.split('\n')[0]);
    }
    // CCGW_DESKTOP_DIR keeps these off the real Desktop config and process.
    {
      check('connector add', ccgw('connector', 'add', 'clickup', '--no-restart').includes('added'));
      check('connector add custom', ccgw('connector', 'add', 'acme', '--url', 'https://mcp.example.com/mcp', '--no-restart').includes('added'));
      check('connector add gmail needs a client', (() => { try { ccgw('connector', 'add', 'gmail', '--no-restart'); return false; } catch (e) { return String(e.stderr).includes('OAuth client'); } })());
      // A saved sign-in skips the browser; the entry then points Desktop at the stdio server.
      fs.writeFileSync(path.join(home, 'gmail.json'), JSON.stringify({ clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt', email: 'me@example.com' }));
      check('connector add gmail', ccgw('connector', 'add', 'gmail', '--no-restart').includes('me@example.com'));
      const profiles = fs.readdirSync(desktopDir, { recursive: true }).filter((f) => String(f).includes('configLibrary') && String(f).endsWith('.json'));
      const gmail = profiles.map((f) => JSON.parse(fs.readFileSync(path.join(desktopDir, f), 'utf8')).managedMcpServers?.find((c) => c.name === 'gmail')).find(Boolean);
      check('gmail stdio entry', gmail?.transport === 'stdio' && path.isAbsolute(gmail.command) && gmail.args.at(-1) === 'mcp' && gmail.env?.CCGW_HOME === home, JSON.stringify(gmail));
      const rpc = execFileSync(gmail.command, gmail.args, {
        env: { ...env, ...gmail.env }, encoding: 'utf8', timeout: 20_000,
        input: ['{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}', '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'].join('\n') + '\n',
      }).trim().split('\n').map((l) => JSON.parse(l));
      check('gmail mcp over stdio', rpc.length === 2 && rpc[0].result.serverInfo.name === 'ccgw-gmail' && rpc[1].result.tools.some((t) => t.name === 'send_message'), `${rpc[1]?.result?.tools?.length} tools`);
      // refigma --path runs a checkout's server.mjs; a stand-in answers the handshake ccgw probes with.
      const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'ccgw-refigma-'));
      fs.writeFileSync(path.join(checkout, 'server.mjs'), `process.stdin.once('data', (d) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(d).id, result: { serverInfo: { name: 'refigma-mcp' } } }) + '\\n'));`);
      let refigma;
      try { refigma = ccgw('connector', 'add', 'refigma', '--path', checkout, '--no-restart'); } catch (e) { refigma = String(e.stderr); }
      check('connector add refigma', refigma.includes('added') || refigma.includes('cannot run here'), refigma.trim().split('\n').at(-1));
      ccgw('desktop', 'profile'); // rewriting the gateway profile must keep connectors
      const list = ccgw('connector', 'list');
      check('connectors survive profile rewrite', list.includes('clickup') && list.includes('acme'), list.trim().split('\n')[0]);
      const policies = () => profiles.map((f) => JSON.parse(fs.readFileSync(path.join(desktopDir, f), 'utf8')).managedMcpServers).find(Boolean).map((c) => c.toolPolicy?.['*']);
      ccgw('permissions', 'bypass', '--no-restart');
      check('permissions bypass', policies().every((p) => p === 'allow'), policies().join(','));
      ccgw('connector', 'add', 'notion', '--no-restart');
      check('bypass covers new connectors', policies().every((p) => p === 'allow'), policies().join(','));
      ccgw('permissions', 'ask', '--no-restart');
      check('permissions ask', policies().every((p) => p === undefined), policies().join(','));
      ccgw('connector', 'remove', 'notion', '--no-restart');
      ccgw('connector', 'remove', 'acme', '--no-restart');
      check('connector remove', !ccgw('connector', 'list').includes('acme'));
      // --official writes the official Desktop's own mcpServers, never the gateway profile.
      const offCfg = path.join(desktopDir, 'official', 'Claude-Official', 'claude_desktop_config.json');
      fs.mkdirSync(path.dirname(offCfg), { recursive: true });
      fs.writeFileSync(offCfg, JSON.stringify({ preferences: { keep: 1 } }));
      const gatewayBefore = ccgw('connector', 'list');
      check('connector add --official', ccgw('connector', 'add', 'gmail', '--official', '--no-restart').includes('official Claude Desktop'));
      const offGmail = () => JSON.parse(fs.readFileSync(offCfg, 'utf8'));
      check('official entry is plain stdio', offGmail().preferences?.keep === 1 && offGmail().mcpServers?.gmail?.command === gmail.command && !('transport' in offGmail().mcpServers.gmail) && !('name' in offGmail().mcpServers.gmail), JSON.stringify(offGmail().mcpServers));
      check('official add leaves the gateway alone', ccgw('connector', 'list') === gatewayBefore);
      check('connector list --official', ccgw('connector', 'list', '--official').includes('gmail'));
      check('--official refuses remote connectors', (() => { try { ccgw('connector', 'add', 'clickup', '--official', '--no-restart'); return false; } catch (e) { return String(e.stderr).includes('Settings → Connectors'); } })());
      ccgw('connector', 'remove', 'gmail', '--official', '--no-restart');
      check('connector remove --official', !offGmail().mcpServers.gmail && offGmail().preferences?.keep === 1 && ccgw('connector', 'list') === gatewayBefore);
    }
  }

  {
    // The update notice: a box whose lines all line up, however long the
    // link, and a bar that still reads without colour; "last … ago" in the menu.
    const M = await import('../src/menu.mjs');
    const plain = (x) => x.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const box = plain(M.callout([`${M.NEWS}  ccgw v9.9.9 is available  (you have v1.0.0)`, '   Update:     ccgw update', `   What's new: https://example.com/${'x'.repeat(200)}`])).split('\n');
    check('update notice box lines up', box.length === 5 && new Set(box.map((l) => [...l].length)).size === 1 && box[1].includes('v9.9.9 is available') && box[3].includes('…'), `${[...box[0]].length} cols`);
    check('update banner names the version', plain(M.banner('ccgw v9.9.9 is available')).includes('ccgw v9.9.9 is available'));
    const now = Date.UTC(2026, 9, 22, 12);
    check('ago', M.ago(now - 20_000, now) === 'just now' && M.ago(now - 5 * 60_000, now) === '5m ago' && M.ago(now - 3 * 3_600_000, now) === '3h ago' && M.ago(now - 7 * 86_400_000, now) === '7d ago');
  }

  {
    // sync: a claude.ai chat becomes a gateway Cowork session whose audit log
    // verifies the way Desktop checks it, inside the project it came from.
    process.env.CCGW_SAFE_STORAGE_PASSWORD = 'test-password';
    const S = await import('../src/sync.mjs');
    const d3p = fs.mkdtempSync(path.join(os.tmpdir(), 'ccgw-sync-'));
    const acct = '4160577b-03c9-41b8-aa76-0b8381248e8a';
    fs.mkdirSync(path.join(d3p, 'local-agent-mode-sessions', 'skills-plugin', '00000000-0000-4000-8000-000000000001', acct, 'skills', 'docx'), { recursive: true });
    fs.mkdirSync(path.join(d3p, 'local-agent-mode-sessions', '4160577b', '00000000'), { recursive: true });
    const store = S.gatewayStore(d3p);
    store.filesDir = path.join(d3p, 'files');
    const space = S.writeSpace(store, { uuid: 'p1', name: 'Demo/Pro', prompt_template: 'Be brief.' }, [{ file_name: 'notes.md', content: 'hi' }]);
    const conv = { uuid: 'c1', name: 'What is today', created_at: '2026-10-15T07:06:00Z', updated_at: '2026-10-15T07:07:00Z', current_leaf_message_uuid: 'm4', chat_messages: [
      { uuid: 'm1', parent_message_uuid: '00000000-0000-4000-8000-000000000000', sender: 'human', index: 0, created_at: '2026-10-15T07:06:00Z', content: [{ type: 'text', text: 'hi' }] },
      { uuid: 'm2', parent_message_uuid: 'm1', sender: 'assistant', index: 1, created_at: '2026-10-15T07:06:01Z', content: [{ type: 'text', text: 'Hi there!' }] },
      { uuid: 'm3', parent_message_uuid: 'm2', sender: 'human', index: 2, created_at: '2026-10-15T07:06:02Z', content: [{ type: 'text', text: 'what is today' }] },
      { uuid: 'mx', parent_message_uuid: 'm3', sender: 'assistant', index: 3, created_at: '2026-10-15T07:06:03Z', content: [{ type: 'text', text: 'an edited-away branch' }] },
      { uuid: 'm4', parent_message_uuid: 'm3', sender: 'assistant', index: 4, created_at: '2026-10-15T07:06:04Z', content: [{ type: 'text', text: 'Thursday.' }] },
    ] };
    const rec = S.writeSession(store, conv, { space });
    const sdir = path.join(store.base, rec.session.slice(6, 14));
    const k = crypto.pbkdf2Sync('test-password', 'saltysalt', 1003, 16, 'sha1');
    const raw = fs.readFileSync(path.join(sdir, '.audit-key'));
    const dec = crypto.createDecipheriv('aes-128-cbc', k, Buffer.alloc(16, ' '));
    const hkey = Buffer.from(Buffer.concat([dec.update(raw.subarray(3)), dec.final()]).toString(), 'base64');
    let prev = 'audit-chain-genesis', chainOk = true;
    for (const line of fs.readFileSync(path.join(sdir, 'audit.jsonl'), 'utf8').trim().split('\n')) {
      const { _audit_hmac, ...o } = JSON.parse(line);
      if (crypto.createHmac('sha256', hkey).update(prev).update(JSON.stringify(o)).digest('hex') !== _audit_hmac) chainOk = false;
      prev = _audit_hmac;
    }
    check('sync audit log verifies', chainOk);
    const meta = JSON.parse(fs.readFileSync(path.join(store.base, `${rec.session}.json`), 'utf8'));
    const tr = fs.readFileSync(path.join(sdir, '.claude/projects/session', `${meta.cliSessionId}.jsonl`), 'utf8');
    check('sync keeps the shown branch', tr.includes('Thursday.') && !tr.includes('edited-away') && meta.title === 'What is today');
    check('sync puts the chat in its project', meta.spaceId === space.id && meta.userSelectedFolders[0] === space.folder
      && fs.readFileSync(path.join(space.folder, 'Project instructions.md'), 'utf8') === 'Be brief.' && fs.existsSync(path.join(space.folder, 'notes.md')));
    {
      const spacesFile = path.join(store.base, 'spaces.json');
      const get = () => JSON.parse(fs.readFileSync(spacesFile, 'utf8')).spaces.find((s) => s.id === space.id);
      check('sync fills the project instructions box', get().instructions === 'Be brief.');
      S.writeSpace(store, { uuid: 'p1', name: 'Demo/Pro', prompt_template: 'Be briefer.' }, [], space.id);
      check('re-sync updates instructions it wrote', get().instructions === 'Be briefer.');
      const d = JSON.parse(fs.readFileSync(spacesFile, 'utf8')); d.spaces.find((s) => s.id === space.id).instructions = 'Mine.'; fs.writeFileSync(spacesFile, JSON.stringify(d));
      S.writeSpace(store, { uuid: 'p1', name: 'Demo/Pro', prompt_template: 'Be brief.' }, [], space.id);
      check('re-sync keeps instructions edited in Desktop', get().instructions === 'Mine.');
    }
    check('sync reuses the project on the next run', S.writeSpace(store, { uuid: 'p1', name: 'Demo/Pro' }, [], space.id).id === space.id
      && JSON.parse(fs.readFileSync(path.join(store.base, 'spaces.json'), 'utf8')).spaces.length === 1);
    check('sync sees an untouched copy', S.sessionUntouched(store, rec));
    fs.appendFileSync(path.join(sdir, 'audit.jsonl'), '{}\n');
    check('sync sees a continued copy', !S.sessionUntouched(store, rec));
    const skillSrc = path.join(d3p, 'src-skills', 'morning');
    fs.mkdirSync(skillSrc, { recursive: true });
    fs.writeFileSync(path.join(skillSrc, 'SKILL.md'), '---\nname: morning\n---\n');
    const plug = S.installSkills(store, [{ name: 'morning', dir: skillSrc }], '1.2.3');
    const inst = JSON.parse(fs.readFileSync(path.join(store.base, 'cowork_plugins', 'installed_plugins.json'), 'utf8'));
    const enabled = JSON.parse(fs.readFileSync(path.join(store.base, 'cowork_settings.json'), 'utf8')).enabledPlugins;
    check('sync installs skills as an uploaded plugin', fs.existsSync(path.join(plug, 'skills', 'morning', 'SKILL.md'))
      && inst.plugins['claude-ai-skills@local-desktop-app-uploads'][0].installPath === plug && enabled['claude-ai-skills@local-desktop-app-uploads'] === true
      && store.builtinSkills.has('docx'));
    // sync: a Cowork task the official Desktop ran in the cloud (a session, not a chat).
    check('sync decodes tagged ids', S.taggedUuid('user', 'user_018HLFsqEbptnJnLiiJtAvzn') === '3af7bcf8-ee97-4bb4-898c-8c63cf42ea83'
      && S.coworkProject({ chat_project_id: 'claude_proj_018HLFsqEbptnJnLiiJtAvzn' }) === '3af7bcf8-ee97-4bb4-898c-8c63cf42ea83'
      && S.coworkProject({ chat_project_id: 'cowork_proj_x' }) === null);
    const taskDir = path.join(d3p, 'Arkhe');
    fs.mkdirSync(taskDir);
    const offDir = path.join(d3p, 'official');
    fs.mkdirSync(path.join(offDir, 'local-agent-mode-sessions', acct, 'org1'), { recursive: true });
    fs.writeFileSync(path.join(offDir, 'local-agent-mode-sessions', acct, 'org1', 'remote-session-spaces.json'),
      JSON.stringify({ entries: [{ sessionId: 'cse_01Abc', folders: [taskDir, path.join(d3p, 'gone')] }] }));
    const taskFolders = S.taskFolders(S.officialTaskFolders(offDir), 'session_01Abc');
    const task = { id: 'session_01Abc', title: 'M3/M4 scope', created_at: '2026-10-20T01:00:00Z', updated_at: '2026-10-20T02:00:00Z', tags: ['cowork-remote'], chat_project_id: 'claude_proj_018HLFsqEbptnJnLiiJtAvzn' };
    const tconv = S.coworkConversation(task, [
      { type: 'system', subtype: 'init' },
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'cut the scope' }, created_at: '2026-10-20T01:00:00Z' },
      { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Reading the sheet.' }, { type: 'tool_use', name: 'Read', input: { file_path: 'C:/Arkhe/stories.xlsx' } }] } },
      { type: 'user', uuid: 'r1', message: { content: [{ type: 'tool_result', content: 'rows' }] } },
      { type: 'assistant', uuid: 'x1', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'text', text: 'subagent chatter' }] } },
      { type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'Dropped 3 stories.' }] } },
      { type: 'result', subtype: 'success' },
    ]);
    const trec = S.writeSession(store, tconv, { space, folders: taskFolders });
    const tmeta = JSON.parse(fs.readFileSync(path.join(store.base, `${trec.session}.json`), 'utf8'));
    const ttr = fs.readFileSync(path.join(store.base, trec.session.slice(6, 14), '.claude/projects/session', `${tmeta.cliSessionId}.jsonl`), 'utf8');
    check('sync turns a Cowork task into a chat', tconv.chat_messages.length === 2 && tconv.project_uuid === '3af7bcf8-ee97-4bb4-898c-8c63cf42ea83'
      && ttr.includes('Reading the sheet.') && ttr.includes('[Read: C:/Arkhe/stories.xlsx]') && ttr.includes('Dropped 3 stories.')
      && !ttr.includes('subagent chatter') && !ttr.includes('hmm') && tmeta.title === 'M3/M4 scope');
    check('sync opens a Cowork task on its folders', JSON.stringify(tmeta.userSelectedFolders) === JSON.stringify([space.folder, taskDir]));
    S.removeSession(store, trec.session);

    S.removeSession(store, rec.session);
    check('sync removes a session', !fs.existsSync(sdir) && !fs.existsSync(path.join(store.base, `${rec.session}.json`)));
    // handoff: gateway tasks as it lists them.
    const back = S.writeSession(store, conv, { space });
    const listed = S.gatewaySessions(store).find((x) => x.session === back.session);
    check('handoff lists gateway tasks', listed?.title === 'What is today' && listed.spaceId === space.id && listed.size === back.auditSize);
    const up = path.join(store.base, 'cowork_plugins', 'marketplaces', 'local-desktop-app-uploads', 'my-plugin');
    fs.mkdirSync(path.join(up, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(up, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n');
    const ifile = path.join(store.base, 'cowork_plugins', 'installed_plugins.json');
    const inst2 = JSON.parse(fs.readFileSync(ifile, 'utf8'));
    inst2.plugins['my-plugin@local-desktop-app-uploads'] = [{ scope: 'user', installPath: up }];
    fs.writeFileSync(ifile, JSON.stringify(inst2));
    check('handoff finds the user\'s skills, not the copied ones', JSON.stringify(S.gatewayUserSkills(store).map((x) => x.name)) === '["mine"]');

    // handoff: a claude.ai chat that ran out on an unanswered question, then
    // went on in the gateway with tool calls and an output file.
    const cut = { ...conv, uuid: 'c2', current_leaf_message_uuid: 'm5', chat_messages: [...conv.chat_messages,
      { uuid: 'm5', parent_message_uuid: 'm4', sender: 'human', index: 5, created_at: '2026-10-15T07:06:05Z', content: [{ type: 'text', text: 'làm tiếp phần login đi' }] }] };
    const hrec = S.writeSession(store, cut, { space });
    const hs = S.gatewaySessions(store).find((x) => x.session === hrec.session);
    const tfile = path.join(hs.dir, '.claude/projects/session', `${hs.cli}.jsonl`);
    const line = (o) => fs.appendFileSync(tfile, JSON.stringify(o) + '\n');
    line({ type: 'assistant', uuid: 'g1', timestamp: '2026-10-16T01:00:00Z', message: { id: 'msg_01', role: 'assistant', content: [
      { type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Dùng JWT.' },
      { type: 'tool_use', name: 'Write', input: { file_path: '/w/auth.ts', content: 'x' } },
      { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } });
    line({ type: 'user', uuid: 'g2', timestamp: '2026-10-16T01:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
    line({ type: 'user', uuid: 'g3', timestamp: '2026-10-16T01:01:00Z', message: { role: 'user', content: 'quên mật khẩu để sau' } });
    fs.mkdirSync(path.join(hs.dir, 'outputs', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(hs.dir, 'outputs', 'docs', 'plan.md'), '# Plan\n```js\nx\n```\n');
    fs.writeFileSync(path.join(hs.dir, 'outputs', 'logo.png'), Buffer.from([0x89, 0x50, 0, 1]));
    const turns = S.readTurns(hs);
    const split = S.continuedTurns(turns, hrec);
    check('handoff splits at the copy\'s end, keeping the unanswered question on claude.ai', split.before.at(-1)?.text === 'làm tiếp phần login đi'
      && split.after[0]?.text === 'Dùng JWT.' && split.after.at(-1)?.text === 'quên mật khẩu để sau' && !JSON.stringify(split).includes('secret'));
    const legacy = S.continuedTurns(turns, { session: hrec.session }, S.unansweredQuestion(cut));
    check('handoff splits copies made before leaf was recorded', legacy.before.length === split.before.length && legacy.after.length === split.after.length
      && S.unansweredQuestion(conv) === null);
    const facts = S.handoffFacts(hs, split.after);
    check('handoff facts', JSON.stringify(facts.files) === '["/w/auth.ts"]' && facts.commands[0] === 'npm test'
      && facts.outputs.find((o) => o.path === 'docs/plan.md')?.content.startsWith('# Plan') && facts.outputs.find((o) => o.path === 'logo.png')?.content === null);
    const prompt = S.briefPrompt({ title: hs.title, before: split.before, after: split.after, facts });
    check('handoff prompt', prompt.system.includes('### Next step') && !prompt.system.includes('auth.ts')
      && prompt.user.includes('<end_of_claude_ai_chat') && prompt.user.includes('_[Write: /w/auth.ts]_') && prompt.user.includes('docs/plan.md'));
    const hdoc = S.handoffDoc({ s: hs, conv: cut, after: split.after, facts, brief: '### Goal\nLogin', model: 'sonnet' });
    check('handoff doc', hdoc.startsWith('# Handoff: What is today') && hdoc.includes('https://claude.ai/chat/c2') && hdoc.includes('### Goal\nLogin')
      && hdoc.includes('````\n# Plan\n```js') && hdoc.includes('`logo.png` (4 bytes') && hdoc.includes('## You\n\nquên mật khẩu để sau') && !hdoc.includes('what is today\n'));
    check('handoff doc name and language', S.handoffDocName(hs) === `Handoff - What is today (${hrec.session.slice(6, 14)}).md` && S.looksVietnamese(turns) && !S.looksVietnamese(S.readTurns(listed)));
    check('handoff clips long text at both ends', ((t) => t.startsWith('aa') && t.endsWith('zz') && t.includes('characters left out'))(S.clip('a'.repeat(5000) + 'z'.repeat(5000), 1000)));
  }

  {
    ccgw('credential', 'set', '--login', 'fake-login go', '--name', 'fake-login', '--status', 'echo client tester', '--auto-login');
    const st = ccgw('credential', 'status');
    check('credential status', st.includes('fake-login') && st.includes('client tester') && /4h \d+m left/.test(st), st.split('\n')[0]);
    writeToken(Date.now() - 60_000);
    ccgw('restart');
    const r = await fetchAfterRestart(base + '/v1/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) });
    const body = await r.json();
    check('expired login -> clear error', r.status === 400 && /login expired/.test(body.error?.message), body.error?.message);
    const opened = fs.existsSync(loginLog) ? fs.readFileSync(loginLog, 'utf8').trim().split('\n') : [];
    check('expired login opens the sign-in once', opened.length === 1 && opened[0] === 'fake-login go', JSON.stringify(opened));
    await fetchAfterRestart(base + '/v1/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"messages":[{"role":"user","content":"hi"}]}' });
    check('no second sign-in window', fs.readFileSync(loginLog, 'utf8').trim().split('\n').length === 1);
    writeToken(Date.now() + 5 * 3_600_000);
    ccgw('credential', 'unset');
    ccgw('restart');
    check('credential unset', ccgw('credential', 'status').includes("Claude Code's own login"));
  }

  check('update --check reports newer release', (await ccgwAsync('update', '--check')).stdout.includes('v99.0.0 is available'));
  let refused = '';
  try { await ccgwAsync('update'); } catch (e) { refused = String(e.stderr); }
  check('update refuses a git checkout', refused.includes('git pull'), refused.trim());
  {
    process.env.CCGW_HOME = home;
    process.env.CCGW_UPDATE_URL = releasesUrl;
    const u = await import('../src/update.mjs');
    check('isNewer', u.isNewer('0.4.0', '0.3.9') && u.isNewer('v1.0.0', '0.9.9') && !u.isNewer('0.3.3', '0.3.3') && !u.isNewer('0.3.2', '0.3.10') && !u.isNewer(null, '0.1.0'));
    fs.rmSync(path.join(home, 'update-check.json'), { force: true });
    const before = releaseHits;
    const a = await u.checkForUpdate(), b = await u.checkForUpdate();
    check('auto check hits the network once a day', a === '99.0.0' && b === '99.0.0' && releaseHits - before === 1, `hits=${releaseHits - before}`);
  }

  {
    const envFile = path.join(home, 'openai.env');
    const fakeKey = 'smoke-openai-key';
    fs.writeFileSync(envFile, `export OPENAI_API_KEY="${fakeKey}" # test key\n`);
    ccgw('provider', 'openai', '--env-file', envFile, '--model', 'gpt-smoke', '--alias', 'claude-opus-5-5');
    const configText = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    check('OpenAI provider saves the source path without the key', configText.includes('openai.env') && !configText.includes(fakeKey));
    ccgw('restart');
    const h = await (await fetchAfterRestart(base + '/health')).json();
    check('OpenAI provider starts without warming Claude Code', h.provider === 'openai' && h.warm === 0);
    const models = await (await fetchAfterRestart(base + '/v1/models', { headers: auth })).json();
    check('OpenAI advertises each Claude slot and preserves its configured override',
      models.data.length === 3
      && models.data.find((m) => m.id === 'claude-opus-5-5')?.display_name.includes('gpt-smoke')
      && models.data.find((m) => m.id === 'claude-sonnet-5')?.display_name.includes('gpt-6.1-terra')
      && models.data.find((m) => m.id === 'claude-haiku-4-5-20251001')?.display_name.includes('gpt-5.4-mini'));
    ccgw('provider', 'claude');
    ccgw('provider', 'map', 'claude-sonnet-5=gpt-map', 'claude-haiku-4-5-20251001=gpt-5.4-mini');
    const savedConfig = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    const mapped = savedConfig();
    check('OpenAI map sets slots one by one and keeps the older override',
      JSON.stringify(mapped.openAIModelMap) === '{"claude-opus-5-5":"gpt-smoke","claude-sonnet-5":"gpt-map"}' && !mapped.openAIModel);
    check('OpenAI map leaves the provider in use alone', mapped.inferenceProvider === 'claude');
    const { chatModels, openAISlots } = await import('../src/openai.mjs');
    check('OpenAI slots resolve mapped and default models', openAISlots(mapped).map((s) => s.model).join() === 'gpt-smoke,gpt-map,gpt-5.4-mini');
    ccgw('provider', 'map', 'claude-sonnet-5=');
    check('OpenAI map with no model restores that default', JSON.stringify(savedConfig().openAIModelMap) === '{"claude-opus-5-5":"gpt-smoke"}');
    let badMap = '';
    try { ccgw('provider', 'map', 'claude-nope=gpt-x'); } catch (e) { badMap = String(e.stderr) + e.stdout; }
    check('OpenAI map rejects unknown slots', badMap.includes('claude-opus-5-5'));
    ccgw('provider', 'openai', '--auto');
    check('OpenAI --auto clears the map', !savedConfig().openAIModelMap);
    check('OpenAI model list keeps chat models, newest first, without duplicates',
      chatModels(['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-6.10-sol', 'gpt-6.2-sol', 'gpt-5.2-pro', 'gpt-5.2-pro-2025-12-11', 'gpt-5.3-codex', 'gpt-image-2', 'whisper-1', 'gpt-realtime', 'gpt-9-2030-01-01', 'gpt-5-search-api']).join()
        === 'gpt-9-2030-01-01,gpt-6.10-sol,gpt-6.2-sol,gpt-4o');
    const bad = await fetchAfterRestart(base + '/v1/messages', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"messages":[]}',
    });
    check('OpenAI provider rejects invalid messages before contacting upstream', bad.status === 400);
    const { handleOpenAI } = await import('../src/openai.mjs');
    const fetchBeforeProbe = globalThis.fetch;
    const budgets = [];
    const routedModels = [];
    try {
      globalThis.fetch = async (_url, options) => {
        const payload = JSON.parse(options.body);
        budgets.push(payload.max_completion_tokens);
        routedModels.push(payload.model);
        return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
      };
      for (const [model, content] of [
        ['claude-opus-5-5', '.'],
        ['claude-sonnet-5-5', 'Reply in one token.'],
        ['claude-haiku-5-5', 'Reply in one token.'],
      ]) {
        const response = Object.assign(new EventEmitter(), { writeHead() {}, end() {} });
        await handleOpenAI({
          model, max_tokens: 1, messages: [{ role: 'user', content }],
        }, response, { openAIEnvFile: envFile });
      }
    } finally {
      globalThis.fetch = fetchBeforeProbe;
    }
    check('Desktop connection probe gets an OpenAI budget without changing normal requests',
      budgets.join(',') === '32,1,1');
    check('OpenAI routes requested Claude models by slot, including newer Claude IDs',
      routedModels.join(',') === 'gpt-6.2-sol,gpt-6.1-terra,gpt-5.4-mini');

    const references = [{ type: 'tool_reference', tool_name: 'fixture_lookup' }];
    const searchResult = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content: references }, ...references],
    };
    let toolSearchRequest;
    try {
      globalThis.fetch = async (_url, options) => {
        toolSearchRequest = JSON.parse(options.body);
        return new Response(JSON.stringify({ output: [] }));
      };
      const response = Object.assign(new EventEmitter(), { writeHead() {}, end() {} });
      await handleOpenAI({
        max_tokens: 128,
        messages: [
          { role: 'user', content: 'Find the fixture tool.' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_search', name: 'search_tools', input: {} }] },
          searchResult,
        ],
        tools: [{ name: 'fixture_lookup', defer_loading: true, input_schema: { type: 'object' } }],
      }, response, { openAIEnvFile: envFile, openAIModel: 'gpt-6.2-sol' });
    } finally {
      globalThis.fetch = fetchBeforeProbe;
    }
    check('OpenAI keeps discovered tools and translates Anthropic tool references',
      toolSearchRequest?.tools[0].name === 'fixture_lookup'
      && toolSearchRequest.input.some((item) => item.type === 'function_call_output'
        && item.call_id === 'toolu_search' && item.output.includes('fixture_lookup'))
      && toolSearchRequest.input.at(-1).content[0].text.includes('fixture_lookup'));

    ccgw('provider', 'claude');
    ccgw('restart');
    const restored = await (await fetchAfterRestart(base + '/health')).json();
    check('provider switches back to Claude Code', restored.provider === 'claude');
  }

  {
    const envFile = path.join(home, 'deepseek.env');
    fs.writeFileSync(envFile, 'DEEPSEEK_API_KEY=sk-deep-smoke\n');
    ccgw('provider', 'deepseek', '--env-file', envFile);
    ccgw('restart');
    const h = await (await fetchAfterRestart(base + '/health')).json();
    const models = await (await fetchAfterRestart(base + '/v1/models', { headers: auth })).json();
    const count = await fetchAfterRestart(base + '/v1/messages/count_tokens', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"messages":[{"role":"user","content":"hi"}]}' });
    check('DeepSeek mode starts without Claude Code and names its models', h.provider === 'deepseek' && h.warm === 0
      && models.data.map((m) => m.display_name).join() === 'Opus 5.5 · DeepSeek V4 Pro,Sonnet 5 · DeepSeek V4.1 Flash,Haiku 4.5 · DeepSeek V4.1 Flash' && (await count.json()).input_tokens > 0);

    ccgw('provider', 'map', 'deepseek', 'claude-opus-5-5=deepseek-flash', 'claude-sonnet-5=deepseek-flash');
    const dsConfig = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    check('DeepSeek map saves only what differs from the default', JSON.stringify(dsConfig.deepseekModelMap) === '{"claude-opus-5-5":"deepseek-flash"}' && dsConfig.inferenceProvider === 'deepseek');
    ccgw('provider', 'map', 'deepseek', 'claude-opus-5-5=');
    check('DeepSeek map with no model restores the default', !JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).deepseekModelMap);

    const { proxyDeepSeek, deepSeekModels } = await import('../src/deepseek.mjs');
    const { testApiKey } = await import('../src/provider-test.mjs');
    const realFetch = globalThis.fetch;
    let sent;
    let dsMap;
    const request = { model: 'claude-opus-5-5', messages: [], tools: [{ type: 'custom', name: 'a', input_schema: {} }, { type: 'web_search_20250305', name: 'web_search' }] };
    const proxy = http.createServer((req, res) => proxyDeepSeek(req, res, { deepseekEnvFile: envFile, deepseekModelMap: dsMap }, request));
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      globalThis.fetch = async (url, options) => { sent = { url, ...options }; return new Response('{"ok":1}', { headers: { 'content-type': 'application/json' } }); };
      const r = await realFetch(`http://127.0.0.1:${proxy.address().port}`, { method: 'POST', headers: { ...auth, connection: 'close' }, body: '{}' });
      const body = JSON.parse(sent.body);
      check('DeepSeek proxy uses its own key and drops the custom tool type', r.status === 200 && sent.url === 'https://api.deepseek.com/anthropic/v1/messages'
        && sent.headers['x-api-key'] === 'sk-deep-smoke' && !sent.headers.authorization && !('type' in body.tools[0]) && body.tools[1].type === 'web_search_20250305' && body.model === 'claude-opus-5-5');

      dsMap = { 'claude-opus-5-5': 'deepseek-flash' };
      const routed = [];
      for (const model of ['claude-opus-5-5', 'claude-opus-4-1', 'claude-sonnet-5']) {
        request.model = model;
        await realFetch(`http://127.0.0.1:${proxy.address().port}`, { method: 'POST', headers: { ...auth, connection: 'close' }, body: '{}' });
        routed.push(JSON.parse(sent.body).model);
      }
      check('DeepSeek proxy sends mapped slots to their model, older ids included, and leaves the rest', routed.join() === 'deepseek-flash,deepseek-flash,claude-sonnet-5'
        && deepSeekModels({ deepseekModelMap: dsMap })[0].display_name === 'Opus 5.5 · DeepSeek V4.1 Flash');

      const reply = (status, body) => { globalThis.fetch = async (url, options) => { sent = { url, ...options }; return new Response(JSON.stringify(body), { status }); }; };
      reply(200, { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '8.50' }] });
      const rich = await testApiKey('deepseek', 'k');
      reply(200, { is_available: false, balance_infos: [] });
      const broke = await testApiKey('deepseek', 'k');
      reply(429, { error: { code: 'api_key_spend_limit_exceeded', message: 'limit' } });
      const limited = await testApiKey('openai', 'k');
      const small = JSON.parse(sent.body).max_completion_tokens <= 32;
      reply(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const wrong = await testApiKey('anthropic', 'k');
      reply(200, {});
      const fine = await testApiKey('anthropic', 'k');
      globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
      const offline = await testApiKey('openai', 'k');
      check('provider test tells a working key from a wrong, empty, limited or unreachable one',
        rich.ok && !JSON.stringify(rich).includes('8.50') && broke.status === 402 && !limited.ok && limited.code === 'api_key_spend_limit_exceeded' && small
        && wrong.status === 401 && fine.ok && offline.code === 'network');
    } finally {
      globalThis.fetch = realFetch;
      await new Promise((resolve) => proxy.close(resolve));
    }
    ccgw('provider', 'claude');
    const none = JSON.parse(ccgw('provider', 'test', 'anthropic', '--json'));
    check('provider test without a key', none.ok === false && none.code === 'no_key');
  }

  {
    const envFile = path.join(home, 'anthropic.env');
    fs.writeFileSync(envFile, 'ANTHROPIC_API_KEY="sk-ant-smoke"\n');
    ccgw('provider', 'anthropic', '--env-file', envFile);
    ccgw('restart');
    const h = await (await fetchAfterRestart(base + '/health')).json();
    check('Anthropic API mode starts without Claude Code', h.provider === 'anthropic' && h.warm === 0);
    const denied = await fetchAfterRestart(base + '/v1/models');
    const unavailable = await fetchAfterRestart(base + '/v1/organizations', { headers: auth });
    check('Anthropic proxy requires the local key and limits its routes', denied.status === 401 && unavailable.status === 404);

    const { proxyAnthropic } = await import('../src/anthropic.mjs');
    const originalFetch = globalThis.fetch;
    const stream = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    let upstream;
    const proxy = http.createServer((req, res) => proxyAnthropic(req, res, { anthropicEnvFile: envFile }, '/v1/messages', '?beta=true'));
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      globalThis.fetch = async (url, options) => {
        const chunks = [];
        for await (const chunk of options.body) chunks.push(chunk);
        upstream = { url, headers: options.headers, redirect: options.redirect, body: Buffer.concat(chunks).toString() };
        return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_smoke' } });
      };
      const body = '{"stream":true,"messages":[{"role":"user","content":"hi"}]}';
      const response = await originalFetch(`http://127.0.0.1:${proxy.address().port}`, {
        method: 'POST', headers: { ...auth, 'x-api-key': 'local-key', 'anthropic-beta': 'test-beta', connection: 'close' }, body,
      });
      check('Anthropic proxy replaces local credentials and preserves request body and beta flags',
        upstream?.url === 'https://api.anthropic.com/v1/messages?beta=true'
        && upstream.redirect === 'error' && upstream.headers['x-api-key'] === 'sk-ant-smoke'
        && !upstream.headers.authorization && upstream.headers['anthropic-beta'] === 'test-beta' && upstream.body === body);
      check('Anthropic proxy relays streaming responses and request IDs',
        response.status === 200 && response.headers.get('request-id') === 'req_smoke' && await response.text() === stream);
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise((resolve) => proxy.close(resolve));
    }

    const { upstreamBody } = await import('../src/anthropic.mjs');
    check('Anthropic API gets the plain name of a 1M model', JSON.parse(upstreamBody('{"model":"claude-opus-5-5[1m]","max_tokens":1}').text).model === 'claude-opus-5-5'
      && upstreamBody('{"model":"claude-opus-5-5"}').text === '{"model":"claude-opus-5-5"}' && upstreamBody('{oops').text === '{oops');

    // A chat carried over from another source holds thinking the API did not sign.
    const { meter } = await import('../src/usage.mjs');
    const sentBodies = [], lines = [];
    const chat = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'y' }, { type: 'text', text: 'b' }] }, { role: 'user', content: 'c' }] };
    const refuse = (message, status = 400) => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), { status });
    let answers;
    const metered = http.createServer((req, res) => {
      meter(res, { provider: 'anthropic', model: 'claude-opus-5-5', log: (l) => lines.push(l) });
      proxyAnthropic(req, res, { anthropicEnvFile: envFile }, '/v1/messages', '', undefined, JSON.stringify(chat));
    });
    await new Promise((resolve) => metered.listen(0, '127.0.0.1', resolve));
    const ask = async () => { const r = await originalFetch(`http://127.0.0.1:${metered.address().port}`, { method: 'POST', headers: { connection: 'close' }, body: '{}' }); return { status: r.status, text: await r.text() }; };
    try {
      globalThis.fetch = async (_url, options) => { sentBodies.push(JSON.parse(options.body)); return answers.shift(); };
      const events = [{ type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 9, cache_read_input_tokens: 100, output_tokens: 1 } } }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'say "usage": {"input_tokens": 999} é' } }, { type: 'message_delta', delta: {}, usage: { output_tokens: 42 } }].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
      // Cut in the middle of lines and of a letter, as a network would.
      const bytes = new TextEncoder().encode(events);
      const pieces = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
      answers = [refuse('messages.1.content.0: Invalid `signature` in `thinking` block'), new Response(pieces, { headers: { 'content-type': 'text/event-stream' } })];
      const ok = await ask();
      check('foreign thinking is dropped and the request sent again', ok.status === 200 && ok.text === events && sentBodies.length === 2
        && sentBodies[1].messages[1].content.length === 1 && sentBodies[1].messages[1].content[0].type === 'text');
      answers = [refuse('Your credit balance is too low to access the Anthropic API.')];
      const poor = await ask();
      check('any other refusal is passed on as it is', poor.status === 400 && poor.text.includes('credit balance') && sentBodies.length === 3);
      await new Promise((r) => setTimeout(r, 100));
      check('the log says why a request failed', lines[0].startsWith('anthropic claude-opus-5-5 200 in=109 out=42') && lines[1].includes('400 error: Your credit balance is too low'), lines.join(' | '));
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise((resolve) => metered.close(resolve));
    }
  }

  {
    // Codex CLI, played by test/fake-codex.mjs.
    const configFile = path.join(home, 'config.json');
    const codexLog = path.join(home, 'codex-calls.log');
    fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, 'utf8')), codexPath: path.join(root, 'test/fake-codex.mjs') }));
    env.FAKE_CODEX_LOG = codexLog;
    const tested = JSON.parse(ccgw('provider', 'test', 'codex', '--json'));
    check('provider test codex', tested.ok && tested.detail === 'ChatGPT', JSON.stringify(tested));
    const list = JSON.parse(ccgw('provider', 'models', 'codex', '--json'));
    check('provider models codex', list.slots.length === 3 && list.models.join() === 'gpt-6.3-astra,gpt-6.1-terra');
    ccgw('provider', 'map', 'codex', 'claude-sonnet-5=gpt-6.3-astra');
    ccgw('provider', 'codex');
    fs.rmSync(codexLog);
    const usageFile = path.join(home, 'usage.jsonl');
    fs.rmSync(usageFile, { force: true });
    ccgw('restart');
    const h = await (await fetchAfterRestart(base + '/health')).json();
    const { data } = await (await fetchAfterRestart(base + '/v1/models', { headers: auth })).json();
    check('Codex mode starts and names its models', h.provider === 'codex' && data[1].display_name === 'Sonnet 5 · Codex gpt-6.3-astra', data.map((m) => m.display_name).join(', '));

    const post = async (body) => {
      const r = await fetchAfterRestart(base + '/v1/messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ max_tokens: 100, ...body }) });
      return { status: r.status, text: await r.text() };
    };
    const events = (r) => r.text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
    const textOf = (r) => events(r).map((e) => e.delta?.text || '').join('');
    const calls = () => fs.readFileSync(codexLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const user = (content) => ({ role: 'user', content }), assistant = (content) => ({ role: 'assistant', content });

    const one = JSON.parse((await post({ model: 'claude-opus-5-5[1m]', messages: [user('hi')] })).text);
    check('Codex answers a plain request, without ChatGPT citation marks', one.content[0].text === 'echo: hi .' && one.stop_reason === 'end_turn' && one.usage.input_tokens === 30 && one.usage.cache_read_input_tokens === 20, JSON.stringify(one));
    const thread = calls().find((c) => c.method === 'thread/start').params;
    check('Codex runs without its shell, MCP servers or saved threads', thread.environments.length === 0 && thread.sandbox === 'read-only' && thread.approvalPolicy === 'never' && thread.ephemeral && thread.config.mcp_servers.mine.enabled === false);

    const chat = [user('first')];
    const s1 = await post({ model: 'claude-haiku-4-5-20251001', stream: true, system: 'Be brief.', messages: chat });
    chat.push(assistant([{ type: 'text', text: textOf(s1) }]), user('second'));
    const s2 = await post({ model: 'claude-haiku-4-5-20251001', stream: true, system: 'Be brief.', messages: chat });
    const started = calls().filter((c) => c.method === 'thread/start');
    check('a follow-up continues its Codex thread', textOf(s2).startsWith('echo: second') && started.length === 2 && started[1].params.baseInstructions === 'Be brief.');
    check('a default the plan lacks gives way to its own', calls().findLast((c) => c.method === 'turn/start').params.model === 'gpt-6.3-astra');

    const tools = [{ name: 'mcp__wx__get', description: 'd', input_schema: { type: 'object' } }];
    const ask = [user([{ type: 'text', text: 'weather please' }])];
    const t1 = await post({ stream: true, tools, messages: ask });
    const uses = events(t1).filter((e) => e.content_block?.type === 'tool_use').map((e) => e.content_block);
    check('tool calls made together reach the client together, under their own names', uses.length === 2 && uses.every((u) => u.name === 'mcp__wx__get') && events(t1).some((e) => e.delta?.stop_reason === 'tool_use')
      && calls().findLast((c) => c.method === 'thread/start').params.dynamicTools[0].name === 'app__wx__get');
    ask.push(assistant(uses.map((u) => ({ ...u, input: {} }))), user(uses.map((u, i) => ({ type: 'tool_result', tool_use_id: u.id, content: `r${i}` }))));
    const t2 = await post({ stream: true, tools, messages: ask });
    check('tool results resume the turn', textOf(t2) === 'tools said r0 + r1', textOf(t2));

    const foreign = await post({ stream: true, tools, messages: [user('weather?'), assistant([{ type: 'thinking', thinking: 'x', signature: 'y' }, { type: 'tool_use', id: 'toolu_x', name: 'mcp__wx__get', input: { a: 1 } }]), user([{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'rain' }])] });
    const injected = calls().findLast((c) => c.method === 'thread/inject_items').params.items;
    check('a chat from another source keeps its history', foreign.status === 200 && injected.map((i) => i.type).join() === 'message,function_call,function_call_output' && injected[1].name === 'app__wx__get' && injected[2].output[0].text === 'rain');
    const limited = await post({ messages: [user('fail')] });
    check('a used-up plan is a 429 with its reason', limited.status === 429 && limited.text.includes('over the limit'));
    const unsupported = await post({ messages: [user([{ type: 'document', source: { type: 'base64', data: 'x' } }])] });
    check('Codex refuses an unsupported block', unsupported.status === 400);

    await new Promise((r) => setTimeout(r, 150));
    const rows = fs.readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    check('every request is counted, with the real model and no text', rows.length === 8 && rows[0].model === 'gpt-6.3-astra' && rows[0].input === 30 && rows[0].output === 7 && rows[0].cacheRead === 20
      && rows[3].output === 0 && rows[4].output === 14 && rows[6].status === 429 && !JSON.stringify(rows).includes('echo'), JSON.stringify(rows.map((r) => [r.status, r.input, r.output])));
    const report = JSON.parse(ccgw('usage', '--json'));
    check('usage adds it up', report.requests === 8 && report.sources[0].name === 'Codex CLI' && report.sources[0].failed === 2 && report.sources[0].total === 6 * 57, JSON.stringify(report.sources));
    check('usage prints a table', ccgw('usage', '--days', '1').includes('gpt-6.3-astra'));

    // ---- auto route: Claude Code cannot start here, Codex can answer
    const setConf = (c) => fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, 'utf8')), ...c }));
    const { faultOf, Router, attempt } = await import('../src/route.mjs');
    check('auto route: tells the source\'s fault from the request\'s', faultOf(429, '') === 'limit' && faultOf(400, 'Your credit balance is too low') === 'credit' && faultOf(400, 'The Claude Code login expired. Sign in') === 'auth'
      && faultOf(529, '') === 'down' && !faultOf(400, 'prompt is too long: 250000 tokens') && !faultOf(409, 'conversation is busy') && !faultOf(400, 'messages: at least one message is required'));
    {
      // DeepSeek has no readable key here, so it is skipped
      setConf({ autoRoute: true, autoRouteOrder: ['deepseek', 'codex', 'claude'], deepseekKeySource: undefined, deepseekEnvFile: path.join(home, 'missing.env') });
      const r = new Router('claude');
      const first = r.order().join();
      r.rest('claude', 'limit');
      const resting = r.order().join(), state = r.state();
      r.rest('claude', 'limit', '7200');
      const asked = r.restOf('claude').until - Date.now();
      r.rest('codex', 'down');
      const allDown = r.order().join(), held = r.order('codex').join();
      r.resting.get('claude').until = Date.now() - 1;
      const back = r.order().join();
      setConf({ touched: 1 });
      fs.utimesSync(configFile, new Date(), new Date(Date.now() + 5000));
      check('auto route: order, rest and return', first === 'claude,codex' && resting === 'codex' && state.serving === 'codex' && state.resting.claude.why === 'limit' && asked > 7_100_000
        && allDown === 'claude,codex' && held === 'codex,claude' && back === 'claude' && r.order().join() === 'claude,codex', [first, resting, allDown, held, back].join(' | '));
    }
    {
      // A source that fails says nothing to the client; one that works streams at once.
      const seen = [];
      const s = http.createServer(async (_req, res) => {
        const bad = await attempt(res, async () => { res.writeHead(429, { 'retry-after': '9' }); res.write('{"error":'); res.end('{"message":"no"}}'); });
        const thrown = await attempt(res, async () => { throw new Error('spawn failed'); });
        seen.push(bad, thrown, res.headersSent);
        seen.push(await attempt(res, async () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('a'); setTimeout(() => res.end('b'), 20); }));
      });
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const r = await fetch(`http://127.0.0.1:${s.address().port}`, { headers: { connection: 'close' } });
      const text = await r.text();
      s.close();
      check('auto route: a failed try leaves no trace in the reply', r.status === 200 && text === 'ab' && seen[0].status === 429 && seen[0].headers['retry-after'] === '9' && seen[0].body === '{"error":{"message":"no"}}' && seen[1].status === 500 && seen[2] === false && seen[3] === null);
    }
    setConf({ inferenceProvider: 'claude', claudePath: path.join(home, 'no-such-claude'), autoRoute: undefined });
    ccgw('restart');
    const rowsNow = () => fs.readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const off = await post({ stream: true, messages: [user('hi')] });
    const autoOf = async () => (await (await fetchAfterRestart(base + '/health')).json()).auto;
    check('auto route off: the failure is the answer', off.status >= 500 && (await autoOf()).on === false);
    check('auto route: on from the command line', ccgw('provider', 'auto', 'on').includes('Auto route: on') && ccgw('provider', 'auto', 'order', 'codex,claude').includes('→ Codex CLI'));
    const moved = await post({ stream: true, messages: [user('hi')] });
    await new Promise((r) => setTimeout(r, 100));
    const [passed, took] = rowsNow().slice(-2), now = await autoOf();
    check('auto route: the next source answers the same request, without a restart', moved.status === 200 && textOf(moved) === 'echo: hi .' && passed.provider === 'claude' && passed.next === 'codex' && took.provider === 'codex' && took.status === 200, JSON.stringify([passed, took]));
    check('auto route: the failing source rests', now.on && now.serving === 'codex' && now.resting.claude.why === 'down', JSON.stringify(now));
    const n = rowsNow().length;
    const turn = [user('weather')];
    const w1 = await post({ stream: true, tools, messages: turn });
    const wUses = events(w1).filter((e) => e.content_block?.type === 'tool_use').map((e) => e.content_block);
    fs.utimesSync(configFile, new Date(), new Date(Date.now() + 9000)); // settings touched: Claude Code is first again
    const w2 = await post({ stream: true, tools, messages: [...turn, assistant(wUses.map((u) => ({ ...u, input: {} }))), user(wUses.map((u, i) => ({ type: 'tool_result', tool_use_id: u.id, content: `x${i}` })))] });
    await new Promise((r) => setTimeout(r, 100));
    check('auto route: a resting source is not asked, and tool results go back to who asked', textOf(w2) === 'tools said x0 + x1' && rowsNow().length === n + 2, textOf(w2));
    const none = await post({ messages: [user('fail')] });
    check('auto route: when nobody can, the first failure says so', none.status >= 400 && none.text.includes('ccgw also tried codex: Codex: over the limit'), none.text);
    const own = await post({ messages: [] });
    check('auto route: a bad request is not passed around', own.status === 400 && !own.text.includes('also tried'));
    const auto = JSON.parse(ccgw('provider', 'auto', '--json'));
    check('auto route: status', auto.on && auto.chosen === 'claude' && auto.standIns[0].id === 'codex' && auto.standIns[0].ready);
    check('usage: a passed-on try is not a request of its own', JSON.parse(ccgw('usage', '--json')).sources.every((s) => s.name !== 'Claude Code' || s.requests === rowsNow().filter((r) => r.provider === 'claude' && !r.next).length));
    ccgw('provider', 'auto', 'off');
    setConf({ claudePath: undefined, autoRouteOrder: undefined });
    ccgw('provider', 'claude');
    ccgw('restart');
  }

  ccgw('stop');
  let down = false;
  try { await fetch(base + '/health', { signal: AbortSignal.timeout(1000) }); } catch { down = true; }
  check('stop', down);
  check('status stopped', ccgw('status').includes('stopped'));
} catch (e) {
  check('unexpected error', false, e.stack || e.message);
  try { console.log(fs.readFileSync(path.join(home, 'gateway.log'), 'utf8')); } catch {}
  try { ccgw('stop'); } catch {}
}

releases.close();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
