<p align="center">
  <img src="gui/public/favicon.svg" width="56" height="56" alt="mash icon" />
</p>

<h1 align="center">mash: Pair programming for AI agents</h1>

<p align="center">
  Use your subscription: Claude Code · Codex CLI · Grok · Muse · Antigravity · OpenCode<br />
  Python 3.11+ · Zero runtime dependencies · CLI + macOS desktop app · MIT License
</p>

---

`mash` (**Multi Agent Super Harness**) lets you send a task to a pair of agents (one implementer and one reviewer) rather than a single agent. The result is higher quality output because of the forced review. The implementer and reviewer pass work back and forth over plain Markdown logs until the reviewer writes `Blockers: No`.

mash uses Claude Code CLI, Codex CLI, agy (Antigravity CLI), grok CLI, muse CLI and opencode CLI so you can use your existing subscriptions. Mash runs these first-party CLIs inside a deterministic Python loop, keeping your auth, skills, plugins, and MCP servers intact.

---

## GUI
<p align="center">
  <img src="assets/gui-demo.gif" width="960" alt="30-second real mash desktop app recording: New Task form with live Codex usage bars and @redirect.py autocomplete, multi-project sidebar showing the completed CLI task alongside the new run, live Codex implementation and Muse review turns, and completion with no blockers" />
</p>

<p align="center">
  <sub>Real <code>mash</code> desktop app session on macOS (React frontend + <code>mash serve</code>, Codex implementing, Muse reviewing, 125s run sped up to 30s): multi-project sidebar showing the completed CLI task, live Codex usage bars, <code>@</code> file autocomplete, real-time turn strip, and Muse's open-redirect audit closing on <code>Blockers: No</code>.</sub>
</p>

---

## CLI
<p align="center">
  <img src="assets/demo.gif" width="960" alt="30-second real mash CLI recording: Codex implements a sliding-window RateLimiter and unit tests, Grok reviews in a separate session, runs unittest, reports non-blocking feedback N1 and N2, and finishes with Blockers: No" />
</p>

<p align="center">
  <sub>Real <code>mash</code> CLI session on macOS (Codex implementing, Grok reviewing, 346s run trimmed and sped up to 30s): Codex implements a thread-safe sliding-window rate limiter and tests, Grok audits it in a separate session, runs <code>unittest</code>, reports non-blocking notes, and finishes on <code>Blockers: No</code>.</sub>
</p>

---

## Quick start

### Install on macOS with Homebrew (Apple Silicon, macOS 14.0+)

Homebrew installs both the macOS desktop app (`/Applications/mash.app`) and the `mash` CLI command. Always use the full cask name `diffen/mash/mash-harness`, and put Homebrew's `bin` directory (`/opt/homebrew/bin`) before `/usr/bin` on your login shell `PATH` so `python3` resolves to Homebrew Python 3.11 or later.

```sh
brew tap diffen/mash
brew trust --cask diffen/mash/mash-harness
brew install --cask diffen/mash/mash-harness
mash --version
open -a mash
```

