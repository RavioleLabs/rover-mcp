<p align="center">
  <img src="site/icons/logo-full.png" alt="Rover MCP" height="80">
</p>

<h1 align="center">Rover MCP</h1>

<p align="center">
  <strong>Give AI eyes, hands, and memory on your real browser.</strong><br>
  Browser automation MCP for real, logged-in sites: verified actions, real-world forms, one-call scripts, a credential vault.
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#features">Features</a> · <a href="#tools">Tools</a> · <a href="#license">License</a> · <a href="TOOLS.md">Full API Reference</a>
</p>

---

## Install

```bash
npx rover-mcp
```

### Claude Code
```bash
claude mcp add rover-mcp -s user -- npx rover-mcp
```

### Cursor / Windsurf / VS Code
Add to your MCP config:
```json
{
  "mcpServers": {
    "rover-mcp": {
      "command": "npx",
      "args": ["rover-mcp"]
    }
  }
}
```

---

## Features

| | |
|---|---|
| **Snapshot with stable ids** | `rover_scan` returns the accessibility tree with a numbered `[id]` on every control (iframes inlined, custom `[clickable]` controls flagged). Ids stay stable across scans; `mode: "changes"` returns only what changed since the last scan: a fraction of the tokens of a screenshot. |
| **Verified actions** | Every click/type/select/upload reads the result back (value, chip, selected option, file count) and appends the page state (`NAVIGATED`, `NEW TAB`, `DIALOG`, `CHALLENGE`). A mismatch is reported, never hidden. |
| **Real-world forms** | `rover_fill_form` handles React-controlled inputs, contenteditable editors, native and custom dropdowns (react-select, portal menus, typeahead), tag/chip inputs, checkbox and radio groups, date inputs, drop-zone uploads, French labels with decorations (`Prénom *`, `Nom :`). |
| **Site playbooks** | `rover_playbook site=<site>` returns verified routes, widget types and the exact call sequence for the multi-step tasks of a known site, so the agent inspects once and scripts the rest. |
| **Human by default on protected sites** | Curved mouse paths, think-time and paced typing switch on automatically on sites that run bot protection (PerimeterX, DataDome, Cloudflare). No fingerprint spoofing: the real profile is the asset. |
| **Secure Vault + 2FA** | Keychain/AES vault, `{{ALIAS}}` placeholders substituted server-side, TOTP codes, session save/restore. Secrets never appear in output. |
| **Script mode** | `rover_script` runs a whole sequence in one call: click/type/fill/select/upload/wait/read/extract/if/repeat/assert with captured variables: with random human pauses between steps; stops at the first failure and returns every step, the page state, what changed and the step to resume from. Save routines and rerun them by name. |
| **Real mouse and keyboard** | `rover_mode input=os` makes every tool (and every script step) move the real mouse along a curved path and type on the real keyboard; `rover_mode human=on\|off\|auto` tunes timing. |
| **Long waits** | `rover_watch` polls for minutes until a message arrives or a status flips; `rover_wait` / `rover_smart_wait` for seconds-long conditions. |
| **Full control** | Tabs, popups, dialogs, downloads, cookies, storage, network capture, PDF, clipboard, OS-level mouse/keyboard and OCR as last resorts, Vision loop for native apps. |

---

## Quick Start

```
You: "Go to github.com and star the rover-mcp repo"

Rover: rover_navigate → github.com
       rover_scan → found 42 elements
       rover_click → "Star" button
       ✓ Done
```

Rover automatically picks the best approach. If one method fails, it tries the next: you never need to think about it.

### Fast path: inspect once, then script

```
rover_form_audit                              → ids and labels of every field
rover_script steps='[
  {"do":"navigate","url":"https://example.com/compte/nouveau"},
  {"do":"fill_form","fields":{"Prénom *":"{{prenom}}","Nom :":"{{nom}}","Pays":"France","Date de naissance *":"1990-05-12"}},
  {"do":"select","query":"Catégorie","value":"Développement web"},
  {"do":"type","query":"Compétences","text":"TypeScript","pressEnter":true},
  {"do":"click","query":"Enregistrer","expect":{"text":"Profil enregistré"}},
  {"do":"read","selector":"#status","as":"status"}
]' vars='{"prenom":"Alice","nom":"Martin"}'
```

French labels with decorations, a custom dropdown, a tag input, a click verified by its postcondition, a read-back: one call.

One call, human pauses between steps, every step verified, and the page state + diff come back if anything goes wrong.

---

## Tools

73 tools organized by category. See [TOOLS.md](TOOLS.md) for the full API reference with parameters.

