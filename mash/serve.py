"""JSON-RPC backend for the desktop GUI.

The GUI starts `mash serve` and sends JSON-RPC 2.0 requests, one per line, on
stdin. Mash writes responses and notifications, one per line, on stdout. Each
open conversation runs in its own worker process (see gui_worker.py).
See PROTOCOL.md for the methods and events.
"""
import contextlib
import fcntl
import itertools
import json
import os
import queue
import subprocess
import sys
import threading
import traceback
import uuid
from pathlib import Path

from . import __version__
from .config import config_path, positive, probe, read_config, save_defaults, settings
from .attachments import AttachmentError, discard_copies, stage_attachments
from .file_search import find_files
from .speech import (
    SpeechError,
    merge_speech_preferences,
    public_speech_preferences,
    start_speech_stream,
    transcribe_audio,
)
from .task_search import ALL_SOURCES, DEFAULT_LIMIT, DEFAULT_SOURCES, MAX_LIMIT, search_project_tasks
from .state import Conversation, atomic_write, read_name, list_conversations, valid_steer_id
from .gui_worker import JOURNAL, STEER_PROVIDERS, chat_run, gui_providers, read_gui_settings, summary
from .output import Output, run_and_exit
from .ui import safe_text
from .usage import provider_usage

PROTOCOL_VERSION = 12
# Commands of a chat (a conversation without a reviewer). See PROTOCOL.md 4.2.2.
CHAT_COMMANDS = {"message", "add_reviewer", "reinstate_review", "set_role", "reset_session", "yolo"}


class RpcError(Exception):
    pass


def projects_path():
    return config_path().parent / "gui.json"


def preferences_path():
    """GUI preferences. The CLI does not read this file.

    The file is separate from gui.json, so that an older `mash serve` that
    rewrites gui.json cannot remove the preferences.
    """
    return config_path().parent / "gui-preferences.json"


def package_root():
    """Return the sys.path entry that contains the mash package (a directory or a zip file)."""
    return str(Path(__file__).resolve().parent.parent)


class WorkerProxy:
    def __init__(self, server, workspace, conversation=None, debug=False, completed=False):
        self.server = server
        self.workspace = workspace
        self.conversation_id = conversation
        self.debug = debug
        # The status fields change in the reader thread and are read by request
        # threads. `lock` keeps them and their version consistent.
        self.lock = threading.Lock()
        self.busy = False
        self.alive = True
        self.closing = False
        self.pending_request = None
        self.claimed_request = None
        self.command_token = None
        self.version = server.next_version()
        # Commands that were sent and that the worker has not completed.
        self.outstanding = set()
        self.steer_target = None
        self.supports_steer = False
        self.interrupted = 0
        self.steer_waiters = {}
        self.next_command = 0
        self.state = None
        self.created = threading.Event()
        self.finished = threading.Event()
        # Set after the worker process stopped and the server removed it.
        self.stopped = threading.Event()
        # A worker exits by itself after a command leaves its conversation
        # complete. A worker for `reopen` waits for its first command.
        self.exits_when_complete = not completed
        self.errors = []
        self.held = []
        self.panel_waiters = {}
        self.panel_activity = {}
        self.send_lock = threading.Lock()
        # -P: do not put the current directory on sys.path. The worker must run
        # the mash package of this server, not code from the project folder.
        args = [sys.executable, "-P", "-m", "mash", "worker", "--workspace", workspace,
                "--state-dir", str(server.state_dir)]
        if conversation:
            args += ["--conversation", conversation]
        if completed:
            args.append("--completed")
        if debug:
            args.append("--debug")
        env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [package_root(), os.environ.get("PYTHONPATH")]))}
        # Start from the state directory, not from the project folder. Each
        # provider gets the project folder as an explicit working directory.
        server.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, encoding="utf-8", errors="replace", bufsize=1,
                                     start_new_session=True, env=env, cwd=str(server.state_dir))
        server.log(f"Worker {self.proc.pid} started for {conversation or 'a new conversation'}.")
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def send(self, msg):
        with self.send_lock:
            if not self.alive:
                raise RpcError("The conversation worker is not running.")
            try:
                self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
            except (BrokenPipeError, OSError) as exc:
                raise RpcError("The conversation worker is not running.") from exc

    def command(self, name, params=None):
        """Send one command. Refuse it while an earlier command waits or runs.

        The worker runs commands one after another. Without this check, a second
        command could wait in the worker queue and start after a stop.
        """
        with self.lock:
            if self.closing:
                raise RpcError("The conversation worker is stopping. Try again after it stops.")
            if self.outstanding:
                raise RpcError("Wait for the current turn to end, or stop it.")
            self.next_command += 1
            self.command_token = uuid.uuid4().hex
            command_id = self.next_command
            self.outstanding.add(command_id)
            # The command token and availability change before the worker
            # can acknowledge the command, including a command stopped in queue.
            self.version = self.server.next_version()
        try:
            self.send({"type": "command", "id": command_id, "name": name, "params": params or {}})
        except RpcError:
            with self.lock:
                self.outstanding.discard(command_id)
                self.version = self.server.next_version()
            raise

    def send_steer(self, target, steer_id, text):
        result = queue.Queue()
        with self.lock:
            if (self.closing or not self.alive or not self.busy or self.steer_target != target
                    or self.next_command not in self.outstanding or self.next_command <= self.interrupted):
                return None
            if steer_id in self.steer_waiters:
                raise RpcError("This message is already pending.")
            self.steer_waiters[steer_id] = result
            command = self.next_command
        try:
            # Never wait under the status lock. Answer and interrupt use the
            # same pipe and must work while the provider waits for the user.
            self.send(dict(type="steer", command=command, target=target, steer_id=steer_id, text=text))
            return result
        except BaseException:
            with self.lock:
                self.steer_waiters.pop(steer_id, None)
            raise

    def _settle_steers(self, value, steer_id=None):
        with self.lock:
            for key in [steer_id] if steer_id else list(self.steer_waiters):
                waiter = self.steer_waiters.pop(key, None)
                if waiter:
                    waiter.put(value)

    def interrupt(self, expected=None):
        """Stop each command that this proxy sent, as Ctrl-C does.

        The worker does not start a command that still waits, and sends
        SIGINT to itself for a command that runs. This also stops a command
        that the worker has not reported as busy.
        """
        with self.lock:
            if expected is not None and expected != self.command_token:
                raise RpcError("The command changed.")
            upto = self.next_command
            self.interrupted = upto
            notify = self.busy
            if notify:
                self.steer_target = None
                self.supports_steer = False
                self.version = self.server.next_version()
        if notify:
            self._status()
        if not self.alive:
            return
        try:
            self.send({"type": "interrupt", "upto": upto})
        except RpcError:
            pass

    def close(self):
        """Refuse new commands now, stop the active command, and stop the worker in the background."""
        with self.lock:
            self.closing = True
        self.interrupt()
        threading.Thread(target=self.shutdown, daemon=True).start()

    def snapshot(self):
        with self.lock:
            # A new worker opens the saved conversation before its first
            # numbered command. Finishing that open does not free the worker.
            busy = self.alive and (self.next_command == 0 or bool(self.outstanding) or self.busy)
            return {"command_token": self.command_token, "alive": self.alive, "busy": busy, "pending_request": self.pending_request,
                    **({"panel_activity": self.panel_activity} if self.panel_activity else {}),
                    "supports_steer": self.supports_steer, "steer_target": self.steer_target,
                    "can_steer": bool(self.steer_target and self.busy and not self.pending_request),
                    "version": self.version}

    def _update(self, **fields):
        """Change status fields and give the new status a larger version."""
        with self.lock:
            for key, value in fields.items():
                setattr(self, key, value)
            self.version = self.server.next_version()

    def _forward(self, event):
        if self.conversation_id is None:
            self.held.append(event)
        else:
            self.server.notify("event", {"conversation": self.conversation_id, "event": event})

    def _status(self):
        if self.conversation_id is not None:
            self.server.notify("worker", {"conversation": self.conversation_id, **self.snapshot()})

    def _read(self):
        for line in self.proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "panel_result":
                with self.lock:
                    waiter = self.panel_waiters.get(msg["operation"])
                    if waiter:
                        waiter.put(msg)
            elif kind == "panel_activity":
                self._update(panel_activity={**self.panel_activity, msg["attempt"]: msg["text"]})
                self._status()
            elif kind == "steering":
                with self.lock:
                    if msg["command"] not in self.outstanding or msg["command"] <= self.interrupted:
                        continue
                    self.steer_target = msg["target"]
                    self.supports_steer = msg["supported"]
                    self.version = self.server.next_version()
                self._status()
            elif kind == "steer_refused":
                self._settle_steers(msg.get("reason", "turn_ended"), msg["steer_id"])
            elif kind == "event":
                event = msg.get("event") or {}
                if event.get("type") == "steer":
                    self._settle_steers(True, event["steer_id"])
                if event.get("type") == "request":
                    self._update(pending_request=event)
                elif event.get("type") == "request_closed":
                    self._update(pending_request=None)
                elif event.get("type") == "error":
                    self.errors.append(event.get("text", ""))
                self._forward(event)
                if event.get("type") in {"request", "request_closed"}:
                    self._status()
            elif kind == "created":
                self.conversation_id = msg["id"]
                self.server.register(self)
                for event in self.held:
                    self._forward(event)
                self.held = []
                self.created.set()
                self._status()
            elif kind == "state":
                self.state = msg.get("conversation")
                if self.panel_activity:
                    turns = self.state.get("panel", {}).get("turns", [])
                    live = {t["attempt"] for t in turns if t["state"] in ("working", "waiting", "queued")}
                    if self.panel_activity.keys() - live:
                        self._update(panel_activity={k: v for k, v in self.panel_activity.items() if k in live})
                        self._status()
                if self.conversation_id:
                    self.server.notify("conversation", self.state)
            elif kind == "busy":
                busy = bool(msg.get("value"))
                if busy:
                    self._update(busy=True)
                else:
                    # No request can wait after the command ends.
                    self._update(busy=False, pending_request=None, steer_target=None, supports_steer=False)
                if not busy:
                    self.finished.set()
                self._status()
            elif kind == "done":
                with self.lock:
                    self.outstanding.discard(msg.get("id"))
                    self.exits_when_complete = True
                    # A cancelled command can finish without a busy event.
                    self.version = self.server.next_version()
                self._settle_steers(None)
        self._update(alive=False, busy=False, pending_request=None, steer_target=None, supports_steer=False)
        self._settle_steers(None)
        with self.lock:
            self.outstanding.clear()
            for waiter in self.panel_waiters.values():
                waiter.put(dict(error="The worker stopped. Check saved panel state before retrying."))
        code = self.proc.wait()
        how = "normally" if code == 0 else f"with signal {-code}" if code < 0 else f"with exit code {code}"
        self.server.log(f"Worker {self.proc.pid} ({self.conversation_id or 'no conversation'}) stopped {how}.")
        self.finished.set()
        self.server.unregister(self)
        self.stopped.set()
        self._status()

    def _read_stderr(self):
        for line in self.proc.stderr:
            self.server.log(f"worker {self.conversation_id or self.proc.pid}: {line.rstrip()}")

    def shutdown(self, timeout=15):
        with self.lock:
            self.closing = True
        try:
            self.send({"type": "command", "name": "shutdown"})
            self.proc.stdin.close()
        except (RpcError, OSError):
            pass
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()


