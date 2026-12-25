<div align="center">

<img src=".github/assets/icon.png" width="128" alt="ccgw icon" />

# ccgw

**Use Claude Code, the Claude API, or OpenAI with Claude Desktop.**

The Node.js gateway connects Claude Desktop to your logged-in `claude` CLI, to the Claude API, or to OpenAI. The native macOS gateway uses Claude Code.

<p>
  <img alt="Node 18.17+" src="https://img.shields.io/badge/node-18.17%2B-339933?logo=node.js&logoColor=white" />
  <img alt="macOS · Windows · Linux" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-supported-000000" />
  <img alt="Claude Code" src="https://img.shields.io/badge/backend-Claude%20Code%20CLI-D97757" />
  <img alt="Claude Desktop" src="https://img.shields.io/badge/client-Claude%20Desktop%20(Gateway)-D97757" />
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-6E7781" />
</p>

<a href="#ccgw-desktop-app-macos">Desktop app</a> ·
<a href="#features">Features</a> ·
<a href="#getting-started">Getting started</a> ·
<a href="#guide">Guide</a> ·
<a href="#connectors">Connectors</a> ·
<a href="#how-it-works">How it works</a> ·
<a href="#reference">Reference</a>

<br /><br />

<img src=".github/assets/demo.gif" width="680" alt="ccgw's interactive menu: status panel, connection info, connectors" />

</div>

---

## CCGW Desktop app (macOS)

Prefer a window to a terminal? **CCGW Desktop** is a native macOS app (Rust + Tauri) with the gateway built in. No Node.js needed: it only needs Claude Code installed and logged in (`claude`).

<p align="center">
  <a href="https://github.com/haonguyenstech/ccgw/releases/download/desktop-v0.1.0/CCGW-Desktop-macos-arm64.zip"><b>⬇️ Download CCGW Desktop 0.1.0 for macOS (Apple Silicon)</b></a>
</p>

<p align="center"><img src=".github/assets/desktop.png" width="760" alt="CCGW Desktop: gateway status, requests, tokens and plan usage" /></p>

**Install**

1. Unzip `CCGW-Desktop-macos-arm64.zip` and drag **CCGW Desktop.app** into **Applications**.
2. The app is not notarized yet, so macOS blocks the first launch. Clear the download flag once:
   ```sh
   xattr -dr com.apple.quarantine "/Applications/CCGW Desktop.app"
   ```
   (or open it, then **System Settings → Privacy & Security → Open Anyway**).
3. Open it. The gateway starts on `http://127.0.0.1:8799` with its own API key. The CLI uses `8787`, so both can run side by side.

**What's inside**

| Tab | |
|---|---|
| Overview · Activity | Start/stop the gateway, URL and key, every request with model, time and tokens, your Claude plan usage |
| Claude Desktop | Open and close the Gateway and Official (claude.ai) windows, side by side |
| Sync | Sync from claude.ai, hand off back to claude.ai, and add the **read-sync** skill |
| MCP | Connectors for both windows: presets, any URL or command, enable/disable, "ask first" for Gateway |
| Skills | Install a skill folder to the Gateway (`~/.claude/skills`) or upload it to your claude.ai account |
| Settings | Host, port, Claude Code path, start on launch, rotate the key |

The gateway bridges Desktop's tool calls, streams replies as they come and keeps one Claude Code process per conversation. Source: [`desktop/`](desktop/); build with `cd desktop/src-tauri && cargo tauri build`.

---

## Features

### 🔌 A gateway for Claude Desktop
- Desktop's **Configure third-party inference → Gateway** points at `http://127.0.0.1:8787`. The default provider uses your locally installed `claude` and its login.
- **Tool calls are bridged**, so Desktop's own tools, Cowork and artifacts work as usual.
- **Fast follow-ups**: one CLI process stays alive per conversation, and a pre-warmed process is ready for the next new one.
- **Stop keeps the session**: after Stop, the next message carries on in the same Claude Code session instead of rebuilding it from the transcript.
- **New Claude models appear by themselves**: with Claude Code as the source, the list comes from your `claude` CLI (current and previous version of each model). Keep the CLI up to date.
- **1M context** models are exposed when your account has them (`expose1m`).

### Use a DeepSeek API key

```sh
ccgw provider key deepseek
ccgw provider deepseek
ccgw restart
```

ccgw sends messages to DeepSeek's Anthropic-compatible API, which answers Opus with DeepSeek V4 Pro and Sonnet or Haiku with V4.1 Flash. To change that, list the models with `ccgw provider models deepseek` and map any of them: `ccgw provider map deepseek claude-opus-5-5=deepseek-flash`. `--env` and `--env-file PATH` read `DEEPSEEK_API_KEY` instead of a saved key.