### Browser (CDP)
`rover_page` · `rover_scan` · `rover_find` · `rover_read` · `rover_extract` · `rover_form_audit` · `rover_iframe` · `rover_click` · `rover_type` · `rover_select` · `rover_fill_form` · `rover_upload` · `rover_set_date` · `rover_hover` · `rover_keyboard` · `rover_scroll` · `rover_drag_drop` · `rover_navigate` · `rover_tabs` · `rover_popup` · `rover_alert` · `rover_cookie_accept` · `rover_press_hold` · `rover_wait` · `rover_smart_wait` · `rover_watch` · `rover_script` · `rover_playbook` · `rover_mode` · `rover_session` · `rover_reconnect` · `rover_eval` · `rover_storage` · `rover_cookies` · `rover_network` · `rover_console` · `rover_download` · `rover_pdf` · `rover_highlight` · `rover_metrics` · `rover_batch`

### OS
`os_screenshot` · `os_click` · `os_move` · `os_type` · `os_key` · `os_mouse_position` · `os_frontmost_app` · `os_activate_app` · `os_browser_bounds` · `os_fullscreen` · `os_kill_switch`

### Native apps & last resorts
`rover_find_text` · `rover_click_text` · `rover_ax_find` · `rover_ax_click` · `rover_click_visual` · `rover_type_visual` · `rover_auto` · `rover_hybrid` · `ml` · `flow` · `rover_trace`

### Data
`rover_network` · `rover_download` · `rover_cookies` · `rover_storage` · `clipboard` · `vault` · `totp`

---

## Reduce agent context with OpenJev

Tool discovery now uses short descriptions by default. All tool names and parameter
constraints are preserved. Retrieve detailed instructions with
`rover_help tool="rover_click"`, or set `ROVER_TOOL_DETAIL=full` for the verbose
catalogue. `rover_metrics scope="tokens"` reports session traffic without opening
the browser: text characters, tool calls, images, and Codiv's reported token usage.
Character counts are not your main model's billed tokens.

Set `ROVER_TOOL_PROFILE=lean` to advertise only 14 tools initially, instead of 73.
Use `rover_tools query="cookies"` to discover specialized tools, then
`rover_tools names=["rover_cookies"]` to load their schemas. Clients without
dynamic discovery can use `rover_call tool="rover_cookies" args={...}` after
reading the tool's help. Validation and server-side access checks still apply.
The default `all` profile keeps every tool advertised for compatibility.
The lean catalogue is 77.9% smaller in serialized characters than the original
70-tool catalogue; on-demand discovery adds calls when a specialist is needed.

For delayed form transitions, click and verify in one call:

```json
{"query":"Save & Continue","expect":{"url":"wizard=1","text":"Pricing","timeoutMs":10000}}
```

`rover_click` and script `click` steps wait for all supplied `text`, `selector`
and URL-substring conditions on the same tab. A timeout does not repeat the click;
scripts stop even with `optional:true`. Inspect the page before retrying.
Without `expect`, existing click timing is unchanged.

Scripts return useful read/scan results as separate `Output <step>` blocks with
a shared `maxOutputChars` budget (6000 by default), prioritizing the final
observations. Repeated action URLs are omitted; failures and safety flags remain.
Script scans accept `scope` and `maxChars` (alias `maxLength`). `rover_eval`
returns compact JSON and caps output at 4000 characters by default, with explicit
truncation; `maxChars` allows up to 50000. Prefer scoped fields over full HTML,
and never replay mutating JavaScript solely to recover truncated output.

