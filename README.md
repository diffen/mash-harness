<h1 align="center">MASH · Multi-Agent Super Harness</h1>

<p align="center">
  <strong>Fewer bugs. Higher quality. Every task.</strong>
</p>

<p align="center">
  <a href="https://github.com/diffen/homebrew-mash/releases/download/v0.1.34/mash-0.1.34-macos-arm64.dmg"><strong>Download</strong></a> &nbsp; · &nbsp;
  <a href="#get-started">Get started</a> &nbsp; · &nbsp;
  <a href="#use-mash-on-your-phone">Set up on your phone</a> &nbsp; · &nbsp;
  <a href="LICENSE">MIT license</a>
</p>

- **Meta-harness:** All your conversations with different agents in one place. Bring your own subscriptions.
- **AI pair programming:** One agent writes the code. Another checks it. Mash runs the implement ⇄ review loop until there are no blockers.
- **Available on the go:** Work on your computer, or remotely from your phone.
- **Open source:** MIT license.

## Watch the three-minute tour

https://github.com/user-attachments/assets/d1066514-1a6e-411f-9adb-806636d59c87

## What Mash does for you

* **Catch bugs before you ship.** The reviewer checks the code against your request and can run tests. If it finds a blocker, Mash sends the review to the implementer and starts another check after the fix.
* **Skip the copy and paste.** Mash passes the logs between agents and shares your answers with both. You can see what changed, what failed and how the team fixed it.
* **Start with one agent.** Talk through an idea in chat. Select **Add reviewer** when you want a second opinion on the work so far.
* **Discuss an idea with a panel.** In a [source build](REFERENCE.md#build-from-source), choose [Brainstorm](REFERENCE.md#brainstorm-with-a-panel). Ask two or more agents to compare ideas. You can ask one member directly or let the group take turns until everyone passes.
* **Find past work across providers.** Search a project’s chats, brainstorms, tasks and reviews, even if you forget which agent you used.
* **Keep working from your phone.** Start a conversation, answer a question or approve a tool request from your phone. Tailscale connects you privately to your Mac, where the agents keep running.

## Get started

**Prerequisites:** A Mac with Apple Silicon and macOS 14 or later. At least one [supported agent CLI](REFERENCE.md#supported-providers), installed and signed in: Claude Code, Codex, Antigravity, Grok, Muse or OpenCode.

Install Mash in one of these three ways. Then [try your first task](REFERENCE.md#try-your-first-task).

### Install with Homebrew

```sh
brew tap diffen/mash
brew trust --cask diffen/mash/mash-harness
brew install --cask diffen/mash/mash-harness
open -a mash
```

<details>
<summary><strong>Update or remove the Homebrew package</strong></summary>

The app uses `python3` from your login shell. Put `/opt/homebrew/bin` before `/usr/bin` on your `PATH` or set `MASH_PYTHON` to the Python executable.

To update, quit Mash with **Command-Q** first. Then run these commands.

```sh
brew update
brew upgrade --cask diffen/mash/mash-harness
```

To remove the app and terminal command, run `brew uninstall --cask diffen/mash/mash-harness`. This keeps your saved conversations in `~/.mash`.

</details>

### Or download the app

[Download the DMG for Apple Silicon](https://github.com/diffen/homebrew-mash/releases/download/v0.1.34/mash-0.1.34-macos-arm64.dmg). Open it and drag `mash.app` to **Applications**. The app also needs [Python 3.11 or later](https://www.python.org/downloads/macos/).

If macOS cannot verify the developer, go to **System Settings → Privacy & Security → Open Anyway**.

### Or build from source

See [Build from source](REFERENCE.md#build-from-source).

## Use Mash on your phone

Your phone can connect to the running Mac app over a private [Tailscale](https://tailscale.com/download) network.
**Keep your Mac awake, online and running Mash.** Both screens show the same work. Closing the phone page leaves the conversation running.

1. Install Tailscale on both devices. Use version 1.106.4 or later on the Mac. Sign in with the same account.
2. On the Mac, open **Preferences → Phone access** and select **Enable phone access**.
3. Scan the QR code with your phone. For alerts, add Mash to your Home Screen and open the new icon. You can also use Safari without alerts.
4. Compare the codes on both screens. If they match, select **Allow access** on your Mac.

Open **Conversations** to see requests that need your answer first. Tap **Enable alerts** in the Home Screen app to get notifications. Tap **New** to start a chat or task. Tap the paperclip to send a photo or file.

**Approve only your own phone.** It can access all current and future projects, including hidden conversations. Agents can run tools with your Mac account. To disconnect a phone, select **Preferences → Phone access → Approved phones → Remove**.

### Where your work goes

Mash saves conversations on your Mac. The private phone connection does not change how your selected AI providers process prompts and files. Their data policies still apply. [Read about storage and permissions](REFERENCE.md#configuration-and-storage).

---

Mash stands for **Multi-Agent Super Harness**. It is open source under the [MIT license](LICENSE).

[Your first task](REFERENCE.md#try-your-first-task) · [Desktop guide and phone help](REFERENCE.md#desktop-app) · [Providers](REFERENCE.md#supported-providers) · [Build from source](REFERENCE.md#build-from-source) · [Terminal commands](REFERENCE.md#terminal) · [Report a bug](https://github.com/diffen/homebrew-mash/issues)