`ccgw provider test deepseek` (or `claude`, `codex`, `anthropic`, `openai`) checks that a key or sign-in works. For OpenAI and Anthropic it sends one very short message, which also shows an empty balance or a spend limit.

### Use an Anthropic API key

Choose **Enter or change Anthropic API key**, **Switch to Anthropic API**, then **Restart** in the terminal menu. The same options are available from the CLI:

```sh
ccgw provider key anthropic
ccgw provider anthropic
ccgw restart
```

You can also run `ccgw provider anthropic --env` with `ANTHROPIC_API_KEY` exported in the gateway's environment, or select a dotenv file with `--env-file PATH`. Claude Desktop connects using the local gateway key from `ccgw info`. ccgw sends model discovery, Messages (including streaming and tools), and token counting to the Claude API using the Anthropic key.

### Use the Codex CLI as the inference provider

If the [Codex CLI](https://developers.openai.com/codex/cli) is installed and signed in (`codex login`), Claude Desktop can run on your ChatGPT plan, without an API key:

```bash
ccgw provider codex
ccgw restart
```

ccgw keeps one `codex app-server` running and gives each conversation its own unsaved thread with Desktop's tools. Codex's own shell, MCP servers, plugins and hooks are switched off in these threads; your global `~/.codex/AGENTS.md` still applies, because Codex has no switch for it. Text, images, streaming, tools and web search work; PDF blocks do not. Opus maps to GPT-6.3 Astra, Sonnet to GPT-6.1 Terra and Haiku to GPT-5.6 Luna, or to your plan's default model when it lacks one of them. Change that with `ccgw provider models codex` and `ccgw provider map codex claude-opus-5-5=gpt-6.2-sol`.

### Use OpenAI as the inference provider

The Node.js gateway can translate Claude Desktop requests to OpenAI Chat Completions.
In the `ccgw` menu, select **Enter or change OpenAI API key**, paste your key in the hidden prompt, then select **Switch to OpenAI** and **Restart**. The key is stored locally in a separate file with owner-only permissions on macOS and Linux. You can also open the hidden prompt with `ccgw provider key`.

To use a project environment file instead:

```sh
ccgw provider openai --env-file /path/to/project/.env
ccgw restart
```

The file must define `OPENAI_API_KEY`. ccgw stores the file path and reads the key when sending a request. Use `ccgw provider openai --env` to read `OPENAI_API_KEY` from the gateway process's environment instead. Claude Desktop automatically maps Opus 5.5 to GPT-6.2 Sol, Sonnet to GPT-6.1 Terra, and Haiku to GPT-5.4 mini. Existing overrides still apply to their selected slot. To choose the OpenAI model behind each Claude model, list yours with `ccgw provider models`, then map any slot: `ccgw provider map claude-opus-5-5=gpt-6.3-astra` (add more pairs to map more; an empty model restores that slot's default). This does not change the provider in use. Use `ccgw provider openai --auto` to restore all default mappings. Claude Desktop still connects to ccgw with the base URL and local gateway key shown by `ccgw info`. Start a new chat after switching so the new provider receives a fresh conversation.

OpenAI mode supports text, images, streaming, and client-side function tools. Anthropic hosted tools and document blocks require the Claude Code provider. To switch back, run `ccgw provider claude` and `ccgw restart`. Both providers are also selectable from the terminal menu.

### 🖥️ One menu for everything
Run `ccgw` with no arguments: the logo plays in, then a status panel (gateway, Desktop mode, the official Desktop, connectors, permissions, version) sits above the actions. It is keyboard-only, so selecting text in the terminal works as usual. Every item is also a plain command for scripts.

### 🔁 Switch Desktop modes without logging out
`ccgw desktop gateway` / `ccgw desktop login` flips Claude Desktop between the gateway and your claude.ai account. Both sessions survive the switch.

### 🪟 Gateway and claude.ai side by side
`ccgw desktop official` opens a second Claude Desktop signed in to your claude.ai account next to the gateway one (macOS and Windows). `ccgw desktop open` opens the gateway one, `ccgw desktop both` (*Open both*) the two together, and `ccgw desktop quit-both` (*Quit both*) quits them both while the gateway keeps running. Restarting either never logs the other out.

### 🔄 Carry on when claude.ai runs out
`ccgw sync` copies claude.ai chats, projects and skills into the gateway Desktop, so you keep going there. `ccgw handoff` brings the work back to the chat's claude.ai project when it has usage again: a note of what was done and what is next, plus the whole continuation.

### 🧩 Connectors from the terminal
Gateway mode has no claude.ai connector directory, so ccgw adds them for you:

