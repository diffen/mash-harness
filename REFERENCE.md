# Mash reference

[Get started](README.md#get-started) · [First task](#try-your-first-task) · [Desktop app](#desktop-app) · [Phone access](#phone-access) · [Providers](#supported-providers) · [Build](#build-from-source) · [Terminal](#terminal) · [Storage](#configuration-and-storage)

## Try your first task

1. Select **Add project** beside **Projects**. Choose a folder on your Mac. Mash opens a new conversation form.
2. Type what you want or select **Dictate** and speak. In the tour, we ask for a change to a notes app.

   > Add dark mode to my notes app.

3. Select **Task** at the top of **New conversation**. Choose an **Implementer** to make the change and a **Reviewer** to check it. You can use one provider for both. Leave automatic approval off to see tool permission requests.
4. Select **Start task**. Answer questions in the conversation. Mash shares your answers with both agents.
5. Open **Review findings** after the first review. Select a finding to see the report, the fix and the result of the next check. Try the change yourself.

### What a second agent can catch

In the tour, the switch works until the reviewer reopens the app. It starts in light mode.
The reviewer reports a blocker. The implementer fixes the bug and adds a test.
The reviewer runs the test and opens the app again. Dark mode stays on.

![The implementer adds the switch. The reviewer finds a bug. The implementer fixes it and adds a test. The reviewer verifies the fix.](assets/mash-review.png)

The default limit is seven reviews. If a blocker remains at the limit, you can add reviews, accept the result with blockers or stop the task.

### Change direction as you work

| What you want to do | How to do it in Mash |
| --- | --- |
| Talk through an idea first | Select **Chat** and then **Start chat**. When you want a second opinion, select **Add reviewer** in that chat. |
| Show the agent what you see | Paste a screenshot, select **Attach files** or type `@` to find a project file. Use **Dictate** for voice input. |
| Add a detail while an agent works | With Antigravity 1.6.1 or later, Claude Code or Codex, type the instruction and select **Send**. |
| Switch providers at a usage limit | Check usage in **Providers** where available. Stop the turn, then edit the role. The new agent gets the task, accepted logs and your answers. |
| Return to a finished feature | Open the conversation, add instructions and select **Continue task**. Both agents get the follow-up. |

## Desktop app

Open **Preferences** (Command-Comma) and select the default conversation mode. Use the section links at the top to go directly to Chat, Task, Brainstorm or other settings. Set the agent and automatic approval for each mode. For **Task**, also set the reviewer and review limit.
You can select a different provider, model or reasoning effort for one conversation.
Use **Providers** to check the tools on your Mac and see usage where the provider reports it.

### Projects and search

* In conversation lists, search results and mode selectors on desktop and phone, a speech bubble means **Chat**, a checked box means **Task** and two overlapping speech bubbles mean **Brainstorm**. The green checkbox identifies the mode. It stays the same when a task finishes. On the phone, a question or approval icon takes the place of the mode icon when Mash needs your input.
* Use the **+** beside a project to start another conversation. You can run conversations in different projects at the same time.
* Open the project menu to pin the project. Drag projects to change their order within the pinned or unpinned group.
* Mash keeps multiple drafts. Start a draft or discard it when you finish.
* Use the conversation menu to mark a favorite or hide a conversation. Hiding a conversation keeps its files and history. Select **Show hidden conversations** in the project menu to see it again. In Search, select **Include hidden conversations**.
* In a task or chat, select **Edit > Find…** or press **Command-F** on macOS or **Ctrl-F** on Windows and Linux. Type in the floating bar to find text in the title and the open pane. Expand a collapsed section to include its text. Click the down arrow or press **Enter** for the next match. Click the up arrow or press **Shift-Enter** for the previous match. Press **Escape** to close Find.
* Select **Search conversations** (Command-Shift-F on macOS or Ctrl-Shift-F on Windows and Linux) to search the current project. Select the sources to include. You can search agent replies, follow-ups, questions, answers and logs.

### Brainstorm with a panel

Choose **Brainstorm** in **New conversation**. Enter a topic and choose at least two agents. Two agents can use the same model.

- **Independent initial response** is on by default. When enabled, agents give their first opinions simultaneously, without seeing each other’s answers. This helps prevent groupthink. Subsequent rounds proceed normally (turn-by-turn).
- **Discussion rounds** sets the maximum number of rounds. Each agent gets one turn per round to reply or pass. Three agents and two rounds give up to six turns. Enter 0 for **Until quiet**. Mash then stops when everyone passes or the panel reaches the round limit (10 by default).
- **Agent response length per turn** asks for a brief reply (50–100 words), a normal reply (100–250 words) or a detailed reply (as much detail as needed). Mash does not cut off replies at a word count.

Select **Start brainstorm**.

- The desktop header shows the original topic below the name you give the brainstorm. Select **Show more** to read a long topic. The agent models and **YOLO** switch appear below the topic.
- The member list and desktop turn pills show the provider logo and a label such as **Agent3 · Opus**. If you chose **Provider default**, mash shows the model name when the provider reports it. Otherwise the label shows **Agent3 · Default**. The discussion also shows the provider name. The agents see only the name **Agent3**. Members see the discussion, including your answers. During an independent opening, you see each reply or pass as soon as it finishes. Each agent sees only the topic and its own exchanges with you. Mash waits for the opening to end before it shares replies with the panel and starts any remaining rounds.
- On the desktop, select a **You** pill to go to your topic, message or answer. Select a member pill to go to its turn. If the agent asked questions before passing, the **Q&A** pill takes you back to that exchange.
- The phone opens at the latest 10 entries, including passes. Scroll to the top and tap **Earlier messages** for up to 10 more. The button appears only when there are older entries. Reply headers show the agent number, provider, model and local time when available.
- A member can ask you several questions before giving a reply or passing. A small **PASS** line in the discussion shows who passed. Only you see it.
- On the phone, tap **Send message** at the end of the discussion to open the editor. Tap **Edit draft** to return to a saved draft. The message box is separate from the answer to an agent's question.
- During the discussion, use **Send** to give the whole panel a message or attachment. This keeps the round count unchanged. Mash tries to deliver it to the active agent immediately if its provider supports this. Each agent receives any missed messages on its next turn. During an independent opening, delivery waits until after the opening.
- **Stop** ends the discussion, interrupts all active agents and cancels remaining turns. Completed replies stay in the history.
- After the discussion ends, set the number of rounds and select **Continue discussion**. Add a message or attach files if you wish. Leave the box empty to continue the current topic. An agent with no turns left receives any missed messages when you continue.
- Type `@` in the topic or a later message to reference an agent or file. The picker shows the provider and model but inserts only the agent alias. The whole panel gets your message, even when it starts with `@Agent3`.
- On the phone, open **Conversation details** to select **Pause**. The phone shows which agent is finishing, or how many are finishing. When the active turns end, select **Resume** to continue the remaining turns. **Stop this turn** interrupts one member and pauses the schedule. Retry or skip an interrupted turn.
- You can ask agents to create or edit files in Brainstorm. For example, ask each agent to save an SVG with a unique filename. Agents share the workspace. If only one agent should edit a file, name that agent in your instructions. Keep YOLO off if you want permission prompts.
- Choose each agent's provider, model and effort before you start. These choices stay fixed for the discussion.
- To remove a member permanently, select the red **×** beside the model name. Check the agent and affected messages in the dialog. If the agent is working, select **Wait for turn** to answer questions or **Stop this turn** to interrupt it. The dialog shows the removal options when the turn ends. Select **Cancel** to keep the agent or **Remove Agent2** (for example) to confirm. Earlier replies stay in the discussion. After the last member leaves, you can still read and search it.
- To start a Chat or Task, open a new conversation. You can return to the saved panel later.

### Chats and reviews

Select **New conversation** and then **Chat**. Enter a message and select **Start chat**.
Press **Enter** to send a message or **Shift-Enter** to insert a line break.
To check the result, select **Add reviewer**. Choose the reviewer and review limit.
Enter any special instructions and select **Add reviewer and start**.
The implementer writes a summary of the work in the chat. The reviewer checks that work in the same project.

The desktop turn strip numbers agent turns in order, even when you switch between Chat and Task. Select **You** or **Follow-up** to go to your message or answer. For a Chat reply, select the pill with the provider logo and model name. For a Task turn, select **Impl** or **Review**. Each **Review** pill shows the result of that review. Search and the phone use the same numbers. On the phone, **Saved history** shows the newest turn first across both modes. Log filenames keep their original Task numbers.
A blocker is a problem the reviewer asks the implementer to resolve.
The implementer can fix the problem or explain why the change is unnecessary.
Either agent can ask you for a decision.

After the first accepted review, select **Review findings**. You can filter the list by severity, repeated reports, open findings or review.
Select a finding to read the reports, replies and reason for closure. Some older logs omit this information.
Select **Open source log** to read the original log or **Back to conversation** to return to the timeline.
Mash reads the saved logs locally. Opening this view uses no model tokens.

After a task, select **Continue task** to send a follow-up to both agents.
Use **Chat with implementer** to discuss the result with one agent. Use **Bring back reviewer** to resume reviews.

### Input, files and notifications

* Type `@` to find a file. Use **Attach files**, paste an image or drop files into the message box.
* For dictation, select Apple Speech or configure Azure in **Preferences**. Check the transcript before sending it. Azure processes audio remotely. Apple Speech can send audio to Apple when local recognition is unavailable.
* Local links use **Show in Finder** by default. In **Preferences**, select **Copy path** or an editor. Visual Studio Code, Cursor, Zed, Windsurf and Sublime Text can open a file at the specified line. Mash uses Finder for folders, app bundles or an unavailable editor.
* The Dock badge shows the number of conversations that need you. Select a notification to open the conversation. You can enable sounds for requests and completed tasks in **Preferences**.

### Send instructions while an agent works

In the desktop app, you can send messages to **either task role** and in chat when the active agent uses Antigravity (agy 1.6.1 or later), Claude Code or Codex. Type in the message box and press Enter or select **Send**. You can attach files. Answer any permission request or question first.

Mash saves each message. Antigravity and Codex can receive instructions while a command runs, even if that command starts a server. Mash waits for other active tools to finish. With Claude Code, it waits for all active tool results. Mash sends all waiting messages together in the order you sent them. Sending a message does not stop a running command.

The desktop and phone show the status of each message.

- **Queued** means that mash saved the message and is waiting for confirmation. You can send more instructions.
- **Delivered mid-turn** means that the provider confirmed receipt during this turn. The agent can still be working on the instruction.

Antigravity can close one prompt when you send another message during a command. Mash keeps those messages **Queued** until new agent activity or a final successful response confirms delivery. Several messages can change to **Delivered mid-turn** together. If you select **Stop** before confirmation, check the work before you send the message again.

- In a task, the box names the current role. Both roles get confirmed instructions in later task prompts. If the role changes before delivery, check the draft before sending it again.
- In chat, a saved message that arrives too late can start the next turn after a normal reply. If the turn already closed, the draft stays in the box.

**Stop** or **Stop turn** cancels the turn. Use **Restore** to put an unsent message back in the box if you already have a draft. If you see **Delivery unknown**, check the conversation before you send the message again.

### Permissions and questions

Mash shows the tool requests that each provider sends. Check the details before you approve an action.
Automatic approval (YOLO) lets agents use tools without your approval for each action.
It does not answer questions for you. Mash gives your answers to both agents.
It keeps tool permission decisions out of the Markdown logs.

### Desktop recording

[Watch a recorded session with Codex and Muse](assets/gui-demo.gif). The recording shows a file mention, usage, live turns and a review with no blockers. It compresses 125 seconds to 30 seconds.

## Phone access

Start with the [pairing steps](README.md#use-mash-on-your-phone). The Mac and the paired phone share the same running conversation.
To use Terminal instead, close the conversation in the app first. Close it in Terminal before you open it in the app.

On the phone, **Conversations** shows requests first. Tap a conversation to read it. Tap **Reply** or **Continue task** to write a message. Use the paperclip to attach a photo or file. To start a conversation, tap **New** and select **Chat** or **Task**. A task includes a reviewer.

For iPhone alerts, tap **Enable alerts**, then **Allow** in the Home Screen app after pairing. Mash sends a test notification to that phone. Check Notification Center for **Alerts are working!** Mash restores alerts automatically while it has permission. To turn them off, tap the bell in **Conversations**, then tap **Disable alerts**.

Mash restores phone access for approved phones when the desktop app starts or Tailscale reconnects. If you lose access, open **Phone access** on the computer to see what to do. **Turn off** keeps access off until you select **Enable phone access** again. Mash must be running. After a Mac restart, open Mash or add it to Login Items to start it when you sign in.

Use the same browser or Home Screen icon next time. Mash connects automatically, even after 30 minutes of inactivity. For a sensitive action, such as deletion or a lasting tool permission, check the details on your phone before you confirm. Anyone with your phone unlocked can use Mash. Protect it with a screen lock.

**iPhone Lockdown Mode** can stay on. If the browser cannot save a key, Mash uses a protected cookie for this site. If you use Safari, use a regular tab. If an earlier setup stopped with an IndexedDB error, start pairing again on the updated computer and scan the code.

To disconnect a lost phone, go to **Preferences → Phone access → Approved phones** and select **Remove**.

## Supported providers

Select a provider name for setup instructions. Install only the tools you need.
Mash runs them on the Mac with your existing accounts. Each role has its own session, even if both roles use the same model.

| Provider | Host protocol | Model & effort discovery | Notes |
|---|---|---|---|
| **[Claude Code](https://code.claude.com/docs/en/quickstart)** (`claude`) | `claude -p` bidirectional `stream-json` | Live discovery + `--effort` | Supports `Provider default` (your config) and `Claude recommended` (`default` alias). |
| **[Codex CLI](https://developers.openai.com/codex/cli/)** (`codex`) | `codex app-server --listen stdio://` | `model/list` + reasoning effort | Applies `model_reasoning_effort` at session start and `effort` on each `turn/start`. |
| **[Grok](https://x.ai/build)** (`grok`) | `grok agent --no-leader stdio` (ACP) | ACP config options + effort check | Requires Grok **1.0.30+**. Grok 1.x uses the Mash file service. Grok 2.x handles files directly and sends permission requests to Mash. |
| **[Muse](https://dev.meta.ai/docs/muse-code)** (`muse`) | `muse serve` over MSP | Live model selection | Tested on Muse Code 1.2.1 (macOS arm64). Explicit effort values are rejected until per-model support is verified. |
| **[Antigravity](https://antigravity.google/docs/cli/install)** (`antigravity`) | `agy acp` | ACP models + thinking levels | Sign in to `agy`. See [Antigravity ACP setup](https://antigravity.google/docs/cli/acp). |
| **[OpenCode](https://opencode.ai/docs/)** (`opencode`) | `opencode acp` | ACP models + effort levels | Mash supports OpenCode **2.4.6+** (the version that passed the mash live checks). Uses the models of the providers that you configured in OpenCode. |
| **Test agent** (`test`) | Built-in offline host | — | Deterministic scripted agent for trying mash or running tests without accounts. |

### Check the installation

After a Homebrew installation, run `mash` in Terminal. For a direct disk image installation, replace `mash` with `/Applications/mash.app/Contents/Resources/mash.pyz` in the commands below.

```sh
mash doctor          # Check versions and permission support
mash doctor --deep   # Run a short live turn with each ready provider. This uses quota.
```

The check lists all providers. It fails if no provider is ready, a selected provider is unavailable or a deep check fails.
The options `--implementer` and `--reviewer` override the saved roles. Use `--reviewer none` for a chat.
An `[agents.<name>]` section alone does not select a provider.

## Build from source

### Desktop app on macOS

To build on macOS, install Python 3.11 or later, Node.js (20.19 or later in the 20.x series, or 22.12 or later), rustup, and the Xcode Command Line Tools (`xcode-select --install`). Rustup selects the Rust version in [rust-toolchain.toml](gui/src-tauri/rust-toolchain.toml). The app uses `python3` from your login shell `PATH`. Set `MASH_PYTHON` to use a different Python executable. [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/#macos)

Quit Mash if it is open. Run this command from the repo root to build, install, and open `~/Applications/mash.app`.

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

### Terminal on macOS or Linux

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

## Terminal

Use `/brainstorm TOPIC` from the main prompt. Choose each provider and the discussion settings. In the discussion, use `/panel` for help. Use `/clear` to leave and `/resume` to return.

| Command | Effect |
|---|---|
| `/send TEXT` | Send to everyone, even if the text starts with a member name. You can also use this command while an agent waits for an answer. |
| `/ask Agent1,Agent3 TEXT` | Call selected members. |
| `/summarize Agent1` | Ask one member for a summary. |
| `/discuss 3` | Start three rounds without a new message. |
| `/pause`, `/continue` | Pause or continue the schedule. |
| `/stop Agent2`, `/retry Agent2`, `/skip Agent2` | Stop an attempt, retry it or skip the turn. |
| `/remove Agent2` | Preview permanent removal. Confirm to remove Agent2. The other agents keep their numbers. |
| `/publish` | Skip unfinished opening turns after a stop or failure and share completed replies with the panel. |

The Mac app and the terminal command use the same saved conversations.
The terminal command and `mash serve` use only the Python standard library.
For an example, [watch Codex implement a rate limiter and Grok review it](assets/demo.gif).

Start Mash in your project folder. To select another folder, add `--workspace /path/to/repo`.

```sh
mash
```

On first launch, Mash finds your provider tools and asks you to choose the roles. It saves the choices in `~/.mash/config.toml`. Use `/roles all` to select models and reasoning effort. You can also set them for one run.

```sh
mash --implementer claude --implementer-model sonnet --implementer-effort high \
     --reviewer codex --reviewer-effort medium
```

Type your task at `mash>`. Refer to files with `@path` or `@"path with spaces"`. Use the Up and Down arrows to recall the last 1,000 lines.

```text
mash> Audit @api/auth.py for session fixation and add regression tests
```

To try the review loop without using provider quota, run the offline test agent.

```sh
python3 -m mash --implementer test --reviewer test
```

The test agent writes sample logs and finishes with `Blockers: No`. It makes no changes to your code.

### Add a reviewer to a chat

Start with `mash --reviewer none`. To review a change in the same conversation, enter a review request.

```text
mash chat> /review Check the order after a restart.
```

Select a reviewer and a review limit. Mash stores chat history in `chat/` in the external conversation directory.
It creates no task logs in the workspace until you add a reviewer.

### Stop or continue work

* Press **Ctrl-C** during a turn to cancel it. File changes stay in place. At the prompt, **Ctrl-C** exits Mash and shows how to resume an incomplete conversation.
* To switch providers, models or reasoning effort, stop the turn. Run `/roles implementer` or `/roles reviewer`. The new session gets the task, accepted logs, your answers and a notice about any partial work.
* Use `/resume` to load saved settings. Mash ignores startup flags, restores missing exchange logs and resumes the original provider sessions when available.
* Use `/reopen TEXT` to send both roles a follow-up on a completed task.
* Use `--max-reviews N` to change the default of seven reviews. At the limit, you can add reviews, accept the result with blockers or abort.

### Interactive commands

| Command | Action |
|---|---|
| `/roles` | Show current role assignments. |
| `/roles implementer` | Change the implementer provider, model, and reasoning effort. |
| `/roles reviewer` | Change the reviewer provider, model, and reasoning effort. |
| `/roles all` | Configure both roles before starting a new conversation. |
| `/save-defaults` | Save current role choices to `~/.mash/config.toml` (preserves comments and other keys). |
| `/max-reviews [N]` | Show or set the total accepted-review limit. During an incomplete conversation, `N` must exceed the current limit. Chats refuse `/max-reviews N`. |
| `/status` | Show workspace, roles, models, efforts, YOLO state, turn, and review counts. |
| `/implementer [TEXT]` | Start the implementer turn (with optional instructions for this turn). |
| `/reviewer [TEXT]` | Start the reviewer turn (with optional instructions for this turn). |
| `/clarify TEXT` | Save a note delivered once to both roles on their next turn. |
| `/clear`, `/new` | Abort the current incomplete task, or leave a chat saved (use `/resume` to continue it). |
| `/abort` | Abort the current incomplete task (refused in a chat — use `/clear` to leave). |
| `/rename [NAME]` | Name the displayed conversation. Omit the name to edit or clear it. If none is selected, choose a saved conversation. |
| `/resume` | Pick an incomplete conversation or chat for this workspace. |
| `/reopen TEXT` | Continue a completed conversation with follow-up instructions for both roles. |
| `/yolo` / `/yolo off` | Turn automatic one-action tool approvals on or off. |
| `/review [TEXT]` | In a chat, attach a reviewer and transition into the review loop. |
| `/help` | Show command help. |

## Configuration and storage

Mash runs a deterministic review loop. It reads `Blockers: Yes` or `Blockers: No` in each accepted review.
The first result sends work back to the implementer, subject to the review limit. The second ends the task.

<details>
<summary><strong>Personal config (<code>~/.mash/config.toml</code>) &amp; effort precedence</strong></summary>

All sections are optional. Unknown keys raise an error, and Mash never loads project-local config files.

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

- Set `reviewer = "none"` in `[roles]` to start chats by default in the terminal.
- Optional `[agents.claude]`, `[agents.codex]`, `[agents.grok]`, `[agents.muse]`, `[agents.antigravity]`, `[agents.opencode]`, and `[agents.test]` sections accept `model`, `effort`, and the matching `preset`.
- **Effort precedence** `/roles` → CLI flag → `[roles]` key → `[agents.<provider>]` key → provider default. An empty effort string (`""`) in `[roles]` selects the provider default and does not fall through to `[agents.<provider>]`. Explicit effort values are validated against the model's supported levels before any task prompt is sent.
- You cannot enable YOLO in `config.toml`. Use `--yolo` / `--permission-mode bypass` or use `/yolo`.

</details>

<details>
<summary><strong>Saved conversations, exchange logs, and debug mode</strong></summary>

Mash stores conversation records outside the project in `~/.mash`. Only the owner has file permissions. Use `--state-dir DIR` or `MASH_STATE_DIR` to select another location. Personal settings stay in `~/.mash/config.toml`.

Mash saves these records in each conversation directory.
- `metadata.json` — optional name and name revision. Renaming leaves the original request and activity time unchanged.
- `conversation.json` — effective settings, provider session IDs, turn state, and acceptance records.
- `history/turn-NNN-implementation-log.md` and `history/turn-NNN-review-log.md` — canonical accepted pair for each turn (or `chat/` for chats before you add a reviewer).
- `events.ndjson` and `*-wire.ndjson` — full prompts, agent output, questions, permission decisions, and process results.

For Chat, Task and Brainstorm, see `provider_runs` in `conversation.json` or the `provider_run` events in `events.ndjson`. Each provider call has a separate record, including retries. The record identifies the mode, role or agent, turn and provider. Check `model_source` and `effort_source` for the source of each value.

- `reported` means the provider supplied the value for the session or turn.
- `selected` means the provider did not report a value. Mash saved the explicit selection.
- `unknown` means there was no report or explicit selection. The value is `null`.

The original selections stay in `roles` or `brainstorm.members`. A `null` selection continues to use the provider default on resume. Older conversations can lack records for earlier calls.

Inside the workspace, agents read and write turn logs under `<workspace>/.mash/exchange/<conversation-id>/history/`. Mash retains role-written logs there without auto-pruning in v1. Full prompts appear on screen only with `mash --debug`, though they are always saved externally. Mash filters terminal control sequences before display. It does not redact secrets from provider output or saved records.

### Conversation names

Each conversation starts with its original task or first chat message as its title. To change it, select **Rename** in the desktop sidebar menu or use the pencil beside the heading or search result. On the phone, use the menu beside the conversation or select **Rename** in details or search. Select **Use original title** to clear a name.

Use up to 200 characters on one line. Remove invisible controls such as text direction overrides. Names can be the same. The **Name and original request** search option checks both the custom name and the original request. The agents still receive the original request.

In the terminal, use `/rename` or select **Rename a conversation** in the `/resume`, `/reopen` or `/chat` list. You can also use the ID from `mash conversations list` in a second terminal during a turn. You can rename completed and aborted conversations. The last saved name applies across clients.

Use these commands to manage saved conversations.

```sh
mash conversations list
mash conversations rename CONVERSATION_ID "Safari login"
mash conversations rename CONVERSATION_ID --clear
mash conversations delete CONVERSATION_ID
mash conversations list --state-dir /absolute/path/to/state
```

If mash cannot parse `metadata.json`, it shows the original title. Rename or clear the name to repair it. Mash first saves the damaged file as `metadata.damaged-<uuid>.json` in the same directory.

Deletion displays both the canonical directory and the workspace exchange directory, requires confirmation, and leaves `.mash/.gitignore` and other conversations untouched.

</details>

<details>
<summary><strong>Provider-specific notes (Claude, Codex, Grok, Muse, Antigravity, OpenCode)</strong></summary>

### Models and reasoning effort

Each `/roles` command queries a provider once. The timeout is 20 seconds. Mash sends no task prompt for this check.
For Claude, Mash uses initialization and `get_settings`. For Codex, it uses `model/list` and `config/read`.
Grok, Antigravity and OpenCode use ACP session settings.

### Grok

Mash requests permissions for each session without changing your Grok configuration.

* With Grok 1.x, the Mash file service limits writes to the workspace, including `.mash/exchange/`.
  Reads also include Grok user and bundled skills, Claude user skills and the plugin cache, and shared skills in `~/.agents/skills`.
  Mash uses `GROK_HOME` and `CLAUDE_CONFIG_DIR` when set. Shell writes use normal permissions outside these file service rules.
* Grok 2.x reads and writes files directly. The Mash file service rules do not apply. Mash still shows the permission requests unless YOLO is on.
  If needed, run `grok login` with the command that Mash shows. Mash reads plan usage and reset times with `grok usage --json`.
* Mash automatically approves writes only to the active role’s assigned log. A single Write or exact Edit approval applies once to the matching file operation.
  If you gave a session grant, `/yolo off` resets the Grok session to clear it. Mash keeps accepted logs and your instructions.

### Antigravity

Mash runs `agy acp` with your account. It relays forms and questions. In YOLO mode, it approves one action at a time.
If Antigravity cannot read a saved session, Mash keeps its ID. You can try again or change the role.

### OpenCode

Use OpenCode 2.4.6 or later. Older versions fail the version check. OpenCode 1.x does not give ACP clients its `question` tool.
Mash runs `opencode acp` with your providers, agents and permissions.
For a multiple-choice question, enter `1, /other TEXT` to add your own answer to the selected option.

* OpenCode runs most tools without a request by default. To request approval for shell commands, include `{"action": "shell", "resource": "*", "effect": "ask"}` in the OpenCode 2 `permissions` array.
* Mash automatically approves a `write` of the assigned log or a `patch` that adds or updates only that log at its exact absolute path.
* Any agent can chat. Tasks require an agent that can write logs. If you use the read-only `plan` agent, set `default_agent` to an agent that can write files. Try again. If the session still uses `plan`, use `/reset-session <role>`.
* If a saved session is missing, Mash starts a new one. OpenCode does not report subscription limits.

Without a configured `model`, OpenCode uses the model from the latest saved session in any project.
An explicit model choice in one role can change the model of a later role that uses **Provider default**.
Mash shows the resolved model and checks the selected effort before work starts.
To keep a fixed model, set `model` in OpenCode or select a model for each role.

A `/roles` effort check for another model uses a temporary session. Mash deletes it after the check.
A per-user lock delays other Mash model reads and OpenCode session starts until deletion finishes.
All Mash processes use the private directory `/tmp/mash-<uid>`, independent of `--state-dir`, `MASH_STATE_DIR` and `TMPDIR`.
If the lock fails, **Providers** shows **cannot start** with the reason. Updating OpenCode does not correct a lock failure.

### Muse

Mash runs `muse serve` over MSP. Muse Code 1.2.1 passed the live checks on Apple Silicon.
These checks covered permissions, questions, automatic approval, cancellation, session resume, model selection, log exchange and reviewer cleanup.
Keep the default reasoning effort. Mash rejects explicit values until it can verify support for each model.

</details>