Optional [Codiv/OpenJev](https://codiv.ai/docs) integration evaluates questions
inside Rover, returning small typed answers instead of forwarding the whole page
to your agent. Configure the MCP server environment and restart it:

```json
{
  "env": {
    "CODIV_API_KEY": "<your Codiv key>",
    "ROVER_TOOL_PROFILE": "lean",
    "ROVER_JEV_CACHE": "true"
  }
}
```

No key is bundled or persisted by Rover. Ordinary tools remain local; only explicit
semantic operations use Codiv. `ROVER_JEV_BASE_URL` defaults to
`https://api.codiv.ai`, and `ROVER_JEV_MODEL` to `openjev-latest`. An HTTPS
self-hosted endpoint is supported (HTTP only for loopback).

Identical OpenJev requests share a 15-second, 128-entry in-memory cache, including
concurrent requests. Evidence, questions, model and provider credentials must
match; changed evidence is evaluated again. Reused responses include `cached:true`
and zero additional provider usage. Errors are not cached. Disable with
`ROVER_JEV_CACHE=false`; `rover_metrics scope="tokens"` reports cache hits.

The integration supports:

- `rover_decide`: batch up to 12 yes/no (`noul`), choice or score questions about
  visible text. A selector narrows the source; default 6000 characters, max 12000.
- `rover_decide source="image"`: evaluate a browser screenshot internally;
  `selector` crops it. Images go to Codiv and cannot be redacted.
- `rover_find semantic=true`: resolve intent to a grounded element id.
  `rover_click`, `rover_type` and `rover_select` also accept `semantic=true` with
  a literal `query`, combining resolution and action in one call. No form values
  are sent for targeting; at most 31 labelled candidates plus a none option.
- `rover_decide waitFor="done"`: wait until a named yes/no question becomes true.
  Only changed evidence triggers another inference; at most five calls, up to
  60 seconds. Exact text/selector waits still use the cheaper `rover_wait`.
- `rover_script` steps with `do:"decide"`: capture answers and branch inside one
  server call. A script reserves at most `maxJevCalls` requests (default 12;
  a waiting decision reserves five).

For example, after inspecting a form, a single `rover_script` call can use:

```json
{
  "steps": [
    {"do":"click", "query":"Save changes"},
    {
      "do":"decide", "selector":"#status", "as":"check",
      "questions": {
        "saved": {"type":"noul", "instructions":"Does the status explicitly confirm that changes were saved?"}
      }
    },
    {
      "do":"if", "var":"check.saved", "equals":"true",
      "then":[{"do":"note", "text":"Save verified"}],
      "else":[{"do":"read", "selector":"#status"}]
    }
  ]
}
```

Low-confidence, truncated or unavailable decisions stop a script before branching,
even with `optional=true` or `stopOnError=false`. Semantic actions require both
confidence ≥0.9 and selected-option probability ≥0.95. This confidence measures
distribution sharpness, not proven correctness; decisions never authorize actions.
Text redaction covers known keys and common token patterns, not arbitrary private
content. Only send pages suitable for the configured provider.

Run `npm run measure:context`, `npm run test:jev` and
`npm run test:jev:browser` (an isolated browser with a local provider stub).
For a real Codiv check: `npm run test:jev:browser -- --live` with `CODIV_API_KEY`
in the environment. `ROVER_TEST_BROWSER` selects a Chromium executable; the test
defaults to Brave on macOS. Tests use a synthetic local page and a temporary
browser profile, never the personal browser profile.

See [the token audit](docs/token-audit.md) for measured results and limits.

## Configuration

Set via environment variables in your MCP config:

```json
{
  "env": {
    "ANTHROPIC_API_KEY": "sk-ant-...",
    "ROVER_ALLOW_SCREENSHOT": "true"
  }
}
```

| Variable | Description |
|---|---|
| `CODIV_API_KEY` | Optional OpenJev decisions/semantic targeting; read only from server environment |
| `ROVER_JEV_BASE_URL` | System One server base URL, default `https://api.codiv.ai` |
| `ROVER_JEV_MODEL` | Default `openjev-latest` |
| `ROVER_TOOL_DETAIL` | `compact` (default) or `full` discovery descriptions |
| `ROVER_TOOL_PROFILE` | `all` (default) or `lean`: 14 initial tools, specialists available on demand |
| `ROVER_JEV_CACHE` | `true` (default): exact-request RAM cache for 15 seconds, max 128 entries; `false` disables |
| `ANTHROPIC_API_KEY` | For the Vision loop (rover_auto, rover_hybrid): bring your own key. |
| `ROVER_ALLOW_SCREENSHOT` | Skip screenshot permission dialog (`true`/`false`) |
| `ROVER_VISION_MODEL` | Vision model override (defaults to the model set in `src/vision-loop.ts`, currently `claude-opus-5`; set `claude-sonnet-5` for cheaper runs) |
| `ROVER_BROWSER_PATH` | Path to the Brave/Chrome binary to launch |
| `ROVER_USER_DATA_DIR` | Browser profile directory (default: `~/.rover-mcp/browser-data`). When set, Rover only uses the browser running on this profile, on a free port unless `ROVER_CDP_PORT` is set too |
| `ROVER_CDP_PORT` | CDP port (default: `9222`). When set, Rover only uses this port. If another browser already has the profile open, set `ROVER_USER_DATA_DIR` as well |
| `ROVER_OWN_TAB` | `1` = start in a new tab instead of taking over an open one, for several Rover processes sharing one browser |
| `ROVER_HUMAN` | `1` = human-paced typing/clicking everywhere · `0` = never (default: automatic on bot-protected hosts) |
| `ROVER_HUMAN_DOMAINS` | Extra hosts that get human mode by default, comma-separated (`example.com,shop.io`) |
| `ROVER_INPUT` | `os` = start in OS input mode (real mouse/keyboard for every action, macOS). Default: `cdp`. Switch at runtime with `rover_mode` |
| `ROVER_ENGINE` | `patchright` (after `npm i patchright`) drives CDP through the patched Playwright fork. Full parity since Playwright 1.63 (the scan uses the public `ariaSnapshot({ mode: "ai" })`): fixture 51/51, real-site scenarios 21/21. `rover_mode` shows the active engine. Default: playwright-core |

Every tool is available on a self-hosted install; nothing is gated. Advanced and optional integrations are documented per tool in [TOOLS.md](TOOLS.md).

---

## Works With

- **Claude Code**: `claude mcp add rover-mcp`
- **Cursor**: MCP config in settings
- **Windsurf**: MCP config
- **VS Code + Continue**: MCP config
- **OpenClaw**: Native plugin or MCP server
- **Any MCP client**: stdio transport

---

## Requirements

- **Node.js** 18+
- **Brave or Chrome** installed (Rover launches it for you: no extension needed)
- **macOS** for the `os_*` tools (screen, mouse, keyboard):
  - `python3` with pyobjc: `pip3 install pyobjc-framework-Quartz pyobjc-framework-Vision pyobjc-framework-ApplicationServices`
  - Grant **Accessibility** and **Screen Recording** permissions to your terminal app (System Settings → Privacy & Security)
- Linux / Windows: browser tools work, `os_*` tools are macOS-only

---

## How it works

Rover launches its **own** Brave/Chrome instance with a dedicated profile at `~/.rover-mcp/browser-data`, exposing the Chrome DevTools Protocol on port 9222, and drives it directly over CDP: no extension, no injected scripts. The browser starts lazily the first time a tool needs it.

Log in to your sites manually once in that window; cookies and sessions persist across runs. Your everyday browser profile is never touched.

Environment overrides: `ROVER_BROWSER_PATH`, `ROVER_USER_DATA_DIR`, `ROVER_CDP_PORT`, `ROVER_HUMAN` / `ROVER_HUMAN_DOMAINS` for human-paced input.

Under the hood, `rover_scan` uses Playwright's accessibility snapshot with tracked refs (the same engine as Microsoft's `playwright-mcp`): every control gets a stable id, iframes are inlined, and `mode: "changes"` diffs against the previous scan. Actions resolve ids through the `aria-ref` selector, so three identical "Save" buttons are three distinct ids: never "the first one".