| | |
|---|---|
| **Sign in via browser** | ClickUp, Linear, Notion, Atlassian (Jira/Confluence), Sentry, Figma, or any remote MCP URL. OAuth runs in Desktop. |
| **Gmail** | A local MCP server over the Gmail API: search, read, send, draft, labels. |
| **Figma, no plan limits** | `figma-local` drives Figma Desktop through a plugin, so nothing counts against Starter quotas. |
| **Figma links → code** | `refigma` turns a Figma link into HTML / React + Tailwind, SVG and tokens. A View seat is enough. |
| **Permission prompts** | Skip Desktop's *"Claude wants to use…"* prompt per connector or for all of them. |

### 🔑 Logins from another tool
If a team tool keeps your Claude Code login fresh, ccgw shows who is signed in and how long is left, and can open the login window before it expires.

### ⬆️ Self-updating
`ccgw update` installs the latest release and restarts the gateway. ccgw checks for a new release at most once a day and only tells you; it never installs anything by itself.

---

## Getting started

### Requirements
- **Node.js 18.17+** (`ccgw sync` on Windows needs 22.5+)
- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI**, logged in (`claude` → `/login`)
- **Claude Desktop**

### Install

macOS / Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/haonguyenstech/ccgw/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/haonguyenstech/ccgw/main/install.ps1 | iex
```

Pin a version with `CCGW_VERSION=0.3.9` (sh) or `$env:CCGW_VERSION = "0.3.9"` (PowerShell).
Uninstall: `ccgw stop; npm uninstall -g ccgw`.

### Two commands

```bash
ccgw start             # start the gateway in the background
ccgw desktop gateway   # write the "Claude Code (ccgw)" profile and switch Desktop to it
```

That's it: Claude Desktop restarts and answers through Claude Code. The gateway does not start at login, so run `ccgw start` (or `ccgw`) again after a reboot.

---

## Guide

### 1. The menu

```bash
ccgw
```

<img src=".github/assets/menu.png" width="680" alt="ccgw menu with numbered areas: status, gateway, Claude Desktop, keys" />

| | |
|---|---|
| **1 · Status** | Is the gateway running (and how many chats it holds), which mode Desktop is in, whether the official Desktop is open and signed in, which connectors are added, whether permission prompts are skipped, and whether a newer ccgw exists. |
| **2 · Gateway** | Start / stop / restart, show the URL and key. |
| **3 · Claude Desktop** | Open the gateway Desktop, the official one, or both side by side; *Quit both*; add or remove connectors; sync from and hand off to claude.ai (with when each last ran); *Skip Permission: on / off*. |
| **4 · Keys** | <kbd>↑</kbd>/<kbd>↓</kbd> (or <kbd>j</kbd>/<kbd>k</kbd>, <kbd>Tab</kbd>) move, <kbd>PgUp</kbd>/<kbd>PgDn</kbd>/<kbd>Home</kbd>/<kbd>End</kbd> jump, <kbd>Enter</kbd> runs, <kbd>Esc</kbd> or <kbd>q</kbd> goes back / quits. Short lists (up to 9 items) also take a **number**. Long lists scroll. |

When a newer ccgw is out, a bar on top of the menu says so and *Update now* comes first, with the cursor already on it. The logo animation takes about a second; any key skips it (macOS/Linux), and `CCGW_NO_ANIM=1` turns it off.

### 2. Connect Claude Desktop by hand (optional)

`ccgw desktop gateway` does this for you. To set it up yourself, print the values:

```bash
ccgw info              # or menu → Connection info
```

<img src=".github/assets/connection-info.png" width="680" alt="ccgw info output: the five values to paste into Claude Desktop" />

Then in Claude Desktop → **Settings → Configure third-party inference**, fill in:

| Field | Value |
| --- | --- |
| Connection | Gateway |
| Credential kind | Static API key |
| Gateway base URL | `http://127.0.0.1:8787` |
| Gateway API key | from `ccgw info` (`ccgw copy key` puts it on the clipboard) |
| Gateway auth scheme | bearer |

> 📌 The key lives in `~/.ccgw/config.json`. `ccgw rotate-key` makes a new one; paste it into Desktop again afterwards.

### 3. Add a connector

Open **Connectors…** in the menu and pick one, or run `ccgw connector add <preset>`.

<img src=".github/assets/connectors-menu.png" width="680" alt="Connectors menu: OAuth connectors signed in via browser, local servers, manage" />

For OAuth connectors, ccgw writes the entry, restarts Desktop and tells you how to sign in:

<img src=".github/assets/connector-add.png" width="780" alt="ccgw connector add linear, followed by the four sign-in steps" />

1. Claude Desktop → **Settings → Connectors**
2. Click the connector → **Connect**
3. The browser opens the provider's sign-in page → log in → **Allow**
4. Back in Desktop it shows as connected. Try *"list my Linear tasks"*.