- **First launch:** macOS can block the app because it cannot verify the developer. Confirm that you installed mash from `diffen/mash/mash-harness` (or downloaded the DMG from the [public Releases page](https://github.com/diffen/homebrew-mash/releases)), then open **System Settings > Privacy & Security > Open Anyway**. Homebrew also applies quarantine to its downloads.
- **Upgrade:** Quit `mash` (`Command-Q`) first so Homebrew does not replace the app during active turns:
  ```sh
  brew update
  brew upgrade --cask diffen/mash/mash-harness
  mash --version
  ```
- **Uninstall:** `brew uninstall --cask diffen/mash/mash-harness` removes the app and `mash` command while leaving `~/.mash` intact.
- **Direct DMG download & bug reports:** Download the macOS DMG from [Releases](https://github.com/diffen/homebrew-mash/releases) and report issues at [diffen/homebrew-mash/issues](https://github.com/diffen/homebrew-mash/issues).

### Install or run from source (macOS or Linux)

#### CLI

Requires **Python 3.11+**.

```sh
# Install into your Python environment
python3 -m pip install .

# Or run straight from the repo without installing
python3 -m mash

# Or build a single-file zipapp (stdlib only; still requires Python 3.11+)
python3 scripts/build_zipapp.py
./dist/mash --workspace /path/to/your/repo
```

#### Desktop app (GUI)

To build on macOS, install Python 3.11 or later, Node.js (20.19 or later in the 20.x series, or 22.12 or later), rustup, and the Xcode Command Line Tools (`xcode-select --install`). Rustup selects the Rust version in [rust-toolchain.toml](gui/src-tauri/rust-toolchain.toml). The app uses `python3` from your login shell `PATH`. Set `MASH_PYTHON` to use a different Python executable. [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/#macos)

Quit mash if it is open. Run this command from the repo root to build, install, and open `~/Applications/mash.app`.

```sh
./scripts/copy_to_applications.sh --skip-tests
```

The script builds from a copy of your source and installs the app without `sudo`. Add `--no-open` to install without opening the app.

To build an app bundle without installing it, run these commands from the repo root.

```sh
cd gui
npm ci
npm run desktop:build -- --bundles app
```

The build puts `mash.app` in `gui/src-tauri/target/release/bundle/macos/`. The app contains the mash backend and uses your installed Python.

### First run

Start mash inside any project folder (or pass `--workspace /path/to/repo`):

```sh
mash
```

On first launch, mash detects your installed provider CLIs, asks you to pick an implementer and reviewer, and saves the choices to `~/.mash/config.toml`. Use `/roles all` to pick specific models and reasoning efforts, or override them for a single run:

```sh
mash --implementer claude --implementer-model sonnet --implementer-effort high \
     --reviewer codex --reviewer-effort medium
```

Type your task at `mash>` (you can reference workspace files with `@path` or `@"path with spaces"` and recall the last 1,000 lines with Up/Down arrows):

```text
mash> Audit @api/auth.py for session fixation and add regression tests
```

Want to kick the tires offline without touching any provider quota?

```sh
python3 -m mash --implementer test --reviewer test
```

The test agent writes scripted protocol logs and finishes the loop with `Blockers: No` without implementing your task — use it to explore the harness, and switch to a real provider for actual work.

---

## Supported providers

Install and sign in to whichever first-party CLIs you already use. Mix any two providers — or use the same provider and model for both roles (mash still runs two isolated sessions).

| Provider | Host protocol | Model & effort discovery | Notes |
|---|---|---|---|
| **Claude Code** (`claude`) | `claude -p` bidirectional `stream-json` | Live discovery + `--effort` | Supports `Provider default` (your config) and `Claude recommended` (`default` alias). |
| **Codex CLI** (`codex`) | `codex app-server --listen stdio://` | `model/list` + reasoning effort | Applies `model_reasoning_effort` at session start and `effort` on each `turn/start`. |
| **Grok** (`grok`) | `grok agent --no-leader stdio` (ACP) | ACP config options + effort check | Requires Grok **1.0.30+**. Grok 1.x: workspace-scoped host filesystem relay. Grok 2.x: Grok does its own file access (no mash path checks); permission requests are relayed. |
| **Muse** (`muse`) | `muse serve` over MSP | Live model selection | Tested on Muse Code 1.2.1 (macOS arm64). Explicit effort values are rejected until per-model support is verified. |
| **Antigravity** (`antigravity`) | `agy acp` | ACP models + thinking levels | Sign in to `agy`. See [Antigravity ACP setup](https://antigravity.google/docs/cli/acp). |
| **OpenCode** (`opencode`) | `opencode acp` | ACP models + effort levels | Mash supports OpenCode **2.4.6+** (the version that passed the mash live checks). Uses the models of the providers that you configured in OpenCode. |
| **Test agent** (`test`) | Built-in offline host | — | Deterministic scripted agent for trying mash or running tests without accounts. |

Check your local provider setup any time:

```sh
mash doctor          # Check CLI versions and permission relay support
mash doctor --deep   # Run a tiny live turn through each ready provider (uses quota)
```

You only need the providers that you use. `mash doctor` lists every provider, but a provider that is not installed is not a problem. The check fails only when no provider is ready, when a provider of your effective roles is not ready, or when a deep check fails. The effective roles use the same rules as a task: `--implementer` and `--reviewer` replace the saved `[roles]` values, and `--reviewer none` means no reviewer. An `[agents.<name>]` section alone does not select a provider.

---

## Why mash?

- **Single agents grade their own homework.** Even running the *same* model in two separate sessions catches bugs the implementer rationalized away. Pairing two different providers — say, Claude Code implementing and Codex reviewing — catches even more.
- **Deterministic harness, zero LLM glue.** Mash is plain Python, not an agent-of-agents. Control flow depends on exactly one line: `Blockers: Yes` or `Blockers: No` at the top of the review log.
- **Uses the subscriptions and setups you already have.** Mash talks to each provider's native interactive host protocol (not one-shot `exec` wrappers or raw API keys). Your local config, skills, plugins, and MCP servers work out of the box.
- **Peers, not boss and subordinate.** Neither role outranks the other. A blocker is a reasoned request, not an order. When the implementer and reviewer disagree — or hit a product decision — either agent calls its native user-question tool, mash prompts *you* mid-turn, and your decision is injected into both roles.
- **Zero runtime dependencies.** The CLI and `mash serve` run on the Python 3.11+ standard library alone. `scripts/build_zipapp.py` packages mash into a single zipapp (`dist/mash`) that still requires Python 3.11+.

---

## Key workflows

### Start as a chat, upgrade to a review (`/review`)

Not every question needs a two-agent review loop. Set the reviewer to `none` (`--reviewer none`, `/roles reviewer` → `none`, or the X button of the Reviewer box in the desktop app) to get a fast single-agent chat at `mash chat>` with no protocol logs and no review limit.

When a quick chat turns into a real change, upgrade it in place:

```text
mash chat> /review Check edge cases around token expiry
```

Mash asks you to pick a reviewer and review limit, has the implementer write a cumulative implementation log of the chat result, and starts the full review loop in the same conversation.

In the desktop app, `Enter` sends a chat message and `Shift-Enter` inserts a newline. Mash stores chat history in `chat/` inside the external conversation directory and creates nothing under `.mash/exchange/` until you add a reviewer.

### Send instructions while an agent works

In the desktop app, you can send messages to **either task role** and in chat when the active agent uses Claude Code or Codex. Type in the message box and press Enter or select **Send**. You can attach files. Answer any permission request or question first.

Mash saves each message and waits for all active tools to finish. It then sends all waiting messages together in the order you sent them. Each message keeps its own entry and delivery status in the timeline. **Sent mid-turn** means the provider accepted it. Sending a message does not stop a running command.

- In a task, the box names the current role. Both roles get confirmed instructions in later task prompts. If the role changes before delivery, check the draft before sending it again.
- In chat, a saved message that arrives too late can start the next turn after a normal reply. If the turn already closed, the draft stays in the box.

**Stop** or **Stop turn** cancels the turn. Use **Restore** to put an unsent message back in the box if you already have a draft. If you see **Delivery unknown**, check the conversation before you send the message again.

### Native questions, permissions, and `/yolo`

- **Permissions stay interactive.** Tool approvals pass straight through to you and are never written into Markdown logs.
- **Yolo mode (`--yolo`, `--permission-mode bypass`, or `/yolo`)** approves tool actions one at a time without prompting. Toggle it back off mid-conversation with `/yolo off`. For safety, `config.toml` cannot enable yolo globally.
- **Questions always reach you.** Even in yolo mode, intercepted native user-question tools pause and ask you directly (numbered choices, multi-select with commas, or free text) and share your answer with both agents.

### Mid-flight control, resume, and reopen

- **Stop a turn without losing progress:** `Ctrl-C` cancels only the active turn and returns you to the prompt with workspace edits intact. `Ctrl-C` at the prompt exits mash (and prints resume instructions if an incomplete conversation is active).
- **Swap models mid-conversation:** Stop a turn and run `/roles implementer` or `/roles reviewer` to switch providers, models, or reasoning effort (e.g., if you hit a usage cap). The new session automatically receives the task, accepted logs, saved user answers, and notice of any partial work.
- **Pick up later (`/resume`):** Restores saved conversation settings (ignoring startup flags), repairs any missing workspace exchange logs from canonical history, and resumes exact provider sessions when available.
- **Continue finished work (`/reopen TEXT`):** Reopens a *completed* conversation with follow-up instructions delivered to both roles (great for addressing non-blocking feedback or adding a follow-up with full context).
- **Review cap (`--max-reviews N`):** Defaults to 7 accepted reviews. If blockers still remain at the limit, mash asks whether to add more reviews, accept with blockers, or abort.

---

## Desktop app (macOS)

The desktop app and CLI share your saved conversations. You can continue a task or chat in either interface. Close a conversation in Terminal before you open it in the app. The Mac app and its paired iPhone can use one live conversation together.

Highlights:
- **Multi-project sidebar** with concurrent conversations across projects, pinned projects that you can drag to reorder, favorites (stars), hide/show filtering, and persistent multi-drafts.
- **Live timeline + single-line turn strip** showing streaming agent activity, blocker status pills, formatted Markdown logs, and configurable local file links (**Show in Finder** by default, **Visual Studio Code**, **Cursor**, **Zed**, **Windsurf**, **Sublime Text**, or **Copy path** — editors jump straight to the cited line for regular files, while Finder reveals the file and handles folders, app bundles, or unavailable editors as fallback).
- **Review findings** in the conversation controls after the first accepted review. In chat with review history, it appears beside **Send**. Open it to see counts and filter by severity, repeated reports, open findings, or review. Select a finding to read its reports, replies, and closure. **Back to conversation** returns to the timeline. **Open source log** takes you to the accepted log. Older logs can have gaps or omit closure reasons. Using the view makes zero model calls and uses zero model tokens. The log format adds text to normal task turns.
- **Inline prompts & `@file` mentions** for tool permissions, native user questions, and workspace file references.
- **Provider usage summaries** right in the New Task and Providers views, plus macOS notifications, dock badges, and optional completion/input chimes (`Cmd+,` Preferences).

See the [Homebrew install instructions](#install-on-macos-with-homebrew-apple-silicon-macos-140) or [build the app from source](#desktop-app-gui).

---

### Use mash on your phone

Install or [upgrade the macOS app with Homebrew](#install-on-macos-with-homebrew-apple-silicon-macos-140). Open **Help → Use mash on your phone** or **Preferences → Phone access**. Select **Enable phone access**. Keep the computer awake with mash open.

1. Mash checks for [Tailscale](https://tailscale.com/download) 1.106.4 or later on the computer. This app connects your devices over a private network. Install it on both devices and sign in with the same account. If a step is missing, follow the instructions in mash. It checks again automatically.
2. Scan the QR code and open the link. On iPhone, follow the steps to add mash to your Home Screen. Open the new icon to start pairing. You can also continue in Safari without notifications.
3. Compare the codes on both screens. If they match, select **Allow access** on the computer. The phone opens your work automatically.

Approve only your own phone. Each approved phone can use all current and future mash projects, including hidden conversations, file previews and uploads. Agents can run tools with your computer account. Mash leaves your Tailscale access rules unchanged.

On the phone, **Conversations** shows requests first. Tap a conversation to read it. Tap **Reply** or **Continue task** to write a message. Use the paperclip to attach a photo or file. To start a conversation, tap **New** and select **Chat** or **Task**. A task includes a reviewer.

For iPhone alerts, tap **Enable alerts**, then **Allow** in the Home Screen app after pairing. Mash sends a test notification to that phone. Check Notification Center for **Alerts are working!** Mash restores alerts automatically while it has permission. To turn them off, tap the bell in **Conversations**, then tap **Disable alerts**.

Mash restores phone access for approved phones when the desktop app starts or Tailscale reconnects. If you lose access, open **Phone access** on the computer to see what to do. **Turn off** keeps access off until you select **Enable phone access** again. Mash must be running. After a Mac restart, open mash or add it to Login Items to start it when you sign in.

Use the same browser or Home Screen icon next time. Mash connects automatically, even after 30 minutes of inactivity. For a sensitive action, such as deletion or a lasting tool permission, check the details on your phone before you confirm. Anyone with your phone unlocked can use mash. Protect it with a screen lock.

**iPhone Lockdown Mode** can stay on. If the browser cannot save a key, mash uses a protected cookie for this site. If you use Safari, use a regular tab. If an earlier setup stopped with an IndexedDB error, start pairing again on the updated computer and scan the code.

To disconnect a lost phone, go to **Preferences → Phone access → Approved phones** and select **Remove**.

## Interactive commands

| Command | Action |
|---|---|
| `/roles` | Show current role assignments. |
| `/roles implementer` | Change the implementer provider, model, and reasoning effort. |
| `/roles reviewer` | Change the reviewer provider, model, and reasoning effort. |
| `/roles all` | Configure both roles before starting a new conversation. |
| `/save-defaults` | Save current role choices to `~/.mash/config.toml` (preserves comments and other keys). |
| `/max-reviews [N]` | Show or set the total accepted-review limit. During an incomplete conversation, `N` must exceed the current limit. Chats refuse `/max-reviews N`. |
| `/status` | Show workspace, roles, models, efforts, yolo state, turn, and review counts. |
| `/implementer [TEXT]` | Start the implementer turn (with optional instructions for this turn). |
| `/reviewer [TEXT]` | Start the reviewer turn (with optional instructions for this turn). |
| `/clarify TEXT` | Save a note delivered once to both roles on their next turn. |
| `/clear`, `/new` | Abort the current incomplete task, or leave a chat saved (use `/resume` to continue it). |
| `/abort` | Abort the current incomplete task (refused in a chat — use `/clear` to leave). |
| `/resume` | Pick an incomplete conversation or chat for this workspace. |
| `/reopen TEXT` | Continue a completed conversation with follow-up instructions for both roles. |
| `/yolo` / `/yolo off` | Turn automatic one-action tool approvals on or off. |
| `/review [TEXT]` | In a chat: attach a reviewer and transition into the review loop. |
| `/help` | Show command help. |

---

## Configuration & storage

<details>
<summary><strong>Personal config (<code>~/.mash/config.toml</code>) &amp; effort precedence</strong></summary>

All sections are optional. Unknown keys raise an error, and mash never loads project-local config files.

```toml
schema_version = 1

[roles]
implementer = "claude"
reviewer = "codex"
implementer_model = ""
reviewer_model = ""
implementer_effort = ""
reviewer_effort = ""

[conversation]
max_reviews = 7
ctrl_c_cleanup_seconds = 10

[permissions]
mode = "relay"
```

- Set `reviewer = "none"` in `[roles]` to default to chat mode.
- Optional `[agents.claude]`, `[agents.codex]`, `[agents.grok]`, `[agents.muse]`, `[agents.antigravity]`, `[agents.opencode]`, and `[agents.test]` sections accept `model`, `effort`, and the matching `preset`.
- **Effort precedence:** `/roles` → CLI flag → `[roles]` key → `[agents.<provider>]` key → provider default. An empty effort string (`""`) in `[roles]` selects the provider default and does not fall through to `[agents.<provider>]`. Explicit effort values are validated against the model's supported levels before any task prompt is sent.
- **Yolo cannot be set in `config.toml`** — pass `--yolo` / `--permission-mode bypass` or use `/yolo`.

</details>

<details>
<summary><strong>Saved conversations, exchange logs, and debug mode</strong></summary>

Mash stores canonical state outside your repo under `~/.mash` (override with `--state-dir DIR` or `MASH_STATE_DIR`; personal config stays at `~/.mash/config.toml`). Files are written with owner-only permissions.

Each conversation directory contains:
- `conversation.json` — effective settings, provider session IDs, turn state, and acceptance records.
- `history/turn-NNN-implementation-log.md` and `history/turn-NNN-review-log.md` — canonical accepted pair for each turn (or `chat/` for chats before a reviewer is added).
- `events.ndjson` and `*-wire.ndjson` — full prompts, agent output, questions, permission decisions, and process results.

Inside the workspace, agents read and write turn logs under `<workspace>/.mash/exchange/<conversation-id>/history/`. Mash retains role-written logs there without auto-pruning in v1. Full prompts appear on screen only with `mash --debug`, though they are always saved externally. Mash filters terminal control sequences before display; it does not redact secrets from provider output or saved records.

Manage saved conversations from the CLI:

```sh
mash conversations list
mash conversations delete CONVERSATION_ID
mash conversations list --state-dir /absolute/path/to/state
```

Deletion displays both the canonical directory and the workspace exchange directory, requires confirmation, and leaves `.mash/.gitignore` and other conversations untouched.

</details>

<details>
<summary><strong>Provider-specific notes (Claude, Codex, Grok, Muse, Antigravity, OpenCode)</strong></summary>

- **Model & effort discovery:** `/roles` queries each provider once per command (20-second timeout, no task prompt sent): Claude initialization + `get_settings`, Codex `model/list` + `config/read`, and Grok/Antigravity/OpenCode ACP session config options.
- **Grok (1.0.30+):** Mash forces permission requests per session without editing your Grok config. For Grok's host filesystem methods (`fs/write_text_file`, etc.), writes are restricted to the workspace (including `.mash/exchange/`) and reads also allow Grok user/bundled skills, Claude user skills/plugin cache, and shared skills in `~/.agents/skills` (honoring `GROK_HOME` and `CLAUDE_CONFIG_DIR`). Shell writes are not governed by that allow-list and go through normal permission prompts. Grok 2.x (for example the Homebrew `grok-build` 2.0.15) reads and writes files in its own process and does not use these methods, so the allow-list does not apply to it; its write permission requests still come to you (or are approved automatically in yolo mode). Grok 2.x also has its own sign-in: if mash reports that Grok is not signed in, run `grok login` with the command that mash names. With Grok 2.x, the desktop app shows your plan usage (for example the weekly limit and the reset time) from `grok usage --json`. Writes targeting only the running role's assigned log are auto-approved; a single Write or exact Edit approval is reused once for the matching file operation. If you grant a Grok session-level approval and later run `/yolo off`, mash resets the Grok session to clear the grant while carrying forward accepted logs and user instructions.
- **Antigravity:** Runs `agy acp` with your signed-in account and relays native forms/questions and one-action yolo approvals. If Antigravity cannot read a saved session, mash preserves its ID so you can retry or swap the role.
- **OpenCode (2.4.6+):** Runs `opencode acp` with your OpenCode configuration, providers, and agents. Mash supports OpenCode 2.4.6 and later because 2.4.6 is the version that passed the mash live checks; mash refuses older versions with an update instruction. (OpenCode 1.x does not give its native `question` tool to ACP clients.) Mash relays native questions (for a multiple choice, enter `1, /other TEXT` to add your own answer to the selected options) and the permission requests that your OpenCode permission rules ask for. In OpenCode 2 these rules are in the `permissions` array, for example `{"action": "shell", "resource": "*", "effect": "ask"}`. With the OpenCode default rules, most tools run without a request. Mash approves only these log writes automatically: a `write` of the assigned log, or a `patch` that adds or updates only that file and names it with its exact absolute path. Mash keeps your agent and its permission rules. A chat works with any agent. Before a task turn, which must write a log, mash stops if the session uses the read-only `plan` agent: set `default_agent` to an agent that can write files and retry. If the session still uses `plan`, use `/reset-session <role>`. If OpenCode reports that a saved session does not exist, mash starts a new session. OpenCode does not report subscription limits, so the desktop app usage summary shows it as unsupported.
- **OpenCode default model:** Since OpenCode 2.4.5, without a configured `model`, OpenCode uses the model of your latest saved session (in any project) for a new session. A `/roles` effort lookup for another model sets that model in a temporary session. Mash deletes that session after the lookup, and a per-user lock makes other mash model reads and OpenCode session starts wait until the delete is done. The lock is in the private directory `/tmp/mash-<uid>`. The path does not depend on `~/.mash`, `--state-dir`, `MASH_STATE_DIR`, or `TMPDIR`, so all mash processes use the same lock. If mash cannot use the lock, the provider list shows OpenCode as `cannot start` with the reason; an update of OpenCode does not correct this. A role session is a real session, so a role with an explicit model can change the default for a later role with `Provider default`. Mash shows the model that a `Provider default` role uses and checks an explicit effort against that model before task work. To fix the model, set `model` in your OpenCode configuration or select a model for each OpenCode role.
- **Muse:** Runs `muse serve` over MSP. Live release checks passed with Muse Code 1.2.1 on macOS arm64 (permissions, native questions, yolo toggling, cancellation, exact session resume, model selection, workspace log exchange, and reviewer cleanup). Keep effort at provider default — mash rejects explicit Muse effort values until per-model support is verified.

</details>

---

## License

MIT — see [LICENSE](LICENSE).