How Rover differs from Microsoft's Playwright MCP, feature by feature and with measured numbers: [docs/rover-vs-playwright-mcp.md](docs/rover-vs-playwright-mcp.md).

There is **no browser extension** any more (v1 had one). CDP gives exact element resolution, read-back and iframe access that a content script cannot; the profile stays a real, untouched Brave/Chrome profile.

---

## Testing

```bash
npm test              # offline: tool list, schemas, license, metrics (no browser)
npm run test:live     # drives the real Rover browser on local fixtures, in tabs it opens and closes
npm run test:forms    # the seller-dashboard form bench only (51 checks)
npm run test:practice # 21 real manual-task scenarios (the-internet, saucedemo, demoqa, formy, CURA…)
npm run test:sweep    # 140 real sites read-only (--set=extra|all, --only=host, --limit=N) → test/sweep-report.json
```

Engine code lives in `src/bridge/`: `state` (config, refs, buffers), `lifecycle` (connect, tabs, popups, dialogs, challenges), `scan` (AI snapshot with stable ids), `targeting` (query → element), `input` (human mouse/keyboard, OS mode), `navigation` (goto, waits, watch), `forms` (audit, fill, select, upload), `content` (read, extract, capture), `session` (cookies, storage, sessions). `src/playwright-bridge.ts` re-exports them; `src/index.ts` registers the tools.

`test/fixtures/forms-bench.html` is an offline page that reproduces the widget patterns of a modern seller dashboard: react-select with a zero-width input, "Choose …" boxes whose options render in a body-level portal, tag inputs, contenteditable composer, three identical Save buttons, drop zones with hidden file inputs, a virtualized inbox list, modal dialogs, `confirm()`/`prompt()` flows, French labels, a React-controlled input, an iframe form and a cookie banner. Every check reads the page state back through `window.__fx`, so a green run means the page really changed.

---

## License

<a id="license"></a>

Rover MCP is **source-available** under the [Business Source License 1.1](LICENSE).

- You can read, audit, run, modify and self-host it, for personal or internal business use, free of charge.
- You cannot offer it to third parties as a hosted or managed service, or sell it or a derivative as a competing product, without a commercial license.
- On the Change Date (four years after each release) that release becomes available under the Apache License 2.0.

Commercial licenses: contact RavioleLabs.

---

<p align="center">
  Built by <a href="https://raviolelabs.com">RavioleLabs</a>
</p>