> 📌 Each `connector add` restarts Claude Desktop to load it. Add `--no-restart` if you are in the middle of a conversation and restart it yourself later.

### 4. Skip permission prompts (optional)

Desktop asks *"Claude wants to use …"* before every connector tool. In the menu, **Skip Permission: on / off** switches it for every connector at once. From the terminal you can also do it per connector:

```bash
ccgw permissions                       # show the setting per connector
ccgw permissions bypass                # every connector, including ones added later
ccgw permissions bypass figma-local    # just one
ccgw permissions ask                   # prompt again
```

<img src=".github/assets/permissions.png" width="680" alt="ccgw permissions output: one connector without prompts" />

> 📌 Tools then act without asking, including sending email or editing designs. It restarts Desktop to apply (`--no-restart` skips that). `connector add <preset> --allow` sets it for one new connector.

### 5. Check on it

```bash
ccgw status
```

<img src=".github/assets/status.png" width="680" alt="ccgw status: running, conversations, connection values, credential login time left" />

`ccgw logs -f` follows the log at `~/.ccgw/gateway.log`.

---

## Sync from claude.ai

Chats you had in the official Desktop live on claude.ai; the gateway Desktop keeps its own on disk. `ccgw sync` (or *Sync from official…* in the menu) copies them across, on macOS and Windows:

```bash
ccgw sync                              # space ticks projects, "Chats outside projects", "Skills"; enter syncs (the highlighted one if none ticked)
ccgw sync --project "Demo Pro" --skills
ccgw sync --all --since 7              # everything changed in the last 7 days
ccgw sync --list                       # what there is, and how much is new
```

- **Projects** become gateway projects of the same name. Their instructions and knowledge files go in `~/Claude/Projects/<name>`, the project's folder, and their chats sit inside them.
- **Chats** become Cowork tasks you can open and continue. They come over as text: images and PDFs stay on claude.ai, and only the branch claude.ai shows is copied.
- **Cowork tasks** the official Desktop ran in the cloud (they are sessions, not chats, so claude.ai lists them apart) come over the same way, inside their project: your prompts and Claude's answers, each tool call as one line. A copy opens on the folders the task used on this machine. `--list` counts them next to the chats.
- **Skills** on the account that the gateway Desktop lacks (skill-creator, mcp-builder, deep-research, …, enabled or not) are installed as one local plugin, `claude-ai-skills`.
- Running it again only brings what changed. A chat updated on claude.ai replaces its gateway copy, unless you continued that copy in the gateway; then the new version comes in next to it.

It reads claude.ai with the official Desktop's own sign-in (macOS asks once for the *Claude Safe Storage* Keychain item; on Windows the official Desktop locks that file while open, so the first sync closes it for a few seconds, still signed in, and keeps the sign-in sealed with DPAPI for later runs) and writes nothing to the official Desktop or your account. The gateway Desktop restarts to load what was copied (`--no-restart` skips that).

## Hand off back to claude.ai

The usual round trip: claude.ai runs out of usage, you sync the chat to the gateway and carry on there, then claude.ai has usage again. claude.ai cannot take in a chat's history, so `ccgw handoff` (or *Hand off to official…*) brings back what happened in the gateway as one file in the chat's claude.ai project, and you start a new chat there from it:

```bash
ccgw handoff                           # tick chats (continued from claude.ai, or started in the gateway; newest first) and skills you added; enter hands off
ccgw handoff --list                    # what there is to hand off, with ids
ccgw handoff --chat 9dc94ffe           # one chat, by title or id
ccgw handoff --all --gateway-chats     # without the list: also chats started in the gateway
ccgw skill add read-sync               # once: "read sync" in a claude.ai project reads its latest handoff
```

- **The file**, `Handoff - <title> (<id>).md` in the project's knowledge, has a note Claude Code writes from the continuation (goal, done, decisions and why, verified and not, still to do, next step, in the language you chat in), the files it edited, the commands it ran, the text files it left in the task's `outputs/` folder, and the whole continuation, so nothing rests on the note alone.
- **Only what came after the copy** goes: the claude.ai part is already on claude.ai. A question claude.ai never answered (it ran out mid-chat) counts as the claude.ai part.
- **Where**: the claude.ai project the chat came from. Chats started in the gateway go to the claude.ai project their gateway project came from, else a claude.ai project of the same name, else one made for it; chats outside a project go to one named *Gateway chats*. The list says *(new project)* when one will be made.
- **Then** ccgw prints the line to open a new chat in that project with, and copies it. Running it again after more work in the gateway replaces the file (the new one goes up first, so a failed upload keeps the old one).
- **read-sync skill**: `ccgw skill add read-sync` (or *Add read-sync skill*) puts a skill on your claude.ai account. Say `read sync` (or "đọc sync") in the project: Claude reads its newest handoff file in full and replies with one line that it has understood it, then carries on from it when you ask.
- **Skills you added** to the gateway Desktop (`--skills`, or tick *Skills you added*) are uploaded to your claude.ai skills; one the account already has is left alone.

