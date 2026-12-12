"""Terminal input and safe display."""
import json
import re
import sys
import threading

# CSI, OSC, DCS, SOS, PM and APC, with 7-bit and 8-bit forms.
CONTROL = re.compile(r'(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[\x90\x98\x9d\x9e\x9f].*?(?:\x9c|\x07|$)|\x1b[P^_X].*?(?:\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[@-_])', re.S)


def safe_text(value):
    text = CONTROL.sub("", str(value))
    return "".join(c for c in text if c in "\n\t" or (ord(c) >= 32 and not 127 <= ord(c) <= 159))


class _CaptureSink:
    """An Activity target that only collects the Agent text of a chat turn."""

    def __init__(self, ui):
        self.ui = ui

    def stream(self, key, text, *, tool_id=None):
        del tool_id
        with self.ui.lock:
            self.ui._capture_text(key, text)

    def end_stream(self):
        self.ui._capture_open = False

    def tool_line(self, role, text, *, break_capture=True, tool_id=None):
        del role, text, tool_id
        if break_capture:
            self.ui._capture_open = False


class UI:
    def __init__(self, reader=input, output=None, debug=False):
        self.reader = reader
        self.output = output or sys.stdout
        self.lock = threading.RLock()
        self.debug = debug
        self._stream_key = None
        self.activities = {}
        self.history = None
        # Agent text of the active chat turn, one item for each text block.
        self._capture = None
        self._capture_open = False

    def enable_history(self, path):
        if self.reader is not input:
            return
        try:
            import readline
        except ImportError:
            self.show("Command history requires Python readline support.")
            return
        from .repl_history import ReplHistory
        self.history = ReplHistory(path, readline, self.show)

    def ask_command(self, prompt="mash> "):
        text = self.ask(prompt)
        if self.reader is input and sys.stdin.isatty():
            extra = self._read_pasted_lines()
            if extra:
                text = "\n".join([text, *extra])
        if self.history is not None:
            self.history.add(text)
        return text

    def _has_pending_stdin(self, fd, timeout=0.05):
        import select
        if select.select([fd], [], [], timeout)[0]:
            return True
        # Check for a pasted final line without a trailing newline. In canonical
        # mode, select() does not report partial line bytes until Enter arrives.
        try:
            import termios
            old = termios.tcgetattr(fd)
            try:
                new = termios.tcgetattr(fd)
                new[3] &= ~termios.ICANON
                new[6][termios.VMIN] = 0
                new[6][termios.VTIME] = 0
                termios.tcsetattr(fd, termios.TCSANOW, new)
                return bool(select.select([fd], [], [], 0.0)[0])
            finally:
                termios.tcsetattr(fd, termios.TCSANOW, old)
        except (ImportError, OSError):
            return False

    def _read_pasted_lines(self):
        try:
            fd = sys.stdin.fileno()
        except (AttributeError, OSError, ValueError):
            return []
        lines = []
        while self._has_pending_stdin(fd):
            try:
                lines.append(self.ask(""))
            except EOFError:
                break
        return lines

    def show(self, text):
        with self.lock:
            self.end_stream()
            print(safe_text(text), file=self.output, flush=True)

    def debug_text(self, text):
        """Show debug output: a full prompt or a raw provider line."""
        with self.lock:
            self._end_display_stream()
            print(safe_text(text), file=self.output, flush=True)

    def show_user_text(self, text):
        """Show text that the user wrote. Interfaces must not change its words."""
        self.show(text)

    def show_reopen(self, conversation, text, reviews):
        """Show the follow-up instructions when a completed conversation continues."""
        self.show(f"Continued conversation {conversation.data['id']}. Accepted reviews: {conversation.review_count}. "
                  f"Review limit: {conversation.data['max_reviews']} ({reviews} more). Follow-up instructions for both roles:")
        self.show_user_text(text)

    def show_mode_change(self, transition):
        """Show a mode transition between task mode and chat mode."""
        if not transition:
            return
        if transition.get("kind") == "task_to_chat":
            self.show("Reviewer paused. Single-agent chat mode with the implementer is active. "
                      "Use /review to bring back the reviewer.")
            return
        reviewer = transition.get("reviewer") or {}
        resume_msg = ("Mash will try to resume the paused reviewer session."
                      if transition.get("resume_planned")
                      else "Mash will start a new reviewer session.")
        self.show(
            f"Reviewer reinstated: {reviewer.get('provider')} / {reviewer.get('model') or 'provider default'} / "
            f"effort: {reviewer.get('effort') or 'provider default'}. "
            f"Review limit: {transition.get('max_reviews')} (+{transition.get('reviews')} more). {resume_msg}"
        )
        if transition.get("text"):
            self.show("Follow-up instructions:")
            self.show_user_text(transition["text"])

    def conversation_saved(self, conversation):
        """Mash calls this after it saves the conversation. The terminal does nothing."""

    def ask(self, prompt):
        with self.lock:
            self.end_stream()
            return self.reader(safe_text(prompt))

    def show_form_echo(self, text, *, form_request_id=None):
        """Show one answered form field before the review prompt."""
        self.show(text)

    def choose(self, prompt, choices, cancel=False, *, form_request_id=None):
        self.show(prompt)
        for i, choice in enumerate(choices, 1):
            self.show(f"{i}. {choice}")
        if cancel:
            self.show("Enter an empty answer to cancel.")
        while True:
            raw = self.ask("> ").strip()
            if not raw and cancel:
                return None
            if raw in choices:
                return choices.index(raw)
            if raw.isdigit() and 1 <= int(raw) <= len(choices):
                return int(raw) - 1
            self.show("Select one of the listed choices.")

    def start_capture(self):
        """Start to collect the Agent text blocks of a chat turn."""
        from .activity import Activity
        with self.lock:
            self._capture, self._capture_open = [], False
            for key in list(self.activities):
                if isinstance(key, tuple):
                    del self.activities[key]
                else:
                    activity = self.activities[key]
                    self.activities[key] = Activity(activity.ui, activity.role, activity.provider, activity.record)

    def stop_capture(self):
        """Stop the collection. Return the reply: the blocks with one empty line between them."""
        with self.lock:
            blocks, self._capture, self._capture_open = self._capture or [], None, False
        return "\n\n".join(block.strip("\n") for block in blocks if block.strip())

    def _capture_text(self, key, text):
        if self._capture is None:
            return
        if key[1] != "Agent":
            # Other text ends the Agent block, also in debug mode (_CaptureSink).
            self._capture_open = False
            return
        if self._capture_open:
            self._capture[-1] += text
        else:
            self._capture.append(text)
            self._capture_open = True

    def _end_display_stream(self):
        if self._stream_key is not None:
            print(file=self.output, flush=True)
            self._stream_key = None

    def end_stream(self):
        with self.lock:
            self._capture_open = False
            self._end_display_stream()

    def stream(self, key, text, *, tool_id=None):
        del tool_id
        with self.lock:
            if self._stream_key != key:
                if self._stream_key is not None:
                    self.end_stream()
                print(safe_text(f"[{key[0]} / {key[1]}]"), file=self.output)
                self._stream_key = key
            self._capture_text(key, text)
            print(safe_text(text), end="", file=self.output, flush=True)

    def begin_turn(self, role, provider, model, number, record, chat=False):
        from .activity import Activity
        with self.lock:
            self.end_stream()
            self.activities[role] = Activity(self, role, provider, record)
            self.show(f"{'Chat turn' if chat else 'Turn'} {number:03d} · {role.capitalize()} · {provider} · {model or 'provider default'}")
            self.show(f"Full provider output: {record}")

    def chat_message(self, number, text):
        """Show the user message of a chat turn. The terminal user typed it, so show nothing."""

    def user_instructions(self, role, text):
        """Show saved user instructions for the next turn of `role`, or a note
        for both roles (`role` "both"). The terminal user typed them, so show nothing."""

    def show_log(self, path):
        body = path.read_text(encoding="utf-8", errors="replace")
        self.show(f"Log accepted: {path}")
        preview = "\n".join(body.splitlines()[:35])
        if len(preview) > 3000:
            preview = preview[:3000]
        self.show(preview)
        if len(body.rstrip("\n")) > len(preview):
            self.show(f"Log output folded. Full log: {path}")

    def permission_lines(self, role, provider, req, workspace):
        """Return the display lines for one permission request."""
        if req.name == "approval/request":
            return [f"Permission: {provider} / {role}\nTool: {req.raw.get('toolName') or 'muse tool'}\nAction: {req.raw.get('summary') or req.target or 'Not supplied'}"]
        lines = []
        params = req.raw.get("params") or {}
        tool_call = params.get("toolCall") or {}
        tool = tool_call.get("_meta", {}).get("x.ai/tool", {}).get("label") or tool_call.get("name") or self.CODEX_TOOLS.get(req.name) or req.name
        if req.kind == "fs_write":
            tool = "Write file"
        lines.append(f"Permission: {provider} / {role}\nTool: {tool}\nAction: {tool_call.get('title') or req.target or 'Not supplied'}")
        lines.append(f"Working directory: {params.get('cwd') or workspace}")
        # Keep action details, but remove transport IDs and duplicate request data.
        details = req.raw.get("input") or params.get("toolCall", {}).get("rawInput") or {}
        if isinstance(details, dict):
            for key, value in details.items():
                lines.append(f"{key}: {self.detail(value)}")
        if params.get("reason"):
            lines.append(f"Reason: {params['reason']}")
        if req.kind == "fs_write":
            lines.append("File contents:\n" + str(req.raw.get("content") or ""))
        if req.raw.get("item", {}).get("changes"):
            for change in req.raw["item"]["changes"]:
                lines.append(f"Change: {change.get('path', '')}\n{change.get('diff', '')}")
        if params.get("permissions"):
            lines.append("Requested access: " + self.detail(params["permissions"]))
        return lines

    def permission(self, role, provider, req, workspace):
        for line in self.permission_lines(role, provider, req, workspace):
            self.show(line)

    def ask_permission(self, role, provider, req, workspace, choices):
        """Return one item of choices, or "/yolo" to enable automatic approval."""
        self.discard_input()
        self.permission(role, provider, req, workspace)
        for i, choice in enumerate(choices, 1):
            self.show(f"{i}. {self.permission_choice(req, choice)}")
        while True:
            raw = self.ask("Permission (or /yolo): ").strip()
            if raw == "/yolo":
                return raw
            if raw.isdigit() and 1 <= int(raw) <= len(choices):
                return choices[int(raw) - 1]
            if raw in choices:
                return raw
            self.show("Select one of the listed choices.")

    def ask_questions(self, role, provider, items, parse, message=None, form=False, *, form_request_id=None):
        """Ask each question and return the parsed answers in order.

        Each item has "question" (the provider question), "header" (or None),
        and "hints" (instruction lines). parse(index, raw) returns the parsed
        answer or raises ValueError, which is shown before the question is
        asked again. Other exceptions from parse stop the questions. A form
        accepts /decline and /cancel; parse handles them.
        """
        if message:
            self.show(message)
        answers = []
        for index, item in enumerate(items):
            q = item["question"]
            if item.get("header"):
                self.show(item["header"])
            self.show(q["text"])
            for i, option in enumerate(q.get("options", []), 1):
                self.show(f"{i}. {option}")
            for hint in item.get("hints", ()):
                self.show(hint)
            while True:
                try:
                    answers.append(parse(index, self.ask("> ")))
                    break
                except ValueError as exc:
                    self.show(str(exc))
        return answers

    def tool_line(self, role, text, *, break_capture=True, tool_id=None):
        """Show one short activity line, such as a tool action."""
        del tool_id
        if break_capture:
            self.show(f"[{role}] {text}")
            return
        with self.lock:
            self._end_display_stream()
            print(safe_text(f"[{role}] {text}"), file=self.output, flush=True)

    @staticmethod
    def detail(value):
        if isinstance(value, dict):
            return "; ".join(f"{key}: {UI.detail(item)}" for key, item in value.items())
        if isinstance(value, list):
            return ", ".join(UI.detail(item) for item in value)
        return str(value)

    # Codex approval requests, as the user reads them.
    CODEX_TOOLS = {
        "item/commandExecution/requestApproval": "Shell command",
        "execCommandApproval": "Shell command",
        "item/fileChange/requestApproval": "File change",
        "applyPatchApproval": "File change",
        "item/permissions/requestApproval": "Permissions",
        "mcpServer/elicitation/request": "MCP server request",
    }

    # Codex approval decisions, as the user reads them.
    CODEX_DECISIONS = {
        "accept": "Allow",
        "acceptForSession": "Allow for this session",
        "decline": "Deny",
        "cancel": "Deny and stop the turn",
    }

    def permission_choice(self, req, choice):
        for option in req.raw.get("params", {}).get("options", []):
            if option.get("optionId") == choice:
                return option.get("name") or str(choice)
        if req.name.startswith(("item/", "mcpServer/")) or req.name in {"applyPatchApproval", "execCommandApproval"}:
            if isinstance(choice, str) and choice in self.CODEX_DECISIONS:
                return self.CODEX_DECISIONS[choice]
            amendment = choice.get("acceptWithExecpolicyAmendment") if isinstance(choice, dict) else None
            if isinstance(amendment, dict):
                prefix = amendment.get("execpolicy_amendment") or []
                text = " ".join(str(part) for part in prefix) if isinstance(prefix, list) else str(prefix)
                text = " ".join(text.split())
                if len(text) > 80:
                    text = text[:79].rstrip() + "…"
                return f"Always allow commands that start with: {text}"
        if choice in ("allow", "deny"):
            return choice.capitalize()
        text = self.detail(choice)
        return text if len(text) <= 200 else text[:199].rstrip() + "…"

    def provider_event(self, role, provider, channel, line):
        from .activity import Activity
        with self.lock:
            if channel == "wire":
                if self.debug:
                    self.debug_text(f"[{provider} / {role} / stdout]\n{line}")
                return
            try:
                value = json.loads(line)
            except (ValueError, TypeError):
                value = None
            if self.debug and channel != "event":
                self.debug_text(f"[{provider} / {role} / {channel}]\n{line}")
            if channel == "stdin":
                if isinstance(value, dict) and value.get("method") == "turn/steer":
                    for item in value.get("params", {}).get("input", []):
                        if item.get("type") == "text":
                            self.show(f"[mash -> {role} / {provider} / user answer]\n{item['text']}")
                return
            if self.debug:
                # Debug display shows only the raw lines. A chat turn still
                # needs the reply text, so parse the line without display.
                if channel in {"stdout", "event"} and self._capture is not None and isinstance(value, dict):
                    sink = self.activities.get(("capture", role))
                    if sink is None or sink.provider != provider:
                        sink = self.activities[("capture", role)] = Activity(_CaptureSink(self), role, provider)
                    try:
                        sink.event(value)
                    except (KeyError, TypeError, ValueError, AttributeError):
                        pass
                return
            activity = self.activities.get(role)
            if activity is None or activity.provider != provider:
                activity = self.activities[role] = Activity(self, role, provider)
            if channel == "stderr":
                if re.search(r"\b(error|failed|exception|traceback)\b", line, re.I):
                    activity.say("Provider stderr: " + line)
                else:
                    activity.output(("raw", "stderr"), line + "\n", delta=True)
            elif isinstance(value, dict):
                try:
                    activity.event(value)
                except (KeyError, TypeError, ValueError, AttributeError):
                    # A new event shape must not stop the provider reader.
                    activity.fold_notice(("raw", "unrecognized-event"))
            elif line.strip():
                activity.output(("raw", "stdout"), line + "\n", delta=True)

    def discard_input(self):
        if sys.stdin.isatty():
            import termios
            termios.tcflush(sys.stdin.fileno(), termios.TCIFLUSH)
