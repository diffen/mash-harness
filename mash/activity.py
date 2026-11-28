"""Translate provider events into readable activity. Keep wire records separate."""
import json
from collections import defaultdict


def content_text(value):
    """Read provider text blocks without printing their JSON envelopes."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(filter(None, (content_text(item) for item in value)))
    if isinstance(value, dict):
        for key in ("text", "thinking", "content", "message"):
            if key in value:
                return content_text(value[key])
    return ""


class Activity:
    def __init__(self, ui, role, provider, record=None):
        self.ui, self.role, self.provider, self.record = ui, role, provider, record
        self.text = defaultdict(str)
        self.tools = set()
        self.tool_output = defaultdict(str)
        self.folded = set()
        self.notices = set()
        self.claude_blocks = {}
        self.claude_streamed = []
        self.claude_message = 0

    def say(self, text, *, break_capture=True):
        if break_capture:
            self.ui.tool_line(self.role, text)
        else:
            self.ui.tool_line(self.role, text, break_capture=False)

    def prose(self, text, kind="Agent", key="message", delta=False, dedup_all=False):
        if not isinstance(text, str) or not text:
            return
        track = (kind, key)
        old = self.text[track]
        if not delta:
            if text == old or (dedup_all and kind == "Agent" and text in self.text[(kind, "all")]):
                self.ui.end_stream()
                return
            if old and text.startswith(old):
                text = text[len(old):]
        self.text[track] += text
        if kind == "Agent":
            self.text[(kind, "all")] += text
        self.ui.stream((self.role, kind), text)
        if not delta:
            self.ui.end_stream()

    def tool(self, key, name, details=None):
        if key in self.tools:
            return
        self.tools.add(key)
        detail = details if isinstance(details, dict) else {}
        target = next((detail[k] for k in ("command", "file_path", "path", "pattern", "query", "url") if detail.get(k)), "")
        if isinstance(target, list):
            target = " ".join(str(part) for part in target)
        text = f"{name}: {target}" if target else str(name)
        self.say(text[:400])
        if len(text) > 400:
            self.fold_notice((key, "action"))

    def fold_notice(self, key):
        if key in self.folded:
            return
        self.folded.add(key)
        self.say(f"Output folded. Full output: {self.record or 'the provider wire record'}")

    def output(self, key, text, delta=False):
        original = text
        text = content_text(text)
        if not text:
            if original:
                self.fold_notice(key)
            return
        old = self.tool_output[key]
        if not delta:
            if text == old:
                return
            if old and text.startswith(old):
                text = text[len(old):]
        self.tool_output[key] += text
        remaining = max(0, 1200 - len(old))
        if remaining:
            self.ui.stream((self.role, "Tool output"), text[:remaining])
            if not delta:
                self.ui.end_stream()
        if len(text) > remaining:
            self.fold_notice(key)

    def error(self, value, retry=False):
        text = content_text(value)
        if not text:
            text = str(value)
        # Codex puts the cause in additionalDetails, for example
        # "Selected model is at capacity." The message is only "Reconnecting... 2/5".
        details = value.get("additionalDetails") if isinstance(value, dict) else None
        if isinstance(details, str) and details.strip() and details.strip() not in text:
            text = f"{text} ({details.strip()})"
        # The provider tries again. This is not yet a failure of the turn.
        self.say(("Retrying: " if retry else "Error: ") + text)

    def event(self, msg):
        # Native questions and permissions are displayed by Engine.policy.
        if self.provider == "claude":
            self.claude(msg)
        elif self.provider == "codex":
            self.codex(msg)
        elif self.provider in {"grok", "antigravity"}:
            self.acp(msg)
        elif self.provider == "muse":
            self.muse(msg)
        elif self.provider == "test" and isinstance(msg.get("agent"), str):
            # The offline test agent sends its chat reply as {"agent": TEXT}.
            self.prose(msg["agent"])
        elif msg.get("error"):
            self.error(msg["error"])

    def claude(self, msg):
        kind = msg.get("type")
        if kind == "stream_event":
            event = msg.get("event") or {}
            subtype = event.get("type")
            index = event.get("index", 0)
            if subtype == "message_start":
                self.claude_message += 1
                self.claude_blocks = {}
                self.claude_streamed = []
            elif subtype == "content_block_start":
                block = event.get("content_block") or {}
                self.claude_blocks[index] = block
            elif subtype == "content_block_stop":
                block = self.claude_blocks.get(index, {})
                if block.get("type") == "tool_use" and block.get("name") != "AskUserQuestion":
                    details = block.get("input") or {}
                    try:
                        details = json.loads(block["partial_json"]) if block.get("partial_json") else details
                    except ValueError:
                        pass
                    self.tool(block.get("id"), block.get("name", "Tool"), details)
            elif subtype == "content_block_delta":
                delta = event.get("delta") or {}
                key = (self.claude_message, index)
                if delta.get("type") == "text_delta":
                    if ("Agent", index) not in self.claude_streamed:
                        self.claude_streamed.append(("Agent", index))
                    self.prose(delta.get("text"), key=key, delta=True)
                elif delta.get("type") == "thinking_delta":
                    if ("Reasoning", index) not in self.claude_streamed:
                        self.claude_streamed.append(("Reasoning", index))
                    self.prose(delta.get("thinking"), kind="Reasoning", key=key, delta=True)
                elif delta.get("type") == "input_json_delta":
                    block = self.claude_blocks.setdefault(index, {})
                    block["partial_json"] = block.get("partial_json", "") + delta.get("partial_json", "")
            return
        if kind == "assistant":
            for index, block in enumerate((msg.get("message") or {}).get("content") or []):
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype in {"text", "thinking"}:
                    bkind = "Agent" if btype == "text" else "Reasoning"
                    btext = block.get(btype)
                    # Claude can send one assistant event per block at content
                    # index 0 while deltas used the stream block index. Match
                    # against streamed blocks of this same message.
                    matched = None
                    if isinstance(btext, str) and btext:
                        for entry in self.claude_streamed:
                            if entry[0] != bkind:
                                continue
                            streamed = self.text[(bkind, (self.claude_message, entry[1]))]
                            if streamed and (btext == streamed or btext.startswith(streamed)):
                                matched = entry
                                break
                    if matched is not None:
                        self.claude_streamed.remove(matched)
                        key = (self.claude_message, matched[1])
                    else:
                        key = (self.claude_message, index)
                    self.prose(btext, kind=bkind, key=key)
                elif btype == "tool_use" and block.get("name") != "AskUserQuestion":
                    self.tool(block.get("id"), block.get("name", "Tool"), block.get("input"))
        elif kind == "user":
            for block in (msg.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    if block.get("is_error"):
                        self.say("Tool failed.")
                    self.output(block.get("tool_use_id"), block.get("content"))
        elif kind == "result":
            if msg.get("is_error"):
                for error in msg.get("errors") or [msg.get("result") or "Provider turn failed."]:
                    self.error(error)
            else:
                self.prose(msg.get("result"), key="final", dedup_all=True)
        elif kind == "system" and msg.get("subtype") in {"compact_boundary", "status"}:
            self.say("Context was compacted." if msg.get("subtype") == "compact_boundary" else (msg.get("status") or "Provider is working."))

    def codex(self, msg):
        method = msg.get("method", "")
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            return
        if "id" in msg and method:
            return
        if msg.get("error"):
            self.error(msg["error"])
            return
        key = params.get("itemId", "message")
        if method == "item/agentMessage/delta":
            self.prose(params.get("delta"), key=key, delta=True)
        elif "reasoning" in method.lower() and method.endswith(("Delta", "/delta")):
            self.prose(params.get("delta"), kind="Reasoning", key=key, delta=True)
        elif method == "item/commandExecution/outputDelta":
            self.output(key, params.get("delta"), delta=True)
        elif method in {"item/started", "item/completed"}:
            item = params.get("item") or {}
            key = item.get("id", key)
            kind = item.get("type")
            complete = method == "item/completed"
            if kind == "agentMessage":
                if not item.get("questions") and complete:
                    self.prose(item.get("text"), key=key)
            elif kind == "reasoning" and complete:
                summary = content_text(item.get("summary"))
                body = content_text(item.get("content"))
                self.prose(summary, kind="Reasoning", key=key)
                if body and body != summary:
                    self.prose(body, kind="Reasoning", key=(key, "content"))
            elif kind == "commandExecution":
                self.tool(key, "Running", item)
                if complete:
                    self.output(key, item.get("aggregatedOutput"))
                    code = item.get("exitCode")
                    if code is not None:
                        self.say(f"Command ended with exit code {code}.")
            elif kind == "fileChange":
                changes = item.get("changes") or []
                paths = ", ".join(str(c.get("path", "")) for c in changes if isinstance(c, dict))
                self.tool(key, "File changes", {"path": paths})
                if complete:
                    self.say(f"File change: {item.get('status', 'ended')}.")
            elif kind in {"mcpToolCall", "dynamicToolCall", "toolCall", "webSearch", "imageGeneration", "collabAgentToolCall"}:
                self.tool(key, item.get("tool") or item.get("name") or kind, item.get("arguments") or item)
                if complete:
                    if item.get("error"):
                        self.error(item["error"])
                    self.output(key, item.get("result") or item.get("output"))
                    if item.get("status") == "failed":
                        self.say("Tool failed.")
        elif method in {"error", "turn/failed"}:
            self.error(params.get("error") or params.get("message") or "Provider turn failed.",
                       retry=params.get("willRetry") is True)
        elif method == "turn/completed":
            self.ui.end_stream()
            turn = params.get("turn") or {}
            if turn.get("error"):
                self.error(turn["error"])
        elif method == "thread/compacted":
            self.say("Context was compacted.")

    def acp(self, msg):
        method = msg.get("method", "")
        if "id" in msg and method:
            return
        if msg.get("error"):
            self.error(msg["error"])
            return
        params = msg.get("params") or {}
        update = params.get("update") or {}
        if not isinstance(update, dict):
            return
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            self.prose(content_text(update.get("content")), delta=True)
        elif kind == "agent_thought_chunk":
            self.prose(content_text(update.get("content")), kind="Reasoning", delta=True)
        elif kind in {"tool_call", "tool_call_update"}:
            key = update.get("toolCallId")
            if self.provider == "antigravity" and update.get("name") == "ask_question":
                return
            if kind == "tool_call":
                self.tool(key, update.get("title") or update.get("kind") or "Tool", update.get("rawInput"))
            if update.get("status") == "failed":
                self.say("Tool failed.")
            self.output(key, update.get("content") or update.get("rawOutput"))
        elif kind == "plan":
            text = "\n".join(f"{entry.get('status', 'pending')}: {entry.get('content', '')}" for entry in update.get("entries", []))
            if text and text not in self.notices:
                self.notices.add(text)
                self.say("Plan\n" + text)

    def muse(self, msg):
        method = msg.get("method", "")
        if "id" in msg and method:
            return
        if msg.get("error"):
            self.error(msg["error"])
            return
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            return
        if method == "item/delta":
            key = params.get("itemId", "message")
            field = params.get("field", "text")
            if field == "text":
                self.prose(params.get("delta"), key=key, delta=True)
            elif field == "output":
                self.output(key, params.get("delta"), delta=True)
            elif field.startswith("summary"):
                self.prose(params.get("delta"), kind="Reasoning", key=key, delta=True)
            return
        if method in {"item/started", "item/updated", "item/completed"}:
            item = params.get("item") or {}
            if not isinstance(item, dict):
                return
            key = item.get("itemId") or item.get("id") or params.get("itemId") or "message"
            kind = item.get("kind")
            complete = method == "item/completed"
            if kind == "agentMessage":
                if complete:
                    self.prose(item.get("text"), key=key)
            elif kind == "reasoning":
                if complete:
                    summary = "\n".join(str(part) for part in item.get("summary") or [])
                    body = item.get("text") or ""
                    self.prose(summary, kind="Reasoning", key=key)
                    if body and body != summary:
                        self.prose(body, kind="Reasoning", key=(key, "content"))
            elif kind in {"toolCall", "userShell", "subagent"}:
                if method == "item/started":
                    self.tool(key, item.get("tool") or kind,
                              {"command": item.get("commandText"),
                               "path": item.get("args")})
                if complete:
                    if item.get("status") in {"failed", "cancelled"}:
                        self.say("Tool failed.")
                    if item.get("failureReason"):
                        self.error(item["failureReason"])
                    self.output(key, item.get("visibleOutput"))
                    if item.get("exitCode") is not None:
                        self.say(f"Command ended with exit code {item['exitCode']}.")
            elif complete:
                fallback = item.get("fallbackText")
                if fallback:
                    self.say(f"{kind}: {fallback}")
            return
        if method == "turn/completed":
            self.ui.end_stream()
            if params.get("error"):
                self.error(params["error"])
            elif params.get("terminal") not in (None, "completed"):
                self.say(f"Turn ended: {params['terminal']}.")
        elif method == "view/gap":
            self.say("Recovering missed events.", break_capture=False)
        elif method == "session/modelRouteUnserved":
            self.say("The session model is not served by the current provider.")