The note uses the same Claude Code login as the gateway (`--model`, default `sonnet`; `--no-brief` skips it), with no tools and none of your settings, from an empty folder. Handoff writes to your claude.ai account: the files above, and a project when one is needed.

## Connectors

Connectors live in the "Claude Code (ccgw)" profile, so they work the same on macOS and Windows.

| Preset | What | Sign-in |
| --- | --- | --- |
| `clickup`, `linear`, `notion`, `atlassian` (Jira/Confluence), `sentry`, `figma` | the provider's remote MCP server | OAuth in the browser, from Desktop |
| `gmail` | local MCP server over the Gmail API | your own Google OAuth client, once |
| `figma-local` | Figma Desktop through a plugin, **no plan limits** | none; run the plugin in Figma |
| `refigma` | Figma links → HTML / React + Tailwind, SVG, tokens via [refigma-mcp](https://github.com/saigontechnology/refigma-mcp); a **View seat** is enough | macOS: your figma.com session in Edge; Windows: sign in once in an Edge window |

> 🪪 **The official Desktop too.** `ccgw connector add refigma --official` (or *Connectors… → Official Desktop*) puts a local connector in the claude.ai-signed-in Desktop instead, in its own `claude_desktop_config.json`. Only the official Desktop is restarted, and it stays signed in; the gateway Desktop and its profile are left alone. Remote connectors for that one come from your claude.ai account (its *Settings → Connectors*), so `--official` takes only `refigma`, `gmail` and `figma-local`, and they run in that Desktop on this machine, not on claude.ai web or mobile.

<details>
<summary><b>Remote connectors (OAuth)</b></summary>

Desktop registers itself with the provider and opens its sign-in page. There are no API keys and nothing to install.

```bash
ccgw connector add clickup
```

Then follow the four sign-in steps in [Add a connector](#3-add-a-connector).

Providers that issue refresh tokens stay signed in. ClickUp does not (its token lasts 24h), so Desktop asks you to **Connect** again about once a day.
*Settings → Connectors → clickup → Disconnect* signs out.

Figma only accepts allowlisted OAuth clients, so for `figma` ccgw registers the client itself and writes its id into the profile (callback `127.0.0.1:53282`). On Figma's free Starter plan that server allows only a few calls a month, so use `figma-local` instead.

Any other remote MCP server: `ccgw connector add <name> --url https://…/mcp`
(OAuth by default; `--header "Authorization: Bearer …"` for token-based servers).

</details>

<details>
<summary><b>Gmail (<code>gmail</code>)</b></summary>

Gmail runs locally: ccgw ships a small stdio MCP server over the Gmail API (search, read messages and threads, send, draft, labels, trash). Google's own Gmail MCP server only serves Cloud projects enrolled in its Workspace Developer Preview, so ccgw does not use it. Google has no automatic client registration, so bring your own OAuth client:

1. [Google Cloud console](https://console.cloud.google.com) → pick or create a project
2. Enable the Gmail API: `gcloud services enable gmail.googleapis.com`
   (or APIs & Services → Library → Gmail API)
3. OAuth consent screen → External → add yourself under **Test users**
4. Credentials → Create credentials → OAuth client ID → **Desktop app** → download the JSON
5. `ccgw connector add gmail --client-json ~/Downloads/client_secret_….json`
   (or `--client-id <id> --client-secret <secret>`)

Step 5 opens Google's sign-in in the browser, stores the refresh token in `~/.ccgw/gmail.json` (mode 600) and restarts Desktop. There is no Connect step.
`ccgw gmail status | login | logout` manages the sign-in.

> 📌 While the consent screen is in *Testing*, Google expires the refresh token after 7 days. Publish the app (it stays unverified, which is fine for your own account) to avoid that.

</details>

<details>
<summary><b>Figma without plan limits (<code>figma-local</code>)</b></summary>

Figma's remote MCP server allows only a few calls a month on the free Starter plan, and its REST API is capped the same way. `figma-local` goes through Figma Desktop instead: a plugin uses the Plugin API, so nothing is counted. It reads files, selections, styles and components, exports images, and can edit designs.

```bash
ccgw connector add figma-local   # installs the bridge into ~/.ccgw/figma
```

This also adds the plugin to Figma Desktop's development plugins. Figma rewrites its settings when it quits, so if it is open ccgw asks to restart it (`--restart-figma` skips the question). Otherwise, quit Figma and run `ccgw figma plugin`, or import it by hand: open a file → **Plugins → Development → Import plugin from manifest…** → `~/.ccgw/figma/plugin/manifest.json`.

From then on, run **Plugins → Development → ccgw Figma Bridge** in the file Claude should see. It connects by itself and reconnects when Desktop restarts. If it is not running, Figma tools fail at once and Claude asks you to start it. `ccgw figma status` shows whether the relay is up and the plugin connected.

How it works: it is [Talk to Figma](https://github.com/grab/cursor-talk-to-figma-mcp) (MIT). ccgw installs its MCP server (pinned to 0.3.5) into `~/.ccgw/figma`, pins it to one channel so there is nothing to join, and runs the WebSocket relay itself on `localhost:3055` (IPv4 and IPv6 loopback, never the LAN; no Bun). The plugin copy in [`figma-plugin/`](figma-plugin/) has its usage analytics removed. With the plugin open in several files, commands go to the one where it was started last. Figma Desktop must be running; the first `connector add` needs npm and network access.

</details>

<details>
<summary><b>Figma links to code, any seat (<code>refigma</code>)</b></summary>

`figma-local` needs a seat that can run plugins. [refigma-mcp](https://github.com/saigontechnology/refigma-mcp) reads a Figma link through a headless Microsoft Edge signed in to figma.com, so a View seat works and nothing counts against an API quota. It returns the layout tree, HTML / React + Tailwind, SVG icons, design tokens and Figma's own PNG, and can pixel-diff your implementation against that PNG. It only reads; it does not edit designs.

```bash
ccgw connector add refigma                        # latest release, via npx
ccgw connector add refigma --version 0.6.0        # pin a release
ccgw connector add refigma --path ~/refigma-mcp   # run a local checkout
```

Needs Microsoft Edge, Node ≥ 22.15 and Python 3 (on macOS with `cryptography`). ccgw checks these and starts the server once before writing the entry, so npx's first download does not happen inside Desktop's startup. The entry stays on the version it was added with; run the same command again to move to the latest release. Then paste a link (right-click a frame → *Copy link to selection*) and ask, e.g. *"turn this frame into React"*.

Signing in to figma.com:

- **macOS**: refigma copies the session from your Edge. The first Figma call asks for the Keychain (to read Edge's cookies): click **Allow**.
- **Windows**: Edge's cookies cannot be copied there (app-bound encryption), so on the first call Claude runs `figma_relogin`, which opens an Edge window at figma.com/login. Sign in once; refigma's own profile keeps the session. Python is found even when it is not on PATH; without one, ccgw offers to install Python 3.12 from python.org for your user (no admin), and `--install-python` skips the question. The entry records python.exe's path, so Desktop's PATH does not matter. Windows needs refigma-mcp 0.5.0 or later.

</details>

---

## Switch provider on failure (auto route)

```bash
ccgw provider auto on
ccgw provider auto order codex,anthropic   # optional: who may take over, in this order
```

When the provider you chose hits its limit, runs out of credit, loses its sign-in or stops responding, ccgw sends the same message to the next one, so the chat goes on. The failing provider rests (10 minutes for a limit or missing credit, less for an outage, or as long as the provider asks) and is then tried again. A request that is itself at fault, such as a prompt that is too long, is not passed around, and a reply that breaks off halfway cannot be moved: only the next message goes elsewhere.

Without an order, every provider that is set up may take over, **including API keys billed per token**. `ccgw provider auto` shows the order and who is resting. Changes apply at once, without a restart; `ccgw provider auto off` turns it off.

## Token usage

ccgw adds one line per request to `~/.ccgw/usage.jsonl`: time, provider, model, tokens in and out, cached tokens, duration and status, plus the provider's message when a request fails. The text of your chats is never written there. `ccgw usage` adds it up per provider and model (`--days N`, `--json`), and the panel app draws it over time. Counting starts with the first request after updating and restarting ccgw.

## Login from another tool (credential provider)

If something other than `claude /login` keeps your Claude Code login fresh (say a team tool that hands out a shared login and keeps it current while its terminal window stays open), tell ccgw about it:

```sh
ccgw credential set --login "my-tool login" --status "my-tool whoami" --auto-login
ccgw restart
```

- The menu and `ccgw status` show who is signed in (first line of `--status`) and how long the login has left.
- `ccgw credential login` runs the login command right in the current terminal; quit it when done. `--window` opens it in a new terminal window instead.
- With `--auto-login`, the gateway opens that window by itself 10 minutes before the login runs out (`--renew-minutes N`), once per token, unless it is already running.
- Once the login has expired, Claude Desktop gets a plain error saying so instead of an obscure API failure.

`ccgw credential auto on|off` toggles the automatic window, `ccgw credential unset` removes the provider.

---

## How it works

```mermaid
flowchart LR
    D[Claude Desktop<br/>gateway mode] -->|Messages API<br/>127.0.0.1:8787| G[ccgw]
    G -->|Agent SDK, one process<br/>per conversation| C[claude CLI<br/>your login]
    C -->|model calls| A[(Anthropic API)]
    C -->|tool_use| G
    G -->|stop_reason: tool_use| D
    D -->|tool_result| G
    D -->|MCP| K[Connectors<br/>ClickUp · Gmail · Figma …]
```

- Serves `GET /v1/models`, `POST /v1/messages` (stream + non-stream) and `POST /v1/messages/count_tokens` (estimate). Listens on `127.0.0.1` only.
- Each request runs through your installed `claude` via the Claude Agent SDK, so it uses your Claude Code login and the newest CLI version.
- **Tool calling is bridged**: Desktop's tools are exposed to the CLI as an in-process MCP server. When the model calls one, the CLI blocks in that handler, the HTTP response ends with `stop_reason: tool_use`, and the next request's `tool_result` unblocks the same CLI process.
- **Speed**: one CLI process per conversation stays alive, so a follow-up is a single prompt write (no history replay), and a pre-warmed process removes spawn latency for new conversations. A spare is kept only for system prompts seen more than once; one-shot requests (chat titles, summaries) close their process right away.
- **Stop**: an interrupted turn is settled in the same CLI process, and the next message continues that session with only the turns Desktop resends since.
- Desktop/Cowork quirks handled: mid-conversation `role: "system"` messages, the client's `x-anthropic-billing-header` system block (stripped), tool names longer than 64 chars after the MCP prefix (aliased).
- Errors map to Messages-API types (`rate_limit_error` 429, `overloaded_error` 529, …) so clients back off and retry.

### Switching Desktop modes without logging out

Desktop keeps each mode in its own data dir: claude.ai login in `~/Library/Application Support/Claude` (`%APPDATA%\Claude` on Windows), gateway in `…/Claude-3p` (`%LOCALAPPDATA%\Claude-3p`). It picks one from `deploymentMode` in `Claude-3p/claude_desktop_config.json`. Switching from Desktop's own UI goes through sign-out and clears credentials; `ccgw desktop login|gateway` quits Desktop, flips the key and reopens it, so both sessions survive.

### Running both at once

Desktop reads the mode only when it starts, and keeps one process per data dir.

- **macOS**: the official instance runs from its own data dir (`--user-data-dir=~/Library/Application Support/Claude-Official`), which reads its mode from `Claude-Official-3p/`, set to `1p`. Desktop does not refuse a second process on the same dir, so ccgw brings a running instance forward by pid instead of launching it again, and quits the gateway one by pid so the official one is never hit. Signing in ends with a `claude://` link that macOS hands to the gateway Desktop, which drops it, so the first sign-in closes the gateway Desktop until it is done and reopens it after.
- **Windows**: Desktop always reads the mode from `%LOCALAPPDATA%\Claude-3p`, and the Store (MSIX) build takes no arguments or environment from outside. So the official instance is Desktop's own claude.ai-mode one (`%APPDATA%\Claude`): ccgw sets the mode to `1p`, starts it, and sets `3p` back once it is up. The two are told apart by their child processes' data dir. A sign-in link starts a new Desktop process that picks its data dir from the mode and hands the link to the instance holding it, so the mode stays `1p` until you are signed in; the gateway Desktop keeps running.

### Limits

- Usage counts against the Claude Code account's plan limits. Cowork sends a ~100K-token system prompt at the start of each conversation.
- `temperature`, `max_tokens` and `stop_sequences` are not forwarded (the CLI owns sampling). Model and thinking budget are.
- If Desktop edits history (retry/branch from an earlier message) or the gateway has restarted, the conversation is rebuilt in a fresh CLI process with prior turns flattened to text. The newest images and PDFs (up to 8, 16 MB) come along; older ones are dropped.
- The gateway does not start at login; run `ccgw start` after a reboot.
- `figma-local` is tested on macOS; on Windows it is untested with a real Figma Desktop.

---

## Reference

| Command | |
| --- | --- |
| `ccgw` | interactive menu |
| `ccgw logo` | play the logo animation |
| `ccgw start [--port N] [-f]` | start in background (`-f` foreground) |
| `ccgw stop` / `restart` / `status` | |
| `ccgw info` | print Base URL / API key / auth scheme |
| `ccgw copy url\|key` | copy to clipboard |
| `ccgw desktop gateway` | switch Desktop to gateway mode (starts ccgw, writes + selects the "Claude Code (ccgw)" profile) |
| `ccgw desktop login` | switch Desktop back to claude.ai login mode |
| `ccgw desktop toggle` / `status` | flip modes / show current mode |
| `ccgw desktop open` | open the gateway Desktop (starts ccgw; restarts Desktop only if it needs switching) |
| `ccgw desktop official [--sign-in]` | open a claude.ai-signed-in Desktop next to the gateway one; the first time it waits for you to sign in (`--sign-in` when already signed in asks whether to sign in again) |
| `ccgw desktop official status` / `quit` | is it running and signed in / quit it, keeping the sign-in |
| `ccgw desktop both` | open the gateway Desktop and the official one side by side |
| `ccgw desktop quit-both` | quit the gateway Desktop and the official one (the gateway keeps running) |
| `ccgw connector add <preset>` | add a connector to Desktop, see [Connectors](#connectors) |
| `ccgw connector list` / `remove <name>` | |
| `ccgw connector add <preset> --official` | add a local connector (`refigma`, `gmail`, `figma-local`) to the official Desktop instead; `list` / `remove` take `--official` too |
| `ccgw sync` | copy claude.ai chats, ticked projects and skills from the official Desktop into the gateway one, see [Sync from claude.ai](#sync-from-claudeai) |
| `ccgw handoff` | chats continued in the gateway (and skills you added) back to their claude.ai project, as a note plus the whole continuation, see [Hand off back to claude.ai](#hand-off-back-to-claudeai) |
| `ccgw skill add read-sync` | add the read-sync skill to your claude.ai account: `read sync` in a project reads its latest handoff |
| `ccgw permissions [bypass\|ask] [name]` | skip or restore Desktop's per-tool permission prompts |
| `ccgw figma status` / `plugin [--restart-figma]` | check the `figma-local` bridge / add the plugin to Figma Desktop |
| `ccgw gmail status\|login\|logout` | manage the `gmail` sign-in |
| `ccgw credential set\|status\|login\|auto\|unset` | login from another tool, see [above](#login-from-another-tool-credential-provider) |
| `ccgw rotate-key` | new API key (paste it into Desktop again) |
| `ccgw logs [-f]` | log at `~/.ccgw/gateway.log` |
| `ccgw update [--check] [--yes]` | install the latest release / only check |

**Config** `~/.ccgw/config.json`: `port`, `host`, `maxSessions`, `sessionTtlMinutes`, `warmPool`, `expose1m`, `bypassPermissions`, optional `claudePath`.

**Updating**: `ccgw update` installs the latest release and restarts the gateway if it was running; if Claude Desktop has conversations open it asks first (`--yes` skips the question). In the menu, a newer release shows as a bar on top and **Update now to vX.Y.Z** first in the list; after other commands, a boxed notice. `CCGW_NO_UPDATE_CHECK=1` turns the daily check off.

**Environment**: `CCGW_NO_ANIM=1` (still logo), `NO_COLOR` (no colour, still logo), `CCGW_NO_UPDATE_CHECK=1`, `CCGW_HOME` (instead of `~/.ccgw`).

---

## Development

```bash
npm install && npm link
node test/smoke.mjs     # no Claude login needed
node test/stress.mjs    # needs a running gateway + logged-in CLI
node test/e2e.mjs       # Messages API calls through a running gateway
CCGW_DEBUG=1 node src/server.mjs   # logs CLI events, dumps requests to ~/.ccgw/debug/
```

```
bin/ccgw.mjs        CLI: commands, interactive menu, Desktop profile, connectors
src/server.mjs      the gateway: Messages API ↔ Claude Agent SDK, tool bridge, warm pool
src/menu.mjs        keyboard select, checklist + prompts, alternate-screen menu, no dependencies
src/logo.mjs        the shaded terminal logo and its intro animation
src/sync.mjs        claude.ai sync + handoff (official Desktop session, chats, projects, skills)
src/platform.mjs    Desktop paths and process control per OS
src/credential.mjs  login from another tool
src/gmail.mjs       local Gmail MCP server
src/figma.mjs       figma-local relay + plugin install
src/refigma.mjs     refigma connector checks and entry
src/update.mjs      release check + self-update
figma-plugin/       the Figma bridge plugin (from Talk to Figma, analytics removed)
```

The screenshots in `.github/assets/` are real `ccgw` output replayed in a terminal renderer, with the API key and login names replaced.

---

## Credits

- [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) and [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [Talk to Figma](https://github.com/grab/cursor-talk-to-figma-mcp) by Grab, the `figma-local` bridge (MIT)

<div align="center"><sub>MIT License · Not affiliated with Anthropic.</sub></div>
