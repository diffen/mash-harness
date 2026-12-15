<h1 align="center">Mash · AI pair programming on your Mac</h1>

<p align="center">
  <strong>Fewer bugs. Higher quality. Every task.</strong><br>
  One agent writes the code. Another checks it. Mash sends bugs back for a fix.
</p>

<p align="center">
  <a href="https://github.com/diffen/homebrew-mash/releases"><strong>Download for Mac</strong></a> &nbsp; · &nbsp;
  <a href="#get-started">Get started</a> &nbsp; · &nbsp;
  <a href="#use-mash-on-your-phone">Set up your iPhone</a> &nbsp; · &nbsp;
  <a href="LICENSE">MIT license</a>
</p>

Tell Mash what you want once. Let Claude Code build it and Codex test it, or choose your own pair.
Answer questions, check the changes and follow the review in one conversation on your Mac or iPhone.

[![Watch the Mash tour. See two agents build and check a feature. Add a reviewer to a chat, find past work and keep working from your phone.](assets/mash-tour.jpg)](assets/mash-tour.mp4?raw=true)

<p align="center">
  <a href="assets/mash-tour.mp4?raw=true"><strong>Download the tour (3:00 · MP4 · 15.3 MB)</strong></a>
</p>

## Use your existing subscriptions

**Claude Code · Codex · Antigravity · Grok · Muse · OpenCode**

Mix providers or use the same model in two separate sessions. You keep your sign-ins, skills, plugins and MCP servers.
Mash runs each provider’s command-line tool on your Mac. It uses the [Agent Client Protocol (ACP)](REFERENCE.md#supported-providers) for Antigravity, Grok and OpenCode. Your provider’s terms and usage limits still apply.

## What Mash does for you

* **Catch bugs before you ship.** The reviewer checks the code against your request and can run tests. If it finds a blocker, Mash sends the review to the implementer and starts another check after the fix.
* **Skip the copy and paste.** Mash passes the logs between agents and shares your answers with both. You can see what changed, what failed and how the team fixed it.
* **Start with one agent.** Talk through an idea in chat. Select **Add reviewer** when you want a second opinion on the work so far.
* **Find past work across providers.** Search a project’s chats, tasks and reviews, even if you forget which agent you used.
* **Keep working from your phone.** Start a task, answer a question or approve a tool request from your iPhone. Tailscale connects you privately to your Mac, where the agents keep running.

## Get started

The Mac app is in beta. It requires **Apple Silicon, macOS 14 or later and [Python 3.11 or later](https://www.python.org/downloads/macos/)**.

1. **Set up one agent.** Install a provider’s command-line tool and sign in once. If you already use it on this Mac, skip this step. [See setup links for all six providers](REFERENCE.md#supported-providers).
2. **[Download Mash](https://github.com/diffen/homebrew-mash/releases).** Open the `.dmg` file under **Assets** for the newest release. Drag `mash.app` to **Applications** and open it.
3. **Check your agent.** In the sidebar, select **Providers**. Look for **Available** beside your provider. If you installed a tool while Mash was open, select **Check again**.

If macOS cannot verify the developer, first check that you used the release link above or the Homebrew package below. Then go to **System Settings → Privacy & Security → Open Anyway**.

<details>
<summary><strong>Install or update with Homebrew</strong></summary>

Homebrew installs the Mac app, Python and the optional terminal command. Use the full package name.

```sh
brew tap diffen/mash
brew trust --cask diffen/mash/mash-harness
brew install --cask diffen/mash/mash-harness
open -a mash
```

The app uses `python3` from your login shell. Put `/opt/homebrew/bin` before `/usr/bin` on your `PATH` or set `MASH_PYTHON` to the Python executable.

To update, quit Mash with **Command-Q** first. Then run these commands.

```sh
brew update
brew upgrade --cask diffen/mash/mash-harness
```

To remove the app and terminal command, run `brew uninstall --cask diffen/mash/mash-harness`. This keeps your saved conversations in `~/.mash`.

</details>

## Try your first task

1. Select **Add project** beside **Projects**. Choose a folder on your Mac. Mash opens a new conversation form.
2. Type what you want or select **Dictate** and speak. In the tour, we ask for a change to a notes app.

   > Add dark mode to my notes app.

3. If you see **New chat**, select **Add reviewer**. Choose an **Implementer** to make the change and a **Reviewer** to check it. You can use one provider for both. Leave automatic approval off to see tool permission requests.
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
| Talk through an idea first | Select **×** on the Reviewer card and **Start chat**. When you want a second opinion, select **Add reviewer** in that chat. |
| Show the agent what you see | Paste a screenshot, select **Attach files** or type `@` to find a project file. Use **Dictate** for voice input. |
| Add a detail while an agent works | With Claude Code or Codex, type the instruction and select **Send**. Mash delivers it after active tools finish. |
| Switch providers at a usage limit | Check usage in **Providers** where available. Stop the turn, then edit the role. The new agent gets the task, accepted logs and your answers. |
| Return to a finished feature | Open the conversation, add instructions and select **Continue task**. Both agents get the follow-up. |

## Use Mash on your phone

Your iPhone connects to the running Mac app over a private [Tailscale](https://tailscale.com/download) network.
**Keep your Mac awake, online and running Mash.** Both screens show the same work. Closing the phone page leaves the task running.

1. Install Tailscale on both devices. Use version 1.106.4 or later on the Mac. Sign in with the same account.
2. On the Mac, open **Preferences → Phone access** and select **Enable phone access**.
3. Scan the QR code with your iPhone. For alerts, add Mash to your Home Screen and open the new icon. You can also use Safari without alerts.
4. Compare the codes on both screens. If they match, select **Allow access** on your Mac.

Open **Conversations** to see requests that need your answer first. Tap **Enable alerts** in the Home Screen app to get notifications. Tap **New** to start a chat or task. Tap the paperclip to send a photo or file.

**Approve only your own phone.** It can access all current and future projects, including hidden conversations. Agents can run tools with your Mac account. To disconnect a phone, select **Preferences → Phone access → Approved phones → Remove**.

### Where your work goes

Mash saves conversations on your Mac. The private phone connection does not change how your selected AI providers process prompts and files. Their data policies still apply. [Read about storage and permissions](REFERENCE.md#configuration-and-storage).

---

Mash stands for **Multi-Agent Super Harness**. It is open source under the [MIT license](LICENSE).

[Desktop guide and phone help](REFERENCE.md#desktop-app) · [Providers](REFERENCE.md#supported-providers) · [Build from source](REFERENCE.md#build-from-source) · [Terminal commands](REFERENCE.md#terminal) · [Report a bug](https://github.com/diffen/homebrew-mash/issues)
