"""Restricted interface for the paired phone. Only the shell supplies the scope and proof."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import stat
import threading
import time
import uuid

from .attachments import stage_attachments
from .gui_worker import JOURNAL, gui_providers
from .task_search import ALL_SOURCES
from .state import Conversation, ConversationTurnNumbers, list_conversations

PREFS = "default_mode brainstorm brainstorm_yolo chat_agent chat_yolo roles max_reviews yolo task_output_mode search_sources search_include_hidden"
SOURCES = [s for s in ALL_SOURCES if s != "reasoning"]
READS = dict(home="", get="id cursor", log="id number role offset", chat="id number role offset",
             tool="id ref offset", files="query", preview="ref", search="query sources include_hidden",
             models="provider", efforts="provider model", usage="provider", probe="", result="operation")
CHANGES = dict(panel="id revision control attachments", rename="id name", start="text settings attachments", command="id revision name args attachments",
               steer="id target text attachments", answer="id token request value", stop="id token",
               delete="id revision", project="name id enabled order", preferences="settings revision")
COMMANDS = dict(run="role text", message="text", clarify="text", reopen="text reviews",
                enter_chat="text", add_reviewer="text choice reviews", reinstate_review="text choice reviews",
                max_reviews="value", set_role="role choice", yolo="enabled", reset_session="role", abort="")
PAGE = 256 * 1024
MAX_UPLOAD_FILES = 12
MAX_UPLOAD_BYTES = 100 * 1024**2
KEY = secrets.token_bytes(32)


def require(test, message="Invalid phone request."):
    if not test:
        raise ValueError(message)


def pick(data, keys):
    return {k: data[k] for k in keys.split() if k in data}


def fields(data, keys):
    require(isinstance(data, dict) and data == pick(data, keys))
    return data


def digest(value):
    return hmac.new(KEY, json.dumps(value, sort_keys=True).encode(), hashlib.sha256).hexdigest()


def seal(root, value):
    return [value, digest([root, value])]


def unseal(root, ref):
    value, sig = ref
    require(hmac.compare_digest(digest([root, value]), sig))
    return value


def check_root(project):
    path = Path(project["path"])
    st = path.stat()
    require(str(path.resolve(strict=True)) == str(path) and stat.S_ISDIR(st.st_mode)
            and (st.st_dev, st.st_ino) == (project["dev"], project["ino"]), "Check the project folder on the computer.")
    return str(path)


def preview(project, name, read=True):
    path = Path(name)
    allowed = ("txt md markdown rst py js mjs jsx ts tsx swift rs java go html css scss diff patch c cpp h "
               "sh rb kt sql xml jpg jpeg png gif webp").split()
    require(not path.is_absolute() and path.suffix.lower()[1:] in allowed)
    for part in path.parts:
        require(not part.startswith(".") and not any(x in part.casefold() for x in
                ("secret", "credential", "token", "password", "private_key", "id_rsa", "keychain", "auth.json")))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(check_root(project), flags | os.O_DIRECTORY)
    try:
        st = os.fstat(fd)
        require((st.st_dev, st.st_ino) == (project["dev"], project["ino"]))
        for i, part in enumerate(path.parts):
            child = os.open(part, flags | (os.O_DIRECTORY if i < len(path.parts)-1 else 0), dir_fd=fd)
            os.close(fd)
            fd = child
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size <= 2 * 1024**2)
        if not read:
            return
        with os.fdopen(fd, "rb", closefd=False) as file:
            data = file.read(2 * 1024**2 + 1)
        require(len(data) <= 2 * 1024**2)
        ext = path.suffix[1:].lower()
        if ext in ("jpg", "jpeg", "png", "gif", "webp"):
            return {"image": "data:image/" + ("jpeg" if ext == "jpg" else ext) +
                    ";base64," + base64.b64encode(data).decode()}
        return {"text": data.decode()}
    finally:
        os.close(fd)


def part(text, offset):
    require(type(offset) is int and 0 <= offset <= len(text))
    end = offset + 32000
    return dict(text=text[offset:end], next=end if end < len(text) else None)


def event_view(event, ref):
    kind = event.get("type")
    if kind not in ("note", "error", "activity", "stream", "message", "steer", "turn", "answered",
                    "instructions", "reopen", "mode_change", "request", "steer_status", "request_closed"):
        return None
    out = pick(event, "type kind role seq number text provider chat status request_id")
    if kind in ("steer", "steer_status", "message") and "steer_id" in event:
        out["steer_id"] = event["steer_id"]
    if kind == "mode_change":
        out["after_turn_number"] = event.get("after_turn_number")
    if kind == "reopen":
        out["after_turn_number"] = event.get("turn_number")
    if kind == "stream" and event.get("kind") != "Agent":
        if event.get("kind") != "Tool output":
            return None
        out.update(text="Tool output", ref=ref)
    if kind == "request":
        out["request_id"] = event.get("id")
        out["text"] = event.get("prompt") or "\n".join(i["text"] for i in event.get("items", []))
    if len(out.get("text") or "") > 24000:
        out.update(text=out["text"][:24000] + "…", ref=ref)
    return out


def history(c, cursor):
    path = c.directory / JOURNAL
    if not path.exists():
        return dict(events=[], cursor=None)
    events, budget = [], PAGE
    # Keep the position of each accepted log, without sending its path or body.
    logs = {c.log_path(t["turn_number"], t["role"]).name: t for t in c.data.get("accepted_turns", [])}
    # A confirmation can be on a different page or missing after a restart.
    steers = {s["steer_id"]: (s["number"], s["status"]) for s in c.data.get("task_steers", [])}
    for turn in c.data.get("chat_turns", []):
        if "steer_id" in turn:
            steers[turn["steer_id"]] = (turn["number"], "promoted")
        for s in turn.get("steers", []):
            steers[s["steer_id"]] = (turn["number"], s["status"])
    with path.open("rb") as f:
        st = os.fstat(f.fileno())
        key = [c.data["id"], st.st_ino, st.st_dev]
        end = unseal(key, cursor) if cursor else st.st_size
        require(0 <= end <= st.st_size)
        # Read backwards. Never scan the complete journal for the first page.
        buf = b""
        pos = end
        # Keep frequent live reads small. On older pages allow extra events
        # that the phone folds into Activity, within the same byte budget.
        limit = 250 if cursor else 50
        other_events = 0
        while end and len(events) < limit and other_events < 50:
            if not buf or b"\n" not in buf[:-1]:
                if pos:
                    size = min(pos, 65536)
                    pos -= size
                    f.seek(pos)
                    chunk = f.read(size)
                    if len(buf) >= 8 * 1024**2:
                        # Skip an oversized line. Canonical logs remain available.
                        while pos and b"\n" not in chunk:
                            size = min(pos, 65536)
                            pos -= size
                            f.seek(pos)
                            chunk = f.read(size)
                        buf = chunk[:chunk.rfind(b"\n")+1]
                        end = pos + len(buf)
                        events.append(dict(type="note", text="Large entry. Open it on the Mac."))
                    else:
                        buf = chunk + buf
                    continue
            start = buf.rfind(b"\n", 0, len(buf)-1) + 1
            raw = buf[start:]
            try:
                event = json.loads(raw)
                if event["type"] == "log":
                    turn = logs[Path(event["path"]).name]
                    require(turn["role"] == event["role"])
                    entry = dict(type="log", seq=event["seq"], number=turn["turn_number"], role=turn["role"])
                else:
                    entry = event_view(event, seal(key, [pos+start, len(raw)]))
                    if entry and entry["type"] == "steer" and entry.get("steer_id") in steers:
                        number, status = steers[entry["steer_id"]]
                        if number != entry["number"]:
                            entry = None  # This message moved to a later chat turn.
                        else:
                            entry["status"] = status
            except (ValueError, KeyError, TypeError):
                entry = None
            if entry:
                budget -= len(json.dumps(entry, ensure_ascii=False).encode())
                if budget < 0 and events:
                    break
                events.append(entry)
                if entry["type"] != "activity" and entry.get("kind") != "Tool output":
                    other_events += 1
            buf = buf[:start]
            end = pos + start
    return dict(events=events[::-1], cursor=seal(key, end) if end else None)


def check_answer(request, value):
    require(request and len(json.dumps(request)) <= PAGE, "Review on Mac.")
    kind = request["kind"]
    if kind == "ask":
        fields(value, "text")
        require(isinstance(value["text"], str))
    elif kind == "questions":
        fields(value, "action answers")
        if "action" in value:
            require(request["form"] and value["action"] in ("decline", "cancel"))
        else:
            require(isinstance(value["answers"], list) and len(value["answers"]) == len(request["items"])
                    and all(isinstance(a, str) for a in value["answers"]))
    else:
        if kind == "permission" and value == {"yolo": True} and value["yolo"] is True:
            require("once" in request["scopes"])
            return True
        fields(value, "index")
        i = value["index"]
        if kind == "choose" and request["cancel"] and i is None:
            return False
        require(type(i) is int and 0 <= i < len(request["choices"]))
        if kind == "permission":
            scope = request["scopes"][i]
            require(scope in ("deny", "once", "session", "persistent"), "Review on Mac.")
            return scope in ("session", "persistent")
        require(kind == "choose")
        # Only the worker supplies action IDs. A form correction has no task action.
        actions = request.get("actions")
        if actions is None:
            return False
        require(len(actions) == len(request["choices"]))
        return actions[i] in ("abort", "accept_blockers")
    return False


class Phone:
    def __init__(self, server):
        self.server = server
        self.lock = threading.Lock()
        self.operations = {}
        self.session = None
        self.folders = {}

    def desktop_projects(self, session):
        """Follow the desktop list. Do not trust a replacement at the same path."""
        with self.lock:
            if self.session != session:
                self.session = session
                self.folders.clear()
            paths = [p["path"] for p in self.server.m_projects_list({})]
            for old in self.folders.keys() - set(paths):
                del self.folders[old]
            roots = {}
            for name in paths:
                path = Path(name)
                try:
                    if name not in self.folders:
                        st = path.lstat()
                        self.folders[name] = dict(id=digest([name, st.st_dev, st.st_ino]), path=name,
                                                  dev=st.st_dev, ino=st.st_ino, files=True)
                    project = self.folders[name]
                    check_root(project)
                except (OSError, ValueError, RuntimeError):
                    continue
                roots[project["id"]] = project
            return roots

    def call(self, params):
        q = params["request"]
        op = q["op"]
        require(isinstance(op, str) and (op in READS or op in CHANGES))
        fields(q, "op project operation " + (READS | CHANGES)[op])
        if params["scope"] == "desktop":
            roots = self.desktop_projects(params["session"])
            if op == "home":
                return self.read(op, q, roots, None, None)
        else:
            # The original protocol 10 shell supplies an explicit, restricted list.
            roots = {p["id"]: p for p in params["scope"]}
        project = roots[q["project"]]
        path = check_root(project)
        key = ((params["session"], params.get("client")), q.get("operation"))
        if op in READS and op != "result":
            value = self.read(op, q, roots, project, path)
            check_root(project)
            return value
        now = time.monotonic()
        with self.lock:
            for k, entry in list(self.operations.items()):
                if entry[0] < now:
                    del self.operations[k]
            old = self.operations.get(key)
            if op == "result":
                return old[2] if old else {"unknown": True}
            require(str(uuid.UUID(key[1])) == key[1])
            fingerprint = digest(q)
            if old:
                require(old[1] == fingerprint)
                return old[2]
            require(len(self.operations) < 4096)
            self.operations[key] = (float("inf"), fingerprint, {"pending": True})
        result = {"unknown": True}
        try:
            result = self.change(op, q, roots, project, path, params["verified"] is True)
            return result
        finally:
            with self.lock:
                if result.get("verify"):
                    del self.operations[key]
                else:
                    self.operations[key] = (time.monotonic()+1800, fingerprint, result)

    def conversation(self, q, path):
        c = self.server.load(q["id"])
        require(c.data["workspace"] == path and c.data["id"] == q["id"])
        return c

    def describe(self, c, project, detail=False):
        data = self.server.describe(c, detail=detail)
        worker = data["worker"]
        request = worker.pop("pending_request")
        worker["waiting"] = bool(request)
        worker["request_kind"] = request.get("kind") if request else None
        row = pick(data, "id name name_revision task mode panel_status chat next_role turn_number current_role status yolo max_reviews review_count "
                   "updated_at completion_reason blockers worker")
        row.update(project=project["id"], task=data["task"][:180], incomplete=data["incomplete"])
        if detail:
            row.update(pick(data, "panel task roles accepted_turns chat_origin has_task_to_chat suspended_reviewer "
                            "chat_turn_count incomplete has_saved_session"))
            row["in_use"] = False
            if not worker["alive"]:
                try:
                    with Conversation.claim(c.directory, probe=True):
                        pass
                except ValueError:
                    row["in_use"] = True
            row["revision"] = digest([c.data, worker.get("command_token"), worker["busy"]])
            if request:
                row["request"] = request if len(json.dumps(request)) <= PAGE else {"mac": True}
            row["reopenings"] = [pick(r, "text time turn_number") for r in c.data.get("reopenings", [])]
            row["transitions"] = [pick(t, "kind time text number previous_status after_chat_turn")
                                  for t in c.data.get("mode_transitions", [])]
            row["questions"] = [pick(r, "questions answers role") for r in c.data.get("ask_user_history", [])]
            row["notes"] = [pick(r, "text role") for r in c.data.get("user_instructions", [])]
        return row

    def read(self, op, q, roots, project, path):
        s = self.server
        if op == "home":
            saved = {p["path"]: p for p in s.m_projects_list({})}
            projects, work = [], []
            conversations = list_conversations(s.state_dir)
            for p in sorted(roots.values(), key=lambda p: list(saved).index(p["path"]) if p["path"] in saved else len(saved)):
                root = check_root(p)
                info = pick(saved.get(root, {}), "hidden favorites pinned")
                projects.append(dict(id=p["id"], name=Path(root).name, files=p["files"], added=root in saved, **info))
                work.extend(self.describe(c, p) for c in conversations if c.data["workspace"] == root)
            prefs = pick(s.m_defaults_get({}), PREFS)
            revision = digest(prefs)
            prefs["search_sources"] = [v for v in prefs["search_sources"] if v in SOURCES]
            return dict(conversation_names=True, projects=projects, work=work, defaults=prefs, revision=revision,
                        providers=list(gui_providers()), sources=SOURCES)
        if op == "probe":
            return [pick(item, "provider available relay update_required") for item in s.m_providers_probe({})]
        if op == "usage":
            options = {"providers": [q["provider"]]} if "provider" in q else {}
            return [pick(item, "provider status plan windows checked_at") for item in s.m_providers_usage(options)]
        if op in ("models", "efforts"):
            if q.get("model") is not None:
                require(isinstance(q["model"], str) and len(q["model"]) <= 256 and not q["model"].startswith("-"))
            args = dict(workspace=path, **pick(q, "provider model"))
            if op == "models":
                return pick(s.m_models_list(args), "choices default")
            return pick(s.m_models_efforts(args), "levels default")
        if op in ("files", "preview"):
            require(project["files"])
            if op == "preview":
                return preview(project, unseal(project, q["ref"]))
            names = s.m_projects_search_files(dict(workspace=path, query=q["query"]))
            out = []
            for name in names:
                try:
                    preview(project, name, False)
                    out.append(dict(name=name, ref=seal(project, name)))
                except (ValueError, OSError):
                    pass
            return out
        if op == "search":
            require(all(src in SOURCES for src in q["sources"]))
            found = s.m_projects_search_tasks(dict(workspace=path, **pick(q, "query sources include_hidden")))
            return [dict(id=r["summary"]["id"], matches=r["matches"]) for r in found["results"]]
        c = self.conversation(q, path)
        if op == "get":
            row = {**self.describe(c, project, True), **history(c, q.get("cursor"))}
            if row["turn_number"] and row["chat_turn_count"]:
                numbers = ConversationTurnNumbers(c.data)
                # Activity can include stopped turns with no accepted log or mode change.
                row["turn_numbers"] = dict(
                    task={n: numbers.task(n) for n in range(1, row["turn_number"] + 1)},
                    chat=numbers.chat,
                )
            return row
        if op == "tool":
            with (c.directory / JOURNAL).open("rb") as f:
                st = os.fstat(f.fileno())
                start, size = unseal([q["id"], st.st_ino, st.st_dev], q["ref"])
                f.seek(start)
                event = json.loads(f.read(size))
                require(event_view(event, None))
                return part(event["text"], q.get("offset", 0))
        n, role = q["number"], q["role"]
        require(type(n) is int and n > 0)
        if op == "log":
            require(any(t["turn_number"] == n and t["role"] == role for t in c.data["accepted_turns"]))
            file = c.log_path(n, role)
        else:
            require(role in ("message", "reply") and n <= len(c.data.get("chat_turns", [])))
            file = c.chat_path(n, role)
        require(not file.is_symlink())
        return part(file.read_text(errors="replace"), q.get("offset", 0))

    def roles(self, settings, path):
        roles = fields(settings["roles"], "implementer reviewer")
        for role in ("implementer", "reviewer"):
            if role == "reviewer" and roles[role] is None:
                continue
            self.choice(roles[role], path)
        require(type(settings["yolo"]) is bool)
        require(type(settings["max_reviews"]) is int and settings["max_reviews"] > 0)

    def choice(self, choice, path):
        fields(choice, "provider model effort")
        require(choice["provider"] in gui_providers())
        args = dict(workspace=path, **pick(choice, "provider model"))
        if choice.get("model") is not None:
            catalog = self.server.m_models_list(args)
            require(any(m["value"] == choice["model"] for m in catalog["choices"]))
        if choice.get("effort") is not None:
            levels = self.server.m_models_efforts(args)["levels"]
            require(choice["effort"] in (levels or []))

    def project(self, q, path, roots):
        name = q["name"]
        s = self.server
        if name == "reorder":
            order = [check_root(roots[x]) for x in q["order"]]
            with s.projects_locked():
                projects = s.ordered_projects(s.read_projects())
                allowed = {p["path"] for p in roots.values()}
                shared = {p["path"]: p for p in projects if p["path"] in allowed}
                require(set(order) == set(shared) and len(order) == len(shared))
                items = iter([shared[p] for p in order])
                s.write_projects(s.ordered_projects([next(items) if p["path"] in shared else p for p in projects]))
        else:
            methods = dict(pin=s.m_projects_pin, add=s.m_projects_add, remove=s.m_projects_remove,
                           hide=s.m_projects_hide, favorite=s.m_projects_favorite)
            if name in ("hide", "favorite"):
                self.conversation(q, path)
            methods[name](dict(path=path, id=q.get("id"), pinned=q.get("enabled"),
                               favorite=q.get("enabled"), hidden=q.get("enabled")))
        s.notify("shared", {"kind": "projects"})
        return {}

    def submit(self, op, q, project, path, args):
        s = self.server
        copies = []
        items = q.get("attachments", [])
        if items:
            require(project["files"] and isinstance(items, list) and len(items) <= MAX_UPLOAD_FILES)
            require(op in ("start", "steer", "panel") or "text" in COMMANDS[q["name"]])
            for item in items:
                fields(item, "name data")
                require(isinstance(item["data"], str) and isinstance(item["name"], str))
            files = stage_attachments(path, items, max_total_bytes=MAX_UPLOAD_BYTES)
            copies = [item["absolute"] for item in files]
            args["text"] = args.get("text", "") + "\n" + " ".join("@" + json.dumps(f["path"]) for f in files)
        try:
            if op == "start":
                return s.m_conversation_start(dict(workspace=path, task=args["text"], settings=q["settings"]))
            if op == "panel":
                return s.m_conversation_brainstorm_control(dict(id=q["id"], control=dict(args, operation=q["operation"])))
            if op == "steer":
                result = s.m_conversation_steer(dict(id=q["id"], steer_target=q["target"],
                                                     steer_id=q["operation"], text=args["text"]))
                if copies and result["disposition"] == "not_sent":
                    s.m_attachments_discard(dict(workspace=path, paths=copies))
                return pick(result, "steer_id disposition refresh")
            return s.m_conversation_command(dict(id=q["id"], name=q["name"], params=args))
        except Exception:
            if copies:
                s.m_attachments_discard(dict(workspace=path, paths=copies))
            raise

    def change(self, op, q, roots, project, path, verified):
        s = self.server
        if op == "project":
            return self.project(q, path, roots)
        if op in ("start", "preferences"):
            panel = q["settings"].get("mode") == "brainstorm"
            keys = "mode brainstorm yolo" if panel else "roles yolo max_reviews"
            settings = fields(q["settings"], PREFS if op == "preferences" else keys)
            if "brainstorm" in settings or panel:
                from .brainstorm import check_config
                for choice in check_config(settings.get("brainstorm")).values():
                    self.choice(choice, path)
            if op == "preferences" and (settings.get("yolo") or settings.get("chat_yolo") or settings.get("brainstorm_yolo")) and not verified:
                return {"verify": True}
            if (op == "start" and not panel) or "roles" in settings:
                self.roles(settings, path)
            if "chat_agent" in settings:
                self.choice(settings["chat_agent"], path)
            check_root(project)
            if op == "start":
                require(isinstance(q["text"], str))
                return self.submit(op, q, project, path, dict(text=q["text"]))
            with s.actions:
                require(q["revision"] == digest(pick(s.m_defaults_get({}), PREFS)))
                require(all(x in SOURCES for x in settings.get("search_sources", [])))
                s.m_defaults_save(settings)
            s.notify("shared", {"kind": "preferences"})
            return {}
        c = self.conversation(q, path)
        cid = q["id"]
        if op == "panel":
            from .brainstorm import SAME_RUN
            args = fields(q["control"], "action run revision text member targets mention summary attempt rounds preview enabled")
            action = args["action"]
            require(c.panel and isinstance(action, str))
            if action not in SAME_RUN:
                require(q["revision"] == self.describe(c, project, True)["revision"])
            if not verified and (action == "remove" or (action == "yolo" and args.get("enabled"))):
                return {"verify":True}
            require(not q.get("attachments") or action in ("send", "broadcast", "discuss"))
            check_root(project)
            return self.submit(op, q, project, path, dict(args))
        if op == "rename":
            require("name" in q, "Send name as text or null.")
            check_root(project)
            return s.rename(c, q["name"])
        if op in ("answer", "stop"):
            require(isinstance(q["token"], str) and q["token"])
            if op == "stop":
                return s.m_conversation_interrupt(dict(id=cid, command_token=q["token"]))
            request = s.describe(c)["worker"]["pending_request"]
            require(request and request["id"] == q["request"])
            if check_answer(request, q["value"]) and not verified:
                return {"verify": True}
            return s.m_conversation_answer(dict(id=cid, command_token=q["token"], request_id=q["request"],
                                                value=q["value"]))
        if op == "steer":
            require(isinstance(q["text"], str))
            return self.submit(op, q, project, path, dict(text=q["text"]))
        name = q.get("name")
        if op == "command":
            args = fields(q["args"], COMMANDS[name])
            if "choice" in COMMANDS[name]:
                self.choice(args["choice"], path)
            if name == "yolo":
                require(type(args["enabled"]) is bool)
            if "role" in COMMANDS[name]:
                require(args["role"] in ("implementer", "reviewer"))
            if "reviews" in COMMANDS[name]:
                require(type(args["reviews"]) is int and args["reviews"] > 0)
            if name == "max_reviews":
                require(type(args["value"]) is int and args["value"] > 0)
            if "text" in args:
                require(isinstance(args["text"], str))
        with s.actions:
            c = self.conversation(q, check_root(project))
            row = self.describe(c, project, True)
            require(row["revision"] == q["revision"] and not row["worker"]["busy"])
            if not verified and (op == "delete" or name in ("set_role", "reset_session", "abort") or
                                 (name == "yolo" and args["enabled"])):
                return {"verify": True}
            if op == "delete":
                worker = s.worker(cid, start=False)
                if worker:
                    with worker.lock:
                        require(not worker.outstanding and not worker.busy)
                        worker.closing = True
                    worker.shutdown()
                    require(worker.stopped.wait(5))
                s.m_conversation_delete(dict(id=cid))
                s.notify("shared", {"kind": "deleted", "id": cid})
                return {}
            return self.submit(op, q, project, path, dict(args))
