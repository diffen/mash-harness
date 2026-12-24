"""Offline provider used by harness tests and local demonstrations.

For demonstrations and GUI tests, MASH_TEST_SCRIPT can name a JSON file with
one list of turn actions for each role, for example
{"implementer": [{"permission": true, "sleep": 2}], "reviewer": []}.
"""
import json
import os
import time
import uuid
from pathlib import Path
from .hosts import SessionUnavailableError
from .protocol import Req, QUESTION, PERMISSION, TurnResult, COMPLETED


class TestHost:
    provider = "test"
    steering = None

    def __init__(self, scene, trace=None, model=None, role="implementer", script=None, effort=None):
        self.scene, self.role, self.model = scene, role, model
        self.effort = effort
        if script is None and os.environ.get("MASH_TEST_SCRIPT"):
            with open(os.environ["MASH_TEST_SCRIPT"], encoding="utf-8") as f:
                script = json.load(f).get(role, [])
        self.script = list(script or [])
        self.session_id = None
        self.alive = False
        self.prompts = []
        self.on_event = lambda *a: None
        self._turn_kind = None
        self._assigned_log_path = None
        self._confirm_cancel = True
        self.turn_accepted = False

    def set_turn(self, kind, assigned_log_path=None):
        if kind not in {"chat", "task"}:
            raise ValueError(f"Unknown test turn kind: {kind}")
        self._turn_kind = kind
        self._assigned_log_path = None if kind == "chat" else assigned_log_path

    def start(self, resume=None):
        if resume == "unavailable":
            raise SessionUnavailableError("Test session is not available.")
        self.session_id = resume or str(uuid.uuid4())
        self.alive = True
        return {"session_id": self.session_id}

    def run_turn(self, prompt, policy, *, turn_kind=None, assigned_log_path=None, **kwargs):
        kind = self._turn_kind if turn_kind is None else turn_kind
        log_path = self._assigned_log_path if assigned_log_path is None else assigned_log_path
        self._turn_kind = None
        self._assigned_log_path = None
        self.prompts.append(prompt)
        action = self.script.pop(0) if self.script else {}
        self.resolved_model = action.get("resolved_model")
        self.resolved_effort = action.get("resolved_effort")
        self._confirm_cancel = action.get("confirm_cancel", True)
        self.turn_accepted = bool(action.get(
            "turn_accepted",
            action.get("status", COMPLETED) not in {"failed", "session_unavailable", "session_mismatch"},
        ))
        enabled = kind in ("chat", "task") and self.turn_accepted and action.get("supports_steer", True)
        steering = self.steering if enabled else None
        received = []
        if steering:
            steering.ready()
        if action.get("interrupt"):
            raise KeyboardInterrupt
        for q in action.get("questions", []):
            policy(Req(1, QUESTION, "question", "test/question", questions=q))
        if action.get("permission"):
            policy(Req(2, PERMISSION, "permission", "test/write", choices=["allow", "deny"]))
        if action.get("activity"):
            self.on_event("stdout", json.dumps({"activity": action["activity"]}))
        if action.get("sleep"):
            self.on_event("stdout", "Offline test agent is working.")
            until = time.monotonic() + float(action["sleep"])
            observed = 0
            tick = kwargs.get("on_tick") if self.role.startswith("Agent") else None
            while (steering or tick) and time.monotonic() < until:
                if tick:
                    tick(time.monotonic() - until + float(action["sleep"]), None)
                if not steering:
                    time.sleep(.02)
                    continue
                behavior = action.get("steer_behavior", "apply")
                if behavior == "late":
                    steering.accept()
                    observed = len(steering.pending)
                else:
                    text = steering.next_input()
                    if text is not None:
                        observed += len(steering.in_flight)
                        if behavior == "reject":
                            steering.resolve("not_sent", "The test agent refused the message.")
                        elif behavior == "apply":
                            received.append(text)
                            steering.resolve("applied")
                if action.get("wait_for_steers") and observed >= action["wait_for_steers"]:
                    break
                time.sleep(0.02)
            if not steering and not tick:
                time.sleep(float(action["sleep"]))
        if kind is None or kind == "chat":
            # A chat turn has no log destination. The test agent replies with text.
            reply = action.get("reply", "Offline test reply.")
            if received:
                reply = action.get("steered_reply", "\n\n".join(received))
            if action.get("progress"):
                self.on_event("stdout", json.dumps({"agent": action["progress"]}))
            if reply:
                self.on_event("stdout", json.dumps({"agent": reply}))
            return TurnResult(status=action.get("status", COMPLETED), session_id=self.session_id)
        if kind != "task":
            raise ValueError(f"Unknown test turn kind: {kind}")
        if not log_path:
            raise ValueError("A task turn requires an assigned log path.")
        path = Path(log_path)
        body = action.get("log", "Blockers: No\n\nNo blocking issue found.\n" if self.role == "reviewer" else "## Explanations\n\nOffline test completed.\n")
        if body is not None:
            path.write_text(body, encoding="utf-8")
        self.on_event("stdout", "Offline test turn ended.")
        return TurnResult(status=action.get("status", COMPLETED), session_id=self.session_id)

    def cancel_turn(self):
        pass

    def confirm_cancel(self, timeout=0):
        return bool(self.alive and self._confirm_cancel)

    def stop(self):
        self.alive = False