class Server:
    def __init__(self, state_dir, stdin=None, stdout=None):
        self.state_dir = Path(state_dir).expanduser().resolve()
        self.stdin = stdin or sys.stdin
        self.output = Output(stdout or sys.stdout)
        from .phone import Phone
        self.phone = Phone(self)
        self.phone_used = False
        self.actions = threading.RLock()
        self.workers = {}
        self.workers_lock = threading.Lock()
        self.versions = itertools.count(1)
        self.versions_lock = threading.Lock()
        # Methods run on separate threads. See projects_locked().
        self.projects_lock = threading.Lock()
        self.speech_streams = {}
        self.speech_streams_lock = threading.Lock()

    @contextlib.contextmanager
    def projects_locked(self):
        """Serialize reads and changes of gui.json in this process and in other processes.

        Other `mash serve` processes, for example with another state directory,
        use the same gui.json. atomic_write() replaces gui.json, so the file lock
        is on a separate lock file. Do not nest this context.
        """
        with self.projects_lock:
            path = projects_path().with_name("gui.json.lock")
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                yield
            finally:
                # Closing the descriptor releases the file lock.
                os.close(fd)

    def next_version(self):
        """Return a number that is larger than all earlier worker status versions."""
        with self.versions_lock:
            return next(self.versions)

    # Output

    def write(self, msg):
        self.output.write({"jsonrpc": "2.0", **msg})

    def notify(self, method, params):
        self.write({"method": method, "params": params})

    def log(self, text):
        print(safe_text(text), file=sys.stderr, flush=True)

    # Workers

    def register(self, worker):
        with self.workers_lock:
            self.workers[worker.conversation_id] = worker

    def unregister(self, worker):
        with self.workers_lock:
            if self.workers.get(worker.conversation_id) is worker:
                del self.workers[worker.conversation_id]

    def worker(self, conversation_id, start=True, completed=False):
        # Find and start the worker in one critical section. Two requests at
        # the same time must not start two workers for one conversation.
        # `completed` starts a worker for a completed conversation, for `reopen`.
        with self.workers_lock:
            worker = self.workers.get(conversation_id)
            if worker and worker.alive:
                if start and worker.closing:
                    raise RpcError("The conversation worker is stopping. Try again after it stops.")
                return worker
            if not start:
                return None
            c = self.load(conversation_id)
            if completed and c.data["status"] != "completed":
                raise RpcError("Only a completed conversation can continue." if not c.incomplete
                               else "This conversation is not complete. Run a role to continue it.")
            if not completed and not c.incomplete:
                raise RpcError("This conversation is complete. Continue it, or start a new conversation.")
            debug = bool(read_gui_settings(c.directory).get("debug"))
            worker = WorkerProxy(self, c.data["workspace"], conversation_id, debug=debug, completed=completed)
            self.workers[conversation_id] = worker
            return worker

    def load(self, conversation_id):
        if not isinstance(conversation_id, str) or not conversation_id or "/" in conversation_id or conversation_id.startswith("."):
            raise RpcError("Invalid conversation identifier.")
        directory = self.state_dir / conversation_id
        if directory.parent != self.state_dir or directory.is_symlink() or not directory.is_dir():
            raise RpcError("The conversation does not exist.")
        return Conversation.load(directory)

    # Projects

    def read_projects(self):
        path = projects_path()
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            projects = data.get("projects", []) if isinstance(data, dict) else []
            return [p for p in projects if isinstance(p, dict) and isinstance(p.get("path"), str)]
        # First start: list the workspaces that already have conversations.
        seen = []
        for c in list_conversations(self.state_dir):
            if c.data["workspace"] not in seen and Path(c.data["workspace"]).is_dir():
                seen.append(c.data["workspace"])
        projects = [{"path": p} for p in seen]
        self.write_projects(projects)
        return projects

    def write_projects(self, projects):
        path = projects_path()
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        atomic_write(path, (json.dumps({"projects": projects}, indent=2) + "\n").encode())

    # Methods

    def m_hello(self, params):
        return {"protocol": PROTOCOL_VERSION, "version": __version__, "state_dir": str(self.state_dir),
                "config_path": str(config_path()), "providers": list(gui_providers()), "home": str(Path.home()),
                "features": {"chat": True, "task_chat": True, "attachments": True, "pinned_projects": True, "speech": True, "speech_stream": True, "chat_steer": True, "task_steer": True, "phone_projects": True, "conversation_names": True}}

    def read_preferences(self):
        """Return the GUI preferences. A missing or damaged file gives the defaults."""
        path = preferences_path()
        try:
            data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        except (OSError, ValueError) as exc:
            self.log(f"Cannot read {path}: {exc}. Mash uses the default preferences.")
            data = {}
        return data if isinstance(data, dict) else {}

    FILE_LINK_HANDLERS = ("finder", "copy", "vscode", "cursor", "zed", "windsurf", "sublime")
    TASK_OUTPUT_MODES = ("focused", "compact", "verbose")

    @staticmethod
    def default_choice(choice, role):
        if not isinstance(choice, dict) or choice.get("provider") not in gui_providers():
            raise RpcError(f"Select a provider for the {role}.")
        for key in ("model", "effort"):
            if choice.get(key) is not None and not isinstance(choice.get(key), str):
                raise RpcError(f"Invalid {role} {key}.")
        return {key: choice.get(key) or None for key in ("provider", "model", "effort")}

    def m_defaults_get(self, params):
        from .cli import parser
        d = settings(parser().parse_args(["--state-dir", str(self.state_dir)]), read_config())
        preferences = self.read_preferences()
        # The GUI review limit is a GUI preference. Without it, the app uses
        # the limit of the configuration file, as the terminal command does.
        limit = preferences.get("max_reviews")
        if type(limit) is not int or limit <= 0:
            limit = d["max_reviews"]
        # Configuration cannot turn yolo on (FR-6.15). The GUI preference only
        # sets the first value in the new conversation form.
        yolo = preferences.get("yolo") is True
        # Earlier versions used one agent and permission setting for both modes.
        default_mode = preferences.get("default_mode")
        if default_mode not in ("chat", "task", "brainstorm"):
            default_mode = "chat" if d["roles"]["reviewer"] is None else "task"
        try:
            chat_agent = self.default_choice(preferences.get("chat_agent"), "chat agent")
        except RpcError:
            chat_agent = d["roles"]["implementer"]
        chat_yolo = preferences.get("chat_yolo", yolo) is True
        chime = preferences.get("completion_chime")
        if not isinstance(chime, bool):
            chime = True
        input_chime = preferences.get("input_chime")
        if not isinstance(input_chime, bool):
            input_chime = True
        file_link_handler = preferences.get("file_link_handler")
        if not isinstance(file_link_handler, str) or file_link_handler not in self.FILE_LINK_HANDLERS:
            file_link_handler = "finder"
        task_output_mode = preferences.get("task_output_mode")
        if not isinstance(task_output_mode, str) or task_output_mode not in self.TASK_OUTPUT_MODES:
            task_output_mode = "focused"
        raw_sources = preferences.get("search_sources")
        if isinstance(raw_sources, list) and raw_sources and all(isinstance(s, str) and s in ALL_SOURCES for s in raw_sources):
            search_sources = [s for s in ALL_SOURCES if s in raw_sources]
        else:
            search_sources = list(DEFAULT_SOURCES)
        search_include_hidden = preferences.get("search_include_hidden")
        if not isinstance(search_include_hidden, bool):
            search_include_hidden = True
        speech = public_speech_preferences(preferences.get("speech"))
        panel = {}
        if "brainstorm" in preferences:
            from .brainstorm import check_config
            try:
                choices = check_config(preferences["brainstorm"])
                for role, choice in choices.items():
                    self.default_choice(choice,role)
                panel["brainstorm"] = dict(preferences["brainstorm"], members=list(choices.values()))
            except (ValueError, RpcError):
                self.log("Invalid Brainstorm defaults. Select the agents again.")
        if type(preferences.get("brainstorm_yolo")) is bool:
            panel["brainstorm_yolo"] = preferences["brainstorm_yolo"]
        return {"roles": d["roles"], "max_reviews": limit, "yolo": yolo, "completion_chime": chime,
                "default_mode": default_mode, "chat_agent": chat_agent, "chat_yolo": chat_yolo,
                **panel,
                "input_chime": input_chime, "file_link_handler": file_link_handler,
                "task_output_mode": task_output_mode,
                "search_sources": search_sources, "search_include_hidden": search_include_hidden,
                "speech": speech}

    def m_defaults_save(self, params):
        roles = None
        if "roles" in params:
            given = params.get("roles")
            given = given if isinstance(given, dict) else {}
            roles = {}
            for role in ("implementer", "reviewer"):
                choice = given.get(role)
                if role == "reviewer" and role in given and choice is None:
                    # The terminal can still have no default reviewer.
                    roles[role] = None
                    continue
                roles[role] = self.default_choice(choice, role)
        preferences = {}
        if "brainstorm" in params:
            from .brainstorm import check_config
            choices = check_config(params["brainstorm"])
            for role, choice in choices.items():
                self.default_choice(choice, role)
            preferences["brainstorm"] = dict(params["brainstorm"], members=list(choices.values()))
        if "brainstorm_yolo" in params:
            if type(params["brainstorm_yolo"]) is not bool:
                raise RpcError("Invalid Brainstorm YOLO setting.")
            preferences["brainstorm_yolo"] = params["brainstorm_yolo"]
        if "default_mode" in params:
            if params["default_mode"] not in ("chat", "task", "brainstorm"):
                raise RpcError("Select a conversation mode.")
            preferences["default_mode"] = params["default_mode"]
        if "chat_agent" in params:
            preferences["chat_agent"] = self.default_choice(params["chat_agent"], "chat agent")
        if "chat_yolo" in params:
            if not isinstance(params["chat_yolo"], bool):
                raise RpcError("The chat YOLO value must be true or false.")
            preferences["chat_yolo"] = params["chat_yolo"]
        if "max_reviews" in params:
            limit = params["max_reviews"]
            if type(limit) is not int or limit <= 0:
                raise RpcError("The review limit must be a positive integer.")
            preferences["max_reviews"] = limit
        if "yolo" in params:
            if not isinstance(params["yolo"], bool):
                raise RpcError("The YOLO value must be true or false.")
            preferences["yolo"] = params["yolo"]
        if "completion_chime" in params:
            if not isinstance(params["completion_chime"], bool):
                raise RpcError("The completion chime value must be true or false.")
            preferences["completion_chime"] = params["completion_chime"]
        if "input_chime" in params:
            if not isinstance(params["input_chime"], bool):
                raise RpcError("The input chime value must be true or false.")
            preferences["input_chime"] = params["input_chime"]
        if "file_link_handler" in params:
            handler = params["file_link_handler"]
            if not isinstance(handler, str) or handler not in self.FILE_LINK_HANDLERS:
                allowed = ", ".join(self.FILE_LINK_HANDLERS)
                raise RpcError(f"The file link handler must be one of: {allowed}.")
            preferences["file_link_handler"] = handler
        if "task_output_mode" in params:
            mode = params["task_output_mode"]
            if not isinstance(mode, str) or mode not in self.TASK_OUTPUT_MODES:
                allowed = ", ".join(self.TASK_OUTPUT_MODES)
                raise RpcError(f"The task output mode must be one of: {allowed}.")
            preferences["task_output_mode"] = mode
        if "search_sources" in params:
            raw_sources = params["search_sources"]
            if not isinstance(raw_sources, list) or not all(isinstance(s, str) for s in raw_sources):
                raise RpcError("The search sources must be a list of source names.")
            unknown = [s for s in raw_sources if s not in ALL_SOURCES]
            if unknown:
                raise RpcError(f"Unknown search source: {unknown[0]}.")
            canonical = [s for s in ALL_SOURCES if s in raw_sources]
            if not canonical:
                raise RpcError("Select at least one default search source.")
            preferences["search_sources"] = canonical
        if "search_include_hidden" in params:
            if not isinstance(params["search_include_hidden"], bool):
                raise RpcError("The search include hidden value must be true or false.")
            preferences["search_include_hidden"] = params["search_include_hidden"]
        speech_patch = None
        if "speech" in params:
            speech_patch = params["speech"]
            try:
                merge_speech_preferences(self.read_preferences().get("speech"), speech_patch)
            except SpeechError as exc:
                raise RpcError(str(exc)) from None
        if roles is None and not preferences and speech_patch is None:
            raise RpcError(
                "Give roles, default_mode, chat_agent, chat_yolo, max_reviews, yolo, completion_chime, input_chime, file_link_handler, "
                "task_output_mode, search_sources, search_include_hidden, or speech."
            )
        # All values are valid before the first write. The two files cannot
        # change in one atomic operation, so write the configuration first.
        if roles is not None:
            save_defaults(roles)
        if preferences or speech_patch is not None:
            with self.projects_locked():
                saved = self.read_preferences()
                # Before the split, Chat inherited the Task value. Keep the
                # previous Chat default when a client saves only Task YOLO.
                if "yolo" in preferences and "chat_yolo" not in preferences:
                    saved.setdefault("chat_yolo", saved.get("yolo") is True)
                saved.update(preferences)
                if speech_patch is not None:
                    try:
                        saved["speech"] = merge_speech_preferences(saved.get("speech"), speech_patch)
                    except SpeechError as exc:
                        raise RpcError(str(exc)) from None
                path = preferences_path()
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                atomic_write(path, (json.dumps(saved, indent=2) + "\n").encode())
        return {"path": str(config_path()), "preferences_path": str(preferences_path())}

    def m_speech_transcribe(self, params):
        preferences = self.read_preferences()
        try:
            return transcribe_audio(
                preferences.get("speech"),
                audio_b64=params.get("audio"),
                mime_type=params.get("mime_type"),
                filename=params.get("filename"),
            )
        except SpeechError as exc:
            raise RpcError(str(exc)) from None

    def _cancel_all_speech_streams(self):
        with self.speech_streams_lock:
            streams = list(self.speech_streams.values())
            self.speech_streams.clear()
        for stream in streams:
            try:
                stream.cancel()
            except Exception:
                pass

    def m_speech_stream_start(self, params):
        self._cancel_all_speech_streams()
        preferences = self.read_preferences()
        stream_id = uuid.uuid4().hex

        def on_partial(text):
            self.notify("speech", {"kind": "partial", "stream_id": stream_id, "text": text, "is_final": False})

        def on_error(error):
            with self.speech_streams_lock:
                self.speech_streams.pop(stream_id, None)
            self.notify("speech", {"kind": "error", "stream_id": stream_id, "error": error})

        try:
            stream, info = start_speech_stream(
                preferences.get("speech"),
                on_partial=on_partial,
                on_error=on_error,
            )
        except SpeechError as exc:
            raise RpcError(str(exc)) from None

        with self.speech_streams_lock:
            self.speech_streams[stream_id] = stream
        return {"stream_id": stream_id, **info}

    def m_speech_stream_append(self, params):
        stream_id = params.get("stream_id")
        if not isinstance(stream_id, str) or not stream_id:
            raise RpcError("A valid stream_id is required.")
        with self.speech_streams_lock:
            stream = self.speech_streams.get(stream_id)
        if stream is None:
            raise RpcError("No active speech stream matches that stream_id.")
        try:
            stream.append_audio(params.get("audio"))
        except SpeechError as exc:
            raise RpcError(str(exc)) from None
        return {"ok": True}

    def m_speech_stream_stop(self, params):
        stream_id = params.get("stream_id")
        if not isinstance(stream_id, str) or not stream_id:
            raise RpcError("A valid stream_id is required.")
        with self.speech_streams_lock:
            stream = self.speech_streams.pop(stream_id, None)
        if stream is None:
            raise RpcError("No active speech stream matches that stream_id.")
        try:
            return stream.stop()
        except SpeechError as exc:
            raise RpcError(str(exc)) from None

    def m_speech_stream_cancel(self, params):
        stream_id = params.get("stream_id")
        if stream_id is None:
            self._cancel_all_speech_streams()
            return {"ok": True}
        if not isinstance(stream_id, str) or not stream_id:
            raise RpcError("A valid stream_id is required.")
        with self.speech_streams_lock:
            stream = self.speech_streams.pop(stream_id, None)
        if stream is not None:
            try:
                stream.cancel()
            except Exception:
                pass
        return {"ok": True}

    def m_providers_probe(self, params):
        results = {}

        def check(provider):
            try:
                results[provider] = probe(provider)
            except Exception as exc:
                # One failed check must not remove the results of the other providers.
                results[provider] = {"provider": provider, "command": provider, "available": False,
                                     "relay": False, "update_required": False,
                                     "detail": f"The provider check failed: {exc}"}

        providers = gui_providers()
        threads = [threading.Thread(target=check, args=(p,)) for p in providers]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return [results[p] for p in providers]

    def m_providers_usage(self, params):
        allowed = gui_providers()
        requested = params.get("providers")
        if requested is None:
            providers = list(allowed)
        else:
            if not isinstance(requested, list) or not all(isinstance(p, str) for p in requested):
                raise RpcError("The providers parameter must be a list of provider names.")
            unknown = [p for p in requested if p not in allowed]
            if unknown:
                raise RpcError(f"Unknown provider: {unknown[0]}.")
            providers = list(dict.fromkeys(requested))
        if not providers:
            return []
        results = {}
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

        def check(provider):
            results[provider] = provider_usage(provider, cwd=self.state_dir)

        if len(providers) == 1:
            check(providers[0])
        else:
            threads = [threading.Thread(target=check, args=(p,)) for p in providers]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        return [results[p] for p in providers]

    def m_models_list(self, params):
        from .models import discover_models
        provider, workspace = params.get("provider"), self.workspace_param(params)
        if provider not in gui_providers():
            raise RpcError("Unknown provider.")
        if provider == "test":
            return {"default": None, "choices": [], "efforts": {}, "error": None}
        try:
            catalog = discover_models(provider, Path(workspace))
        except (OSError, ValueError) as exc:
            return {"default": None, "choices": [], "efforts": {}, "error": str(exc)}
        return {"default": catalog.default, "error": None,
                "choices": [{"value": value, "label": catalog.label(value, name)} for value, name in catalog.choices],
                "efforts": {model: self.efforts(o) for model, o in catalog.efforts.items()},
                "resolved": catalog.resolved}

    @staticmethod
    def efforts(options):
        return {"levels": list(options.levels) if options.levels is not None else None,
                "default": options.default, "reason": options.reason}

    def m_models_efforts(self, params):
        from .models import discover_efforts
        provider, workspace = params.get("provider"), self.workspace_param(params)
        if provider not in gui_providers():
            raise RpcError("Unknown provider.")
        try:
            return self.efforts(discover_efforts(provider, Path(workspace), params.get("model") or None))
        except (OSError, ValueError) as exc:
            return {"levels": None, "default": None, "reason": f"Cannot read effort choices: {exc}"}

    @staticmethod
    def workspace_param(params):
        workspace = params.get("workspace")
        if not isinstance(workspace, str) or not workspace or not Path(workspace).expanduser().is_dir():
            raise RpcError("The project folder does not exist.")
        return str(Path(workspace).expanduser().resolve())

    def _project_ids(self, project, field):
        """Return the project conversation identifiers in `field` for this state directory."""
        # Hidden and favorite conversations are only GUI list settings. The CLI does not
        # use them. All state directories share gui.json, so each state
        # directory has its own list.
        mapping = project.get(field)
        ids = mapping.get(str(self.state_dir)) if isinstance(mapping, dict) else None
        return [i for i in ids if isinstance(i, str)] if isinstance(ids, list) else []

    def _set_project_ids(self, project, field, ids):
        mapping = project.get(field)
        mapping = dict(mapping) if isinstance(mapping, dict) else {}
        if ids:
            mapping[str(self.state_dir)] = ids
        else:
            mapping.pop(str(self.state_dir), None)
        if mapping:
            project[field] = mapping
        else:
            project.pop(field, None)

    def hidden_ids(self, project):
        """Return the hidden conversations of a project for this state directory."""
        return self._project_ids(project, "hidden")

    def set_hidden_ids(self, project, ids):
        self._set_project_ids(project, "hidden", ids)

    def favorite_ids(self, project):
        """Return the favorite conversations of a project for this state directory."""
        return self._project_ids(project, "favorites")

    def set_favorite_ids(self, project, ids):
        self._set_project_ids(project, "favorites", ids)

    def describe_project(self, project):
        path = project["path"]
        return {"path": path, "name": Path(path).name or path, "exists": Path(path).is_dir(),
                "pinned": project.get("pinned") is True,
                "hidden": self.hidden_ids(project), "favorites": self.favorite_ids(project)}

    @staticmethod
    def ordered_projects(projects):
        """Return the projects in list order: the pinned projects first, then the others.

        The order of gui.json is the order of the list in each group. The sort is
        stable, so a file that an older mash wrote keeps its order.
        """
        return sorted(projects, key=lambda p: p.get("pinned") is not True)

    def describe_projects(self, projects):
        return [self.describe_project(p) for p in self.ordered_projects(projects)]

    def m_projects_list(self, params):
        with self.projects_locked():
            return self.describe_projects(self.read_projects())

    def m_projects_add(self, params):
        path = self.workspace_param({"workspace": params.get("path")})
        if self.state_dir == Path(path) or Path(path) in self.state_dir.parents:
            raise RpcError("The project folder cannot contain the mash state directory.")
        with self.projects_locked():
            projects = self.read_projects()
            project = next((p for p in projects if p["path"] == path), None)
            if project is None:
                project = {"path": path}
                projects.append(project)
                self.write_projects(projects)
            return self.describe_project(project)

    def m_projects_remove(self, params):
        with self.projects_locked():
            projects = [p for p in self.read_projects() if p["path"] != params.get("path")]
            self.write_projects(projects)
        return {}

    def m_projects_pin(self, params):
        """Pin or unpin a project. Return all projects in list order.

        A project that the user pins goes to the bottom of the pinned group. A
        project that the user unpins goes to the top of the other group. The
        pinned value is the same for all state directories.
        """
        pinned = params.get("pinned")
        if not isinstance(pinned, bool):
            raise RpcError("The pinned value must be true or false.")
        with self.projects_locked():
            projects = self.ordered_projects(self.read_projects())
            project = next((p for p in projects if p["path"] == params.get("path")), None)
            if project is None:
                raise RpcError("The project is not in the list.")
            if (project.get("pinned") is True) != pinned:
                projects.remove(project)
                if pinned:
                    project["pinned"] = True
                else:
                    project.pop("pinned", None)
                projects.insert(sum(p.get("pinned") is True for p in projects), project)
                self.write_projects(projects)
            return self.describe_projects(projects)

    def m_projects_reorder(self, params):
        """Put the projects in the order of `paths`. Return all projects in list order.

        Pinned projects stay before the other projects. Projects that are not in
        `paths`, for example a project that another `mash serve` process added,
        go after the listed projects of their group. Mash ignores paths that are
        not in the list.
        """
        paths = params.get("paths")
        if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
            raise RpcError("The paths value must be a list of project paths.")
        if len(set(paths)) != len(paths):
            raise RpcError("The paths value must not contain a path two times.")
        with self.projects_locked():
            projects = self.read_projects()
            rank = {path: index for index, path in enumerate(paths)}
            unlisted = len(paths)
            projects = self.ordered_projects(sorted(projects, key=lambda p: rank.get(p["path"], unlisted)))
            self.write_projects(projects)
            return self.describe_projects(projects)

    def _update_project_flag(self, params, field, param_key, type_error):
        enabled = params.get(param_key)
        if not isinstance(enabled, bool):
            raise RpcError(type_error)
        conversation_id = params.get("id")
        if enabled:
            c = self.load(conversation_id)
            if c.data["workspace"] != params.get("path"):
                raise RpcError("The conversation is not in this project.")
        elif not isinstance(conversation_id, str):
            raise RpcError("Invalid conversation identifier.")
        with self.projects_locked():
            projects = self.read_projects()
            project = next((p for p in projects if p["path"] == params.get("path")), None)
            if project is None:
                raise RpcError("The project is not in the list.")
            # Forget the identifiers of conversations that do not exist now in this
            # state directory. The lists of other state directories do not change.
            ids = [i for i in self._project_ids(project, field)
                   if i != conversation_id and "/" not in i and (self.state_dir / i).is_dir()]
            if enabled:
                ids.append(conversation_id)
            self._set_project_ids(project, field, ids)
            self.write_projects(projects)
            return self.describe_project(project)

    def m_projects_hide(self, params):
        return self._update_project_flag(params, "hidden", "hidden", "The hidden value must be true or false.")

    def m_projects_favorite(self, params):
        return self._update_project_flag(params, "favorites", "favorite", "The favorite value must be true or false.")

    def forget_project_conversation(self, conversation_id):
        with self.projects_locked():
            if not projects_path().exists():
                return
            projects = self.read_projects()
            changed = False
            for project in projects:
                for field in ("hidden", "favorites"):
                    ids = self._project_ids(project, field)
                    if conversation_id in ids:
                        self._set_project_ids(project, field, [i for i in ids if i != conversation_id])
                        changed = True
            if changed:
                self.write_projects(projects)

    def m_projects_search_files(self, params):
        workspace = Path(self.workspace_param(params))
        query = params.get("query")
        if not isinstance(query, str):
            raise RpcError("The file search query must be text.")
        return find_files(workspace, query, self.state_dir)

    def m_attachments_stage(self, params):
        workspace = Path(self.workspace_param(params))
        try:
            return {"attachments": stage_attachments(workspace, params.get("items"))}
        except AttachmentError as e:
            raise RpcError(str(e)) from None
        except (OSError, ValueError) as e:
            raise RpcError(f"Mash cannot prepare the attachments folder in the project. {e}") from None

    def m_attachments_discard(self, params):
        workspace = Path(self.workspace_param(params))
        try:
            return {"removed": discard_copies(workspace, params.get("paths"), self.state_dir)}
        except AttachmentError as e:
            raise RpcError(str(e)) from None

    def _project_hidden_set(self, workspace):
        """Read hidden conversation identifiers for one project without modifying gui.json."""
        with self.projects_locked():
            path = projects_path()
            if not path.exists():
                return set()
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return set()
            projects = data.get("projects", []) if isinstance(data, dict) else []
            for project in projects:
                if isinstance(project, dict) and project.get("path") == workspace:
                    return set(self.hidden_ids(project))
            return set()

    def m_projects_search_tasks(self, params):
        workspace = self.workspace_param(params)
        query = params.get("query")
        if not isinstance(query, str):
            raise RpcError("The search query must be text.")
        raw_sources = params.get("sources")
        if raw_sources is None:
            sources = list(DEFAULT_SOURCES)
        else:
            if not isinstance(raw_sources, list) or not all(isinstance(s, str) for s in raw_sources):
                raise RpcError("The sources parameter must be a list of source names.")
            unknown = [s for s in raw_sources if s not in ALL_SOURCES]
            if unknown:
                raise RpcError(f"Unknown search source: {unknown[0]}.")
            sources = list(dict.fromkeys(raw_sources))
        include_hidden = params.get("include_hidden", True)
        if not isinstance(include_hidden, bool):
            raise RpcError("The include_hidden value must be true or false.")
        limit = params.get("limit", DEFAULT_LIMIT)
        if type(limit) is not int or limit <= 0:
            raise RpcError("The limit must be a positive integer.")
        limit = min(limit, MAX_LIMIT)
        hidden_ids = self._project_hidden_set(workspace)
        return search_project_tasks(
            self.state_dir,
            workspace,
            query,
            sources=sources,
            hidden_ids=hidden_ids,
            include_hidden=include_hidden,
            limit=limit,
            describe=lambda c: self.describe(c, detail=False),
        )

    def m_conversations_list(self, params):
        workspace = params.get("workspace")
        if workspace:
            workspace = str(Path(workspace).expanduser().resolve())
        out = []
        for c in list_conversations(self.state_dir):
            if workspace and c.data["workspace"] != workspace:
                continue
            out.append(self.describe(c, detail=False))
        return out

    def describe(self, c, *, detail=True):
        data = summary(c, detail=detail)
        # Take the version first. A worker that starts after this point sends
        # notifications with larger versions, so the client keeps those.
        version = self.next_version()
        worker = self.worker(c.data["id"], start=False)
        if c.panel and not worker:
            # The owner commits this recovery before it accepts a command.
            # A read alone must not start a worker or write the record.
            from copy import deepcopy
            from .brainstorm import panel_status, recover, snapshot
            p = deepcopy(c.data["brainstorm"])
            if recover(p, preview=True):
                p["revision"] += 1
                data["panel_status"] = panel_status(p)
                if detail:
                    data["panel"] = snapshot(p, c.data["workspace"], c.directory)
        data["worker"] = worker.snapshot() if worker else {"alive": False, "busy": False, "pending_request": None,
                                                            "supports_steer": False, "can_steer": False,
                                                            "steer_target": None, "version": version}
        return data

    def m_conversation_get(self, params):
        c = self.load(params.get("id"))
        data = self.describe(c)
        events = []
        journal = c.directory / JOURNAL
        if journal.exists():
            with journal.open(encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        events.append(json.loads(line))
                    except ValueError:
                        continue
        logs = []
        for turn in c.data["accepted_turns"]:
            path = c.log_path(turn["turn_number"], turn["role"])
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                text = ""
            logs.append({"turn_number": turn["turn_number"], "role": turn["role"],
                         "path": str(c.exchange_log_path(turn["turn_number"], turn["role"])), "text": safe_text(text)})
        chat = []
        runs = {item["number"]: item for run in c.data.get("provider_runs", []) if (item := chat_run(run))}
        for record in c.chat_records():
            chat.append({key: safe_text(record[key]) if isinstance(record[key], str) else record[key]
                         for key in ("number", "after_turn_number", "message", "reply", "outcome", "started_at", "ended_at")})
            if record["number"] in runs:
                chat[-1].update(runs[record["number"]])
            if "steer_id" in record:
                chat[-1]["steer_id"] = record["steer_id"]
            if record.get("steers"):
                chat[-1]["steers"] = [
                    {k: safe_text(v) if isinstance(v, str) else v for k, v in e.items()
                     if k in {"index", "steer_id", "status", "text", "sent_at", "applied_at", "reason"}}
                    for e in record["steers"]]
        reopenings = [
            {**record, "text": safe_text(record["text"])} if isinstance(record.get("text"), str) else dict(record)
            for record in c.data.get("reopenings", [])
        ]
        mode_transitions = [
            {**record, "text": safe_text(record["text"])} if isinstance(record.get("text"), str) else dict(record)
            for record in c.data.get("mode_transitions", [])
        ]
        data["task_steers"] = [
            {k: safe_text(v) if isinstance(v, str) else v for k, v in entry.items()
             if k in {"task_role", "number", "index", "steer_id", "status", "text", "sent_at", "applied_at", "reason"}}
            for entry in c.data.get("task_steers", [])]
        data.update(events=events, logs=logs, user_instructions=c.data.get("user_instructions", []),
                    ask_user_history=c.data.get("ask_user_history", []), chat_turns=chat,
                    conversions=c.data.get("conversions", []), reopenings=reopenings,
                    mode_transitions=mode_transitions)
        return data

    def rename(self, conversation, name):
        result = conversation.rename(name)
        self.notify("shared", dict(kind="renamed", **result))
        return result

    def m_conversation_rename(self, params):
        if "name" not in params:
            raise RpcError("Send name as text or null.")
        return self.rename(self.load(params.get("id")), params["name"])

    def name_stamps(self):
        # Only inspect file attributes. Atomic replacement changes the inode.
        stamps = {}
        for path in self.state_dir.glob("*/metadata.json"):
            try:
                if not path.parent.is_symlink() and (path.parent / "conversation.json").is_file():
                    st = path.lstat()
                    stamps[path] = (st.st_ino, st.st_mtime_ns)
            except OSError:
                continue
        return stamps

    def watch_names(self, stop, previous):
        # An edit in Terminal or another server has no local RPC response.
        while not stop.wait(2):
            current = self.name_stamps()
            for path, stamp in current.items():
                if previous.get(path) != stamp:
                    data = read_name(path.parent)
                    self.notify("shared", dict(kind="renamed", id=path.parent.name,
                                               name=data["name"], name_revision=data["name_revision"]))
            previous = current

    def m_conversation_delete(self, params):
        c = self.load(params.get("id"))
        if self.worker(c.data["id"], start=False):
            raise RpcError("Close the conversation before you delete it.")
        c.delete()
        try:
            self.forget_project_conversation(c.data["id"])
        except (OSError, ValueError) as exc:
            # The deletion is complete. A stale project list entry has no effect.
            self.log(f"Cannot remove the deleted conversation from the project lists: {exc}")
        return {}

    def m_conversation_start(self, params):
        workspace = self.workspace_param(params)
        worker = WorkerProxy(self, workspace, debug=bool(params.get("debug")))
        worker.command("start", {"task": params.get("task"), "settings": params.get("settings") or {}})
        # Wait until the conversation exists, or until the start fails.
        while not worker.created.wait(0.1):
            if worker.finished.is_set() and not worker.created.is_set():
                worker.shutdown()
                raise RpcError("\n".join(worker.errors) or "The conversation did not start.")
        return {"id": worker.conversation_id}

    def m_conversation_brainstorm_control(self, params):
        from .brainstorm import CONTROLS, LIVE
        c = self.load(params.get("id"))
        data = dict(params.get("control") or {})
        op = data.get("operation")
        if (not c.panel or not isinstance(op, str) or not op or not isinstance(data.get("action"), str)
                or data["action"] not in CONTROLS
                or any(type(data.get(k)) is not int for k in ("revision","run"))):
            raise RpcError("Invalid panel control.")
        worker = self.worker(c.data["id"])
        waiter = queue.Queue()
        with worker.lock:
            if worker.closing:
                raise RpcError("The worker is stopping.")
            if op in worker.panel_waiters:
                raise RpcError("Operation pending.")
            worker.panel_waiters[op] = waiter
            live = bool(worker.outstanding)
        try:
            if live:
                if data["action"] not in LIVE:
                    raise RpcError("Wait for the active turns.")
                worker.send(dict(type="panel", params=data))
            else:
                worker.command("panel", data)
            try:
                result = waiter.get(timeout=30)
            except queue.Empty:
                raise RpcError("Check the discussion before retrying this operation.")
            if "error" in result:
                raise RpcError(result["error"])
            return result["receipt"]
        finally:
            with worker.lock:
                worker.panel_waiters.pop(op, None)

    def m_conversation_command(self, params):
        name = params.get("name")
        if name not in {"run", "yolo", "max_reviews", "clarify", "abort", "set_role", "reopen", "enter_chat", "reset_session"} | CHAT_COMMANDS:
            raise RpcError("Unknown conversation command.")
        values = params.get("params") or {}
        existing = self.worker(params.get("id"), start=False)
        if existing is not None and existing.closing:
            raise RpcError("The conversation worker is stopping. Try again after it stops.")
        # Check the mode before a worker starts. The worker checks it again.
        c = self.load(params.get("id"))
        if "updated_at" in params and c.data["updated_at"] != params["updated_at"]:
            raise RpcError("The conversation changed. Check the last turn and try again.")
        if existing is None:
            # Fail before reporting submission if another CLI owns this work.
            # The new worker takes its own lock before opening saved state.
            with Conversation.claim(c.directory):
                pass
        if c.panel:
            raise RpcError("Use Brainstorm controls.")
        chat = c.chat
        if chat and name not in CHAT_COMMANDS:
            raise RpcError(
                "This conversation is a chat. Send a message, or bring back the reviewer."
                if c.has_task_to_chat else
                "This conversation is a chat. Send a message, or add a reviewer."
            )
        if not chat and name in {"message", "add_reviewer", "reinstate_review"}:
            raise RpcError("This conversation is not a chat. Run a role to continue it.")
        if name == "message" and not str(values.get("text") or "").strip():
            raise RpcError("Enter a message.")
        if name == "add_reviewer" and (c.has_task_to_chat or c.data.get("schema_version") == 3):
            raise RpcError("This chat came from a task. Use reinstate_review to bring back the reviewer.")
        if name in {"add_reviewer", "reinstate_review"}:
            positive(values.get("reviews"))
            choice = values.get("choice")
            if not isinstance(choice, dict) or choice.get("provider") not in gui_providers():
                raise RpcError("Select a known provider for the reviewer.")
        if name == "set_role" and chat and values.get("role") != "implementer":
            raise RpcError("A chat has no reviewer. Add a reviewer instead.")
        if name == "reset_session":
            role = values.get("role")
            if chat:
                if role is not None and role != "implementer":
                    raise RpcError("A chat has no reviewer.")
            elif role not in ("implementer", "reviewer"):
                raise RpcError("Select the implementer or the reviewer.")
        if name == "enter_chat":
            if c.data["status"] == "aborted":
                raise RpcError("An aborted conversation cannot switch to chat mode.")
            if c.data["turn_phase"] == "finalizing":
                raise RpcError("Finish saved log acceptance before switching to chat mode.")
        if name == "max_reviews":
            positive(values.get("value"))
        if name == "reopen":
            positive(values.get("reviews"))
            if not str(values.get("text") or "").strip():
                raise RpcError("Enter the follow-up instructions.")
            worker = self.reopen_worker(params.get("id"))
        elif name == "enter_chat" and c.data["status"] == "completed":
            worker = self.reopen_worker(params.get("id"))
        else:
            worker = self.worker(params.get("id"))
        # The worker refuses all commands, also `abort`, while a command runs.
        # Use conversation.interrupt to stop a turn first.
        worker.command(name, params.get("params") or {})
        return {}

    def reopen_worker(self, conversation_id):
        """Return a worker that can reopen a completed conversation.

        A worker exits by itself after its conversation is complete. Wait for
        that exit, then start a new worker for the completed conversation.
        """
        old = self.worker(conversation_id, start=False)
        if old is not None:
            with old.lock:
                exits = old.exits_when_complete
            # The state arrives before the worker completes its command.
            if exits and (old.state or {}).get("status") == "completed" and not old.stopped.wait(15):
                raise RpcError("The conversation worker is stopping. Try again after it stops.")
        return self.worker(conversation_id, completed=True)

    def _submit_steer(self, params):
        cid, text = params.get("id"), params.get("text")
        target, steer_id = params.get("steer_target"), params.get("steer_id")
        if not isinstance(text, str) or not text.strip():
            raise RpcError("Enter a message.")
        if not valid_steer_id(steer_id) or not valid_steer_id(target):
            raise RpcError("Invalid message ID or turn.")
        c = self.load(cid)
        if c.panel:
            raise RpcError("Use the Brainstorm message control.")
        if c.has_steer(steer_id):
            raise RpcError("This message was already saved.")
        # The role may have changed while the client prepared files. Only
        # the worker can match the target to the turn that opened intake.
        choices = [*c.data["roles"].values(), c.data.get("suspended_reviewer")]
        supported = STEER_PROVIDERS.intersection(gui_providers())
        if not any(choice and choice.get("provider") in supported for choice in choices):
            raise RpcError("This provider does not support mid-turn messages.")
        worker = self.worker(cid, start=False)
        waiter = worker.send_steer(target, steer_id, text) if worker else None

        def receipt():
            accepted = waiter.get() if waiter else False
            if accepted is None:
                # A signal or worker exit can separate the save and its event.
                if self.load(cid).has_steer(steer_id):
                    return {"steer_id": steer_id, "disposition": "accepted", "refresh": True}
            if accepted is True:
                return {"steer_id": steer_id, "disposition": "accepted"}
            return {"steer_id": steer_id, "disposition": "not_sent", "reason": accepted or "turn_ended"}

        return receipt

    def m_conversation_steer(self, params):
        return self._submit_steer(params)()

    def m_conversation_interrupt(self, params):
        worker = self.worker(params.get("id"), start=False)
        if worker:
            worker.interrupt(params.get("command_token"))
        return {}

    def m_conversation_answer(self, params):
        worker = self.worker(params.get("id"), start=False)
        if not worker:
            raise RpcError("The conversation worker is not running.")
        with worker.lock:
            request = worker.pending_request
            if (not request or request["id"] != params.get("request_id")
                    or worker.claimed_request == request["id"]
                    or params.get("command_token", worker.command_token) != worker.command_token):
                raise RpcError("This request is no longer open.")
            worker.claimed_request = request["id"]
        worker.send({"type": "answer", "request_id": params.get("request_id"), "value": params.get("value") or {}})
        return {}

    def m_conversation_close(self, params):
        worker = self.worker(params.get("id"), start=False)
        if worker:
            if params.get("idle_only"):
                with worker.lock:
                    if worker.busy or worker.outstanding or worker.command_token != params.get("command_token"):
                        raise RpcError("The conversation changed. Check the current turn first.")
            worker.close()
        return {}

    def m_phone_call(self, params):
        self.phone_used = True
        return self.phone.call(params)

    def dispatch(self, msg, *, ordered=False, receipt=None):
        rid = msg.get("id")
        method = str(msg.get("method") or "")
        handler = getattr(self, "m_" + method.replace(".", "_"), None)
        try:
            if handler is None:
                raise RpcError(f"Unknown method: {method}")
            if ordered:
                # Preserve input order on the worker pipe. Only the wait for
                # the durable receipt runs concurrently with later requests.
                wait = self._submit_steer(msg.get("params") or {})
                threading.Thread(target=self.dispatch, args=(msg,), kwargs={"receipt": wait}, daemon=True).start()
                return
            if method in ("conversation.command", "conversation.delete", "conversation.close", "defaults.save"):
                with self.actions:
                    result = handler(msg.get("params") or {})
            else:
                result = receipt() if receipt else handler(msg.get("params") or {})
            if self.phone_used and method in {
                "projects.pin", "projects.add", "projects.remove", "projects.hide", "projects.favorite",
                "projects.reorder", "defaults.save", "conversation.delete",
            }:
                # The shell consumes this invalidation. Never send desktop data to a phone.
                self.notify("phone.refresh", {})
            if rid is not None:
                self.write({"id": rid, "result": result})
        except Exception as exc:
            if not isinstance(exc, (RpcError, OSError, ValueError, RuntimeError, KeyError, TypeError)):
                self.log(f"Unexpected error in {method}:\n{traceback.format_exc().rstrip()}")
            if rid is not None:
                self.write({"id": rid, "error": {"code": -32000, "message": safe_text(str(exc)) or type(exc).__name__}})

    def serve(self):
        self.log(f"mash serve {__version__} started (Python {sys.version.split()[0]}, pid {os.getpid()}, "
                 f"state {self.state_dir}).")
        stop = threading.Event()
        threading.Thread(target=self.watch_names, args=(stop, self.name_stamps()), daemon=True).start()
        for line in self.stdin:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            if msg.get("method") == "shutdown":
                break
            if msg.get("method") == "conversation.steer":
                self.dispatch(msg, ordered=True)
                continue
            # Requests can take time (provider checks, model lists). Run each one separately.
            threading.Thread(target=self.dispatch, args=(msg,), daemon=True).start()
        stop.set()
        self._cancel_all_speech_streams()
        with self.workers_lock:
            workers = list(self.workers.values())
        for worker in workers:
            worker.interrupt()
        threads = [threading.Thread(target=w.shutdown) for w in workers]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.log("mash serve stopped.")
        return 0


def main(state_dir):
    server = Server(state_dir)
    run_and_exit(server.serve, server.output)
