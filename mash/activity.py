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
        self._codex_message_id = None
        # Tool call IDs of an ACP native question tool. Engine.policy shows the question.
        self.question_tools = set()
        self._anon_seq = 0
        self._open_anon = []
        self._last_output_key = None

    @staticmethod
    def _tool_id(key):
        if isinstance(key, tuple) and len(key) == 2 and key[1] == "action":
            key = key[0]
        if isinstance(key, bool) or key is None:
            return None
        if isinstance(key, int):
            return str(key)
        if isinstance(key, str) and key:
            return key
        return None

    @classmethod
    def _first_valid_id(cls, *candidates):
        for candidate in candidates:
            tid = cls._tool_id(candidate)
            if tid is not None:
                return tid
        return None

    @staticmethod
    def _tool_parts(name, details=None):
        detail = details if isinstance(details, dict) else {}
        target = next((detail[k] for k in ("command", "file_path", "path", "pattern", "query", "url") if detail.get(k)), "")
        if isinstance(target, list):
            target = " ".join(str(part) for part in target)
        name_str = str(name) if name else ""
        target_str = str(target) if target else ""
        text = f"{name_str}: {target_str}" if (name_str and target_str) else (name_str or target_str)
        return name_str, target_str, text

    @classmethod
    def _tool_text(cls, name, details=None):
        return cls._tool_parts(name, details)[2]

    def _next_anon_key(self, scope="anon"):
        self._anon_seq += 1
        return ("anon", scope, self._anon_seq)

    def _item_keys(self, tid, scope="anon", *, create=False, name=None, target="", signature=None, delta=False):
        if tid is not None:
            key = ("provider", tid)
            return key, key
        name_match = name or ""
        target_match = target or ""
        if create:
            key = self._next_anon_key(scope)
            entry = {
                "scope": scope,
                "name": name_match,
                "target": target_match,
                "sig": signature,
                "key": key,
                "ambiguous": False,
            }
            if name_match or target_match:
                for other in self._open_anon:
                    if (
                        other["scope"] == scope
                        and other["name"] == name_match
                        and other["target"] == target_match
                    ):
                        other["ambiguous"] = True
                        entry["ambiguous"] = True
            self._open_anon.append(entry)
            return key, key
        consistent = [
            entry for entry in self._open_anon
            if entry["scope"] == scope
            and (not name_match or entry["name"] == name_match)
            and (not target_match or entry["target"] == target_match)
        ]
        if len(consistent) == 1:
            entry = consistent[0]
            if not entry["ambiguous"]:
                return entry["key"], entry["key"]
            out_key = ("anon", scope, "unassigned") if delta else self._next_anon_key(scope)
            return entry["key"], out_key
        # When every consistent open call has the exact same known fields as the update
        # (including title-only calls with no target), retire one call slot while keeping
        # output in a fresh standalone buffer so ambiguous calls never corrupt each other.
        if (
            len(consistent) > 1
            and not delta
            and (name_match or target_match)
            and all(entry["name"] == name_match and entry["target"] == target_match for entry in consistent)
        ):
            for entry in consistent:
                entry["ambiguous"] = True
            return consistent[0]["key"], self._next_anon_key(scope)
        fresh = ("anon", scope, "unassigned") if delta else self._next_anon_key(scope)
        return fresh, fresh

    def say(self, text, *, break_capture=True, tool_id=None):
        kwargs = {}
        if not break_capture:
            kwargs["break_capture"] = False
        if tool_id is not None:
            kwargs["tool_id"] = tool_id
        self.ui.tool_line(self.role, text, **kwargs)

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

    def tool(self, key, name, details=None, *, tool_id=None):
        text = self._tool_text(name, details)
        tid = self._tool_id(tool_id)
        track = key if key is not None else ("anon", text)
        if track in self.tools:
            return track
        self.tools.add(track)
        self.say(text[:400], tool_id=tid)
        if len(text) > 400:
            self.fold_notice((track, "action"), tool_id=tid)
        return track

    def _finish_anon(self, key, track, tool_id, *, output_key=None):
        if self._tool_id(tool_id) is None:
            if track is not None:
                self.tools.discard(track)
                self.folded.discard((track, "action"))
            self.tool_output.pop(key, None)
            self.folded.discard(key)
            if output_key is not None and output_key != key:
                self.tool_output.pop(output_key, None)
                self.folded.discard(output_key)
            for idx, entry in enumerate(self._open_anon):
                if entry["key"] == key:
                    self._open_anon.pop(idx)
                    break
            if isinstance(key, tuple) and len(key) >= 2 and key[0] == "anon":
                scope = key[1]
                if not any(entry["scope"] == scope for entry in self._open_anon):
                    unassigned = ("anon", scope, "unassigned")
                    self.tool_output.pop(unassigned, None)
                    self.folded.discard(unassigned)

    def fold_notice(self, key, *, tool_id=None):
        if key in self.folded:
            return
        self.folded.add(key)
        self.say(f"Output folded. Full output: {self.record or 'the provider wire record'}",
                 tool_id=self._tool_id(tool_id))

    def output(self, key, text, delta=False, *, tool_id=None):
        original = text
        text = content_text(text)
        tid = self._tool_id(tool_id)
        if not text:
            if original:
                self.fold_notice(key, tool_id=tid)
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
            if tid is None and self._last_output_key is not None and self._last_output_key != key:
                self.ui.end_stream()
            if tid is not None:
                self.ui.stream((self.role, "Tool output"), text[:remaining], tool_id=tid)
            else:
                self.ui.stream((self.role, "Tool output"), text[:remaining])
            if not delta:
                self.ui.end_stream()
                self._last_output_key = None
            elif tid is None:
                self._last_output_key = key
        if len(text) > remaining:
            self.fold_notice(key, tool_id=tid)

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
        elif self.provider in {"grok", "antigravity", "opencode"}:
            self.acp(msg)
        elif self.provider == "muse":
            self.muse(msg)
        elif self.provider == "test" and isinstance(msg.get("activity"), str):
            self.say(msg["activity"])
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
                self.tools = {t for t in self.tools if not (isinstance(t, tuple) and t and t[0] == "anon")}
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
                    tid = self._first_valid_id(block.get("id"))
                    tkey = ("provider", tid) if tid is not None else None
                    self.tool(tkey, block.get("name", "Tool"), details, tool_id=tid)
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
                    tid = self._first_valid_id(block.get("id"))
                    tkey = ("provider", tid) if tid is not None else None
                    self.tool(tkey, block.get("name", "Tool"), block.get("input"), tool_id=tid)
        elif kind == "user":
            for block in (msg.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    if block.get("is_error"):
                        self.say("Tool failed.")
                    tid = self._first_valid_id(block.get("tool_use_id"))
                    okey = ("provider", tid) if tid is not None else self._next_anon_key("claude")
                    self.output(okey, block.get("content"), tool_id=tid)
        elif kind == "result":
            if msg.get("is_error"):
                for error in msg.get("errors") or [msg.get("result") or "Provider turn failed."]:
                    self.error(error)
            else:
                self.prose(msg.get("result"), key="final", dedup_all=True)
        elif kind == "system" and msg.get("subtype") == "compact_boundary":
            self.say("Context was compacted.")
        elif kind == "system" and msg.get("subtype") == "status":
            status = msg.get("status")
            if status != "requesting":
                self.say(status or "Provider is working.")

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
        tid = self._first_valid_id(params.get("itemId"))
        prose_key = ("provider", tid) if tid is not None else ("anon", "message")
        if method == "item/agentMessage/delta":
            # Codex can start a new message after a steer without sending
            # item/completed for the previous message.
            if tid is not None:
                if self._codex_message_id is not None and tid != self._codex_message_id:
                    self.ui.end_stream()
                self._codex_message_id = tid
            self.prose(params.get("delta"), key=prose_key, delta=True)
        elif "reasoning" in method.lower() and method.endswith(("Delta", "/delta")):
            self.prose(params.get("delta"), kind="Reasoning", key=prose_key, delta=True)
        elif method == "item/commandExecution/outputDelta":
            _, okey = self._item_keys(tid, "codex", delta=True)
            self.output(okey, params.get("delta"), delta=True, tool_id=tid)
        elif method in {"item/started", "item/completed"}:
            item = params.get("item") or {}
            tid = self._first_valid_id(item.get("id"), params.get("itemId"))
            prose_key = ("provider", tid) if tid is not None else ("anon", "message")
            kind = item.get("type")
            complete = method == "item/completed"
            if kind == "agentMessage":
                if not item.get("questions") and complete:
                    self.prose(item.get("text"), key=prose_key)
            elif kind == "reasoning" and complete:
                summary = content_text(item.get("summary"))
                body = content_text(item.get("content"))
                self.prose(summary, kind="Reasoning", key=prose_key)
                if body and body != summary:
                    self.prose(body, kind="Reasoning", key=(prose_key, "content"))
            elif kind == "commandExecution":
                tname, ttarget, sig = self._tool_parts("Running", item)
                tkey, okey = self._item_keys(tid, "codex", create=not complete, name=tname, target=ttarget,
                                             signature=sig if ttarget else None)
                track = self.tool(tkey, "Running", item, tool_id=tid)
                if complete:
                    self.output(okey, item.get("aggregatedOutput"), tool_id=tid)
                    self._finish_anon(tkey, track, tid, output_key=okey)
                    code = item.get("exitCode")
                    if code is not None:
                        self.say(f"Command ended with exit code {code}.")
            elif kind == "fileChange":
                changes = item.get("changes") or []
                paths = ", ".join(str(c.get("path", "")) for c in changes if isinstance(c, dict))
                tname, ttarget, sig = self._tool_parts("File changes", {"path": paths})
                tkey, okey = self._item_keys(tid, "codex", create=not complete, name=tname, target=ttarget,
                                             signature=sig if ttarget else None)
                track = self.tool(tkey, "File changes", {"path": paths}, tool_id=tid)
                if complete:
                    self._finish_anon(tkey, track, tid, output_key=okey)
                    self.say(f"File change: {item.get('status', 'ended')}.")
            elif kind in {"mcpToolCall", "dynamicToolCall", "toolCall", "webSearch", "imageGeneration", "collabAgentToolCall"}:
                raw_name = item.get("tool") or item.get("name") or kind
                tdetails = item.get("arguments") or item
                tname, ttarget, sig = self._tool_parts(raw_name, tdetails)
                tkey, okey = self._item_keys(tid, "codex", create=not complete, name=tname, target=ttarget, signature=sig)
                track = self.tool(tkey, raw_name, tdetails, tool_id=tid)
                if complete:
                    if item.get("error"):
                        self.error(item["error"])
                    self.output(okey, item.get("result") or item.get("output"), tool_id=tid)
                    self._finish_anon(tkey, track, tid, output_key=okey)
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
            tid = self._first_valid_id(update.get("toolCallId"))
            if self.provider == "antigravity" and update.get("name") == "ask_question":
                return
            if self.provider == "opencode":
                # OpenCode names the tool only in the first tool_call event.
                if kind == "tool_call" and update.get("name") == "question" and tid is not None:
                    self.question_tools.add(tid)
                if tid in self.question_tools:
                    return
            raw_name = update.get("title") or update.get("kind")
            raw_input = update.get("rawInput")
            if kind == "tool_call":
                tname, ttarget, sig = self._tool_parts(raw_name or "Tool", raw_input)
                tkey, okey = self._item_keys(tid, "acp", create=True, name=tname, target=ttarget, signature=sig)
                track = self.tool(tkey, raw_name or "Tool", raw_input, tool_id=tid)
            else:
                tname, ttarget, sig = self._tool_parts(raw_name, raw_input)
                tkey, okey = self._item_keys(tid, "acp", create=False, name=tname or None, target=ttarget,
                                             signature=sig if (tname or ttarget) else None)
                track = None
            if update.get("status") == "failed":
                self.say("Tool failed.")
            self.output(okey, update.get("content") or update.get("rawOutput"), tool_id=tid)
            if tid is None and update.get("status") in {"completed", "failed", "cancelled"}:
                self._finish_anon(tkey, track or tkey, None, output_key=okey)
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
            tid = self._first_valid_id(params.get("itemId"))
            prose_key = ("provider", tid) if tid is not None else ("anon", "message")
            field = params.get("field", "text")
            if field == "text":
                self.prose(params.get("delta"), key=prose_key, delta=True)
            elif field == "output":
                _, okey = self._item_keys(tid, "muse", delta=True)
                self.output(okey, params.get("delta"), delta=True, tool_id=tid)
            elif field.startswith("summary"):
                self.prose(params.get("delta"), kind="Reasoning", key=prose_key, delta=True)
            return
        if method in {"item/started", "item/updated", "item/completed"}:
            item = params.get("item") or {}
            if not isinstance(item, dict):
                return
            tid = self._first_valid_id(item.get("itemId"), item.get("id"), params.get("itemId"))
            prose_key = ("provider", tid) if tid is not None else ("anon", "message")
            kind = item.get("kind")
            complete = method == "item/completed"
            if kind == "agentMessage":
                if complete:
                    self.prose(item.get("text"), key=prose_key)
            elif kind == "reasoning":
                if complete:
                    summary = "\n".join(str(part) for part in item.get("summary") or [])
                    body = item.get("text") or ""
                    self.prose(summary, kind="Reasoning", key=prose_key)
                    if body and body != summary:
                        self.prose(body, kind="Reasoning", key=(prose_key, "content"))
            elif kind in {"toolCall", "userShell", "subagent"}:
                raw_name = item.get("tool") or kind
                tdetails = {"command": item.get("commandText"), "path": item.get("args")}
                tname, ttarget, sig = self._tool_parts(raw_name, tdetails)
                tkey, okey = self._item_keys(tid, "muse", create=(method == "item/started"),
                                             name=tname, target=ttarget, signature=sig)
                track = None
                if method == "item/started" or (complete and tkey not in self.tools):
                    track = self.tool(tkey, raw_name, tdetails, tool_id=tid)
                if complete:
                    if item.get("status") in {"failed", "cancelled"}:
                        self.say("Tool failed.")
                    if item.get("failureReason"):
                        self.error(item["failureReason"])
                    self.output(okey, item.get("visibleOutput"), tool_id=tid)
                    self._finish_anon(tkey, track or tkey, tid, output_key=okey)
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
